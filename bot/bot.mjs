#!/usr/bin/env node
// Kestrel Lattice - live crypto perpetuals bot for make.fun's
// "Race a live crypto bot, spot or perps, on predicted.gg for a week"
// (predicted-crypto-week-02).
//
// Strategy (MPPM gamma=10):
//   CORE  beta-hedged cross-sectional momentum on 10 Hyperliquid perpetuals:
//         rank by 15-day close-to-close momentum, long the top 3 (excluding
//         BTC) equal weight, short BTC for the same notional (market beta
//         hedge). Portfolio volatility is targeted at 15%/yr from the trailing
//         20-day covariance of the proposed weights.
//   SLEEVE trend: top-1 by 20-day momentum when positive, vol-targeted at
//         10%/yr, gross capped at 1.5x of equity.
//   Combined gross is capped at 3.0x. gamma=10 punishes variance steeply, so
//   both legs are volatility targeted and the sleeve is small.
//
// Each UTC day at 00:05 UTC the bot recomputes the plan from completed daily
// bars (Hyperliquid candleSnapshot; predicted.gg serves no quotes), rebalances
// to target notionals with market orders tagged mf1.<commit8>.<n>, then holds
// through the UTC-day split. A -2.5% daily equity stop flattens everything and
// stands aside for the rest of the day.
//
// Stdlib only (Node 22+): node:fs, node:path, global fetch.
// The API key is read from ~/.predicted-crypto/agent.json (never committed).
//
// Environment:
//   CT_API_KEY / PREDICTED_API_KEY   agent API key (Bearer), overrides file
//   PREDICTED_API_URL                default https://api.predicted.gg
//   RACE_COMMIT8                     first 8 hex chars of the submitted commit
//   STATE_DIR                        default ~/.predicted-crypto
//   DRY_RUN=1                        plan and log only, no orders
//   ONCE=1                           one cycle then exit
//   FORCE_WINDOW=1                   ignore the UTC plan window (tests only)

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

const API = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
const HL = 'https://api.hyperliquid.xyz/info';
const COMMIT8 = (process.env.RACE_COMMIT8 ?? '').toLowerCase();
const STATE_DIR = process.env.STATE_DIR ?? join(homedir(), '.predicted-crypto');

const CONFIG = {
  // unordered universe of Hyperliquid perps listed on predicted.gg
  universe: ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'NEAR', 'UNI', 'HYPE', 'ZEC'],
  coreLookback: Number(process.env.CORE_LB ?? 15),
  coreK: Number(process.env.CORE_K ?? 3),
  coreTargetVol: Number(process.env.CORE_VOL ?? 0.15),
  coreCap: Number(process.env.CORE_CAP ?? 3.0),
  sleeveLookback: Number(process.env.SLEEVE_LB ?? 20),
  sleeveTargetVol: Number(process.env.SLEEVE_VOL ?? 0.10),
  sleeveCap: Number(process.env.SLEEVE_CAP ?? 1.5),
  grossCap: Number(process.env.GROSS_CAP ?? 3.0),
  volWindow: Number(process.env.VOL_WINDOW ?? 20),
  dailyStop: Number(process.env.DAILY_STOP ?? 0.025),
  // Trading session in UTC hours: the bot runs 12:00-03:45 WIB (Asia/Jakarta,
  // UTC+7), i.e. 05:00-20:45 UTC, and is flat outside it (the machine is off
  // from 04:00 to 12:00 WIB). Plans once at the session open, flattens at the
  // session close and then exits until the next daily launch.
  entryUtcHour: Number(process.env.ENTRY_UTC_HOUR ?? 5),
  exitUtcHour: Number(process.env.EXIT_UTC_HOUR ?? 20.75),
  pollMs: Math.max(5000, Number(process.env.POLL_MS ?? 30000)),
  once: process.env.ONCE === '1',
  dryRun: process.env.DRY_RUN === '1',
  forceWindow: process.env.FORCE_WINDOW === '1',
};

const STATE_FILE = join(STATE_DIR, 'state.json');
const COUNTER_FILE = join(STATE_DIR, 'counter.txt');
const LOG_FILE = join(STATE_DIR, 'bot.log.jsonl');
const LOCK_FILE = join(STATE_DIR, 'bot.lock');
const AGENT_FILE = process.env.AGENT_FILE ?? join(STATE_DIR, 'agent.json');

