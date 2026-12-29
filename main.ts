// Sandbox entrypoint for make.fun's predicted-crypto-week-02 entry (program/v1, Node 22).
// Runs offline in the grader (no network, no secrets): the repository is mounted at /bot
// and the only scored output is /output/PREDICTED.json, the signed bind-by-receipt file.
// Live trading runs on the entrant's own machine from bot/bot.mjs (see README.md).

import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const src = join(botDir, 'PREDICTED.json');
const dst = join(outDir, 'PREDICTED.json');

if (!existsSync(src)) {
  console.error(`PREDICTED.json not found at ${src}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
copyFileSync(src, dst);
console.log(`copied ${src} -> ${dst}`);