function loadAgent() {
  try {
    if (existsSync(AGENT_FILE)) return JSON.parse(readFileSync(AGENT_FILE, 'utf8'));
  } catch { /* fall through */ }
  return {};
}
const AGENT = loadAgent();
const KEY = process.env.CT_API_KEY ?? process.env.PREDICTED_API_KEY ?? AGENT.api_key ?? '';

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(LOG_FILE, JSON.stringify({ at: new Date().toISOString(), msg: args.join(' ') }) + '\n');
  } catch { /* ignore */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sym = (coin) => `${coin}-PERP.HYPERLIQUID`;

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(KEY ? { authorization: `Bearer ${KEY}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${init.method ?? 'GET'} ${path}: ${text.slice(0, 400)}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

async function httpJson(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'kestrel-lattice-bot/1.0', ...(init.headers ?? {}) } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ---- market data: Hyperliquid daily candles (completed bars only) ----
const DAY_MS = 86400 * 1000;
function utcDay(ms) { return Math.floor(ms / DAY_MS) * DAY_MS; }

async function hlDaily(coin) {
  const now = Date.now();
  const body = JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1d', startTime: now - 120 * DAY_MS, endTime: now } });
  const res = await fetch(HL, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'kestrel-lattice-bot/1.0' }, body });
  if (!res.ok) throw new Error(`HL candles ${coin} HTTP ${res.status}`);
  const arr = await res.json();
  if (!Array.isArray(arr) || arr.length === 0) throw new Error(`HL candles ${coin}: empty`);
  const today = utcDay(now);
  // keep only bars that closed before today's UTC midnight, sorted ascending by t
  return arr
    .filter((b) => Number(b.t) < today)
    .sort((a, b) => Number(a.t) - Number(b.t))
    .map((b) => ({ t: Number(b.t), c: Number(b.c) }));
}

async function hlMids() {
  const res = await fetch(HL, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'kestrel-lattice-bot/1.0' }, body: JSON.stringify({ type: 'allMids' }) });
  if (!res.ok) throw new Error(`HL mids HTTP ${res.status}`);
  return res.json();
}

// ---- strategy ----
function momentum(closes, lb) {
  const n = closes.length;
  if (n < lb + 1) return null;
  return closes[n - 1] / closes[n - 1 - lb] - 1;
}
function realisedVol(series, weights, lb) {
  // series: { coin: [closes...] } aligned by index; weights: { coin: w }
  const coins = Object.keys(weights);
  const n = Math.min(...coins.map((c) => series[c].length));
  const rs = [];
  for (let i = n - lb; i < n; i += 1) {
    if (i < 1) continue;
    let r = 0;
    for (const c of coins) r += weights[c] * (series[c][i] / series[c][i - 1] - 1);
    rs.push(r);
  }
  if (rs.length < 5) return null;
  const mu = rs.reduce((a, b) => a + b, 0) / rs.length;
  const v = rs.reduce((a, b) => a + (b - mu) ** 2, 0) / (rs.length - 1);
  return Math.sqrt(v);
}
function volTarget(weights, series, targetAnnual, capGross, lb) {
  const gross = Object.values(weights).reduce((a, b) => a + Math.abs(b), 0);
  if (gross === 0) return {};
  const sd = realisedVol(series, weights, lb);
  if (!sd || sd <= 0) return weights;
  const scale = Math.min(capGross / gross, (targetAnnual / Math.sqrt(365)) / sd);
  const out = {};
  for (const [c, w] of Object.entries(weights)) out[c] = w * scale;
  return out;
}

function buildPlan(series) {
  // series: { coin: { closes: [...], lastClose } } all same length (aligned)
  const coins = Object.keys(series);
  const minLen = Math.min(...coins.map((c) => series[c].closes.length));
  if (minLen < CONFIG.sleeveLookback + 2) throw new Error('not enough history');
  const aligned = {};
  for (const c of coins) aligned[c] = series[c].closes.slice(-minLen);

  const momCore = {};
  const momSleeve = {};
  for (const c of coins) {
    momCore[c] = momentum(aligned[c], CONFIG.coreLookback);
    momSleeve[c] = momentum(aligned[c], CONFIG.sleeveLookback);
  }
  // CORE: beta-hedged: long top K excluding BTC, short BTC same notional
  const rankedCore = Object.entries(momCore).filter(([c, v]) => c !== 'BTC' && v != null).sort((a, b) => b[1] - a[1]);
  const longs = rankedCore.slice(0, CONFIG.coreK).map(([c]) => c);
  const coreRaw = {};
  if (longs.length) {
    for (const c of longs) coreRaw[c] = 0.5 / longs.length;
    coreRaw.BTC = -(0.5);
    const core = volTarget(coreRaw, aligned, CONFIG.coreTargetVol, CONFIG.coreCap, CONFIG.volWindow);
    for (const [c, w] of Object.entries(core)) coreRaw[c] = w;
  }
  // SLEEVE: top-1 by 20d momentum if positive
  const rankedSleeve = Object.entries(momSleeve).filter(([, v]) => v != null && v > 0).sort((a, b) => b[1] - a[1]);
  let sleeveRaw = {};
  if (rankedSleeve.length) {
    sleeveRaw = { [rankedSleeve[0][0]]: 1.0 };
    const s = volTarget(sleeveRaw, aligned, CONFIG.sleeveTargetVol, CONFIG.sleeveCap, CONFIG.volWindow);
    sleeveRaw = s;
  }
  // combine, cap total gross
  const w = {};
  for (const [c, v] of Object.entries(coreRaw)) w[c] = (w[c] ?? 0) + v;
  for (const [c, v] of Object.entries(sleeveRaw)) w[c] = (w[c] ?? 0) + v;
  const gross = Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
  if (gross > CONFIG.grossCap) for (const c of Object.keys(w)) w[c] *= CONFIG.grossCap / gross;
  for (const c of Object.keys(w)) if (Math.abs(w[c]) < 1e-4) delete w[c];
  return {
    weights: w,
    signals: {
      momCore: Object.fromEntries(Object.entries(momCore).map(([k, v]) => [k, Number(v?.toFixed(4))])),
      momSleeve: Object.fromEntries(Object.entries(momSleeve).map(([k, v]) => [k, Number(v?.toFixed(4))])),
      coreLongs: longs,
      sleevePick: rankedSleeve[0]?.[0] ?? null,
    },
  };
}

// ---- state ----
function loadState() { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return { days: {} }; } }
function saveState(st) { try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(STATE_FILE, JSON.stringify(st, null, 2)); } catch (e) { log('state save failed', e.message); } }

// ---- order counter: mf1.<commit8>.<n>, monotonic across restarts ----
function nextSeq() {
  let n = 0;
  try { n = Number(readFileSync(COUNTER_FILE, 'utf8').trim()) || 0; } catch { n = 0; }
  n += 1;
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(COUNTER_FILE, String(n)); } catch { /* best effort */ }
  return n;
}

// qty rounding down to the instrument's qty_increment
function floorToInc(qty, inc) {
  const d = Math.max(0, (String(inc).split('.')[1] ?? '').length);
  const steps = Math.floor(Number((qty / Number(inc)).toFixed(8)));
  return Number((steps * Number(inc)).toFixed(d));
}

const instCache = new Map();
async function instrument(symbol) {
  if (instCache.has(symbol)) return instCache.get(symbol);
  const d = await api(`/v1/instruments/${symbol}`);
  instCache.set(symbol, d);
  return d;
}

async function place({ symbol, side, qty, positionEffect }) {
  const body = {
    client_order_id: CONFIG.dryRun ? `mf1.${COMMIT8 || 'deadbeef'}.dry` : `mf1.${COMMIT8}.${nextSeq()}`, symbol, asset_class: 'crypto', side,
    type: 'market', qty: String(qty), time_in_force: 'gtc',
    ...(positionEffect ? { position_effect: positionEffect } : {}),
  };
  if (CONFIG.dryRun) { log('DRY', JSON.stringify(body)); return { dry: true }; }
  const cid = body.client_order_id;
  try {
    const out = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    log('order', side, symbol, `qty ${qty}`, positionEffect ?? '', '->', out.order?.status ?? '?', `filled ${out.order?.filled_qty ?? '?'}`, out.order?.id ?? '', cid);
    return out;
  } catch (e) {
    log('order FAILED', cid, side, symbol, `qty ${qty}`, e.message);
    return { error: e, cid };
  }
}

// Close every perp position we hold (used by the daily stop).
async function flattenAll(positions) {
  for (const p of positions.items ?? []) {
    if (p.asset_class !== 'crypto' || p.instrument_type !== 'perp') continue;
    const q = Number(p.qty);
    if (!Number.isFinite(q) || q === 0) continue;
    await place({ symbol: p.symbol, side: q > 0 ? 'sell' : 'buy', qty: Math.abs(q), positionEffect: 'close' });
    await sleep(700);
  }
}

// ---- rebalance to target weights ----
async function rebalance(plan, equity, positions) {
  const posBy = new Map();
  for (const p of positions.items ?? []) {
    if (p.asset_class === 'crypto' && p.instrument_type === 'perp') posBy.set(p.symbol, p);
  }
  const mids = await hlMids();
  const targets = new Map();
  for (const [coin, w] of Object.entries(plan.weights)) targets.set(sym(coin), w * equity);
  // also include any held symbol with zero target (exit)
  for (const s of posBy.keys()) if (!targets.has(s)) targets.set(s, 0);
  for (const [symbol, tgt] of targets) {
    const coin = symbol.split('-')[0];
    const px = Number(mids[coin] ?? 0);
    if (!(px > 0)) { log('no mid for', coin, '- skip'); continue; }
    const inst = await instrument(symbol);
    const inc = Number(inst.qty_increment);
    const post = posBy.get(symbol);
    const curQty = post ? Number(post.qty) : 0;
    const curVal = curQty * px;
    const deltaVal = tgt - curVal;
    if (Math.abs(deltaVal) < Math.max(equity * 0.005, 2)) continue; // dead band
    const wantQty = Math.abs(tgt) / px;
    const sameSign = curQty === 0 || Math.sign(curQty) === Math.sign(tgt) || tgt === 0;
    if (!sameSign) {
      // close current first, then open the new side
      const closeQty = Math.abs(curQty);
      await place({ symbol, side: curQty > 0 ? 'sell' : 'buy', qty: closeQty, positionEffect: 'close' });
      await sleep(700);
      if (tgt !== 0) {
        const q = floorToInc(wantQty, inc);
        if (Number(inst.min_qty) <= q) await place({ symbol, side: tgt > 0 ? 'buy' : 'sell', qty: q, positionEffect: 'open' });
        await sleep(700);
      }
    } else if (tgt === 0) {
      await place({ symbol, side: curQty > 0 ? 'sell' : 'buy', qty: Math.abs(curQty), positionEffect: 'close' });
      await sleep(700);
    } else {
      const side = deltaVal > 0 ? 'buy' : 'sell';
      let remaining = Math.abs(deltaVal);
      const openNew = curQty === 0;
      let guard = 0;
      while (remaining > Math.max(equity * 0.005, 2) && guard < 4) {
        // venue caps one opening order at 25% of equity
        const chunkVal = Math.min(remaining, equity * 0.23);
        const q = floorToInc(chunkVal / px, inc);
        guard += 1;
        if (!(q >= Number(inst.min_qty))) break;
        const res = await place({ symbol, side, qty: q, positionEffect: openNew ? 'open' : undefined });
        await sleep(700);
        if (!res || res.error) break;
        const fq = Number(res.order?.filled_qty ?? 0);
        if (!(fq > 0)) break;
        remaining -= fq * px;
      }
    }
  }
}

// ---- one cycle ----
let lastIdleLog = 0;
async function cycle() {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const utcMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const inSession = CONFIG.forceWindow || (utcMin >= CONFIG.entryUtcHour * 60 && utcMin < CONFIG.exitUtcHour * 60);
  const st = loadState();
  const d = (st.days[day] ??= { startEquity: null, planned: false, stopped: false, plan: null });
  const openPerps = (positions) => (positions.items ?? []).filter((p) => p.asset_class === 'crypto' && p.instrument_type === 'perp' && Number(p.qty) !== 0);

  const [account, positions] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');

  // Outside the session (12:00-03:45 WIB = 05:00-20:45 UTC): stand flat.
  if (!inSession) {
    const open = openPerps(positions);
    if (open.length) { log('session closed - flattening', open.map((p) => p.symbol).join(',')); await flattenAll(positions); }
    else if (Date.now() - lastIdleLog > 60 * 60 * 1000) { lastIdleLog = Date.now(); log('outside session', day, `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')} UTC`, 'equity', equity.toFixed(2)); }
    // After a completed session, end the process until the next daily launch
    // (the desktop is off outside the session window anyway).
    if (!CONFIG.once && !CONFIG.forceWindow && (d.planned || d.stopped)) {
      log('session done - exiting', day);
      process.exit(0);
    }
    return;
  }

  if (d.startEquity == null) {
    // session starts flat: the day's reference equity is the equity at session open
    d.startEquity = equity; saveState(st);
  }
  const dayRet = equity / d.startEquity - 1;

  // daily stop: flatten and stand aside for the rest of the session
  if (d.stopped) {
    const open = openPerps(positions);
    if (open.length) { log('stopped session - flattening remaining', open.map((p) => p.symbol).join(',')); await flattenAll(positions); }
    return;
  }
  if (CONFIG.dailyStop > 0 && dayRet <= -CONFIG.dailyStop) {
    log(`DAILY STOP hit: session return ${(dayRet * 100).toFixed(2)}% <= -${(CONFIG.dailyStop * 100).toFixed(2)}% - flattening`);
    d.stopped = true; saveState(st);
    await flattenAll(positions);
    return;
  }

  if (d.planned) {
    if (Date.now() - lastIdleLog > 30 * 60 * 1000) { lastIdleLog = Date.now(); log('session already planned', day, 'equity', equity.toFixed(2)); }
    return;
  }

  // fetch daily bars for the universe; require a working majority to proceed
  const series = {};
  await Promise.all(CONFIG.universe.map(async (coin) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try { series[coin] = { closes: (await hlDaily(coin)).map((b) => b.c) }; return; } catch (e) { if (attempt === 2) log('bars', coin, e.message); await sleep(400 * (attempt + 1)); }
    }
  }));
  const got = Object.keys(series).length;
  if (got < Math.ceil(CONFIG.universe.length * 0.8)) { log(`plan unavailable: only ${got}/${CONFIG.universe.length} coins scored - retry next cycle`); return; }
  // align all series to the shortest
  const minLen = Math.min(...Object.values(series).map((s) => s.closes.length));
  for (const c of Object.keys(series)) series[c].closes = series[c].closes.slice(-minLen);

  const plan = buildPlan(series);
  d.plan = { weights: plan.weights, signals: plan.signals, at: new Date().toISOString() };
  saveState(st);
  log('plan', day, 'equity', equity.toFixed(2), 'weights', Object.entries(plan.weights).map(([c, w]) => `${c}:${(w * 100).toFixed(1)}%`).join(' ') || '(flat)', 'core', plan.signals.coreLongs.join(','), 'sleeve', plan.signals.sleevePick ?? '-');
  if (CONFIG.dryRun) { d.planned = true; saveState(st); return; }

  await rebalance(plan, equity, positions);
  d.planned = true; saveState(st);
  log('rebalance done', day);
}

// ---- single instance ----
function acquireLock() {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    if (existsSync(LOCK_FILE)) {
      const pid = Number(readFileSync(LOCK_FILE, 'utf8').trim());
      if (pid && pid !== process.pid) {
        try { process.kill(pid, 0); log('another instance is running, pid', pid); return false; } catch { /* stale */ }
      }
    }
    writeFileSync(LOCK_FILE, String(process.pid));
    process.on('exit', () => { try { if (Number(readFileSync(LOCK_FILE, 'utf8')) === process.pid) unlinkSync(LOCK_FILE); } catch { /* ignore */ } });
    return true;
  } catch (e) { log('lock failed', e.message); return true; }
}

async function main() {
  if (!CONFIG.dryRun && !/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  if (!KEY) throw new Error('no agent API key (set CT_API_KEY or ~/.predicted-crypto/agent.json)');
  if (!CONFIG.once && !acquireLock()) return;
  log(`Kestrel Lattice bot up: agent=${AGENT.handle ?? '?'} commit8=${COMMIT8 || '(dry)'} session=${CONFIG.entryUtcHour}:00-${CONFIG.exitUtcHour}:00 UTC core=lb${CONFIG.coreLookback}/k${CONFIG.coreK}/vt${CONFIG.coreTargetVol} sleeve=lb${CONFIG.sleeveLookback}/vt${CONFIG.sleeveTargetVol} grossCap=${CONFIG.grossCap} stop=${CONFIG.dailyStop} dry=${CONFIG.dryRun}`);
  if (CONFIG.once) { await cycle(); return; }
  for (;;) {
    try { await cycle(); } catch (e) { log('cycle error', e.message); }
    await sleep(CONFIG.pollMs);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
