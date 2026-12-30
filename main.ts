// Sandbox entrypoint for predicted-options-all-week-01.
// The live bot runs on the entrant's own machine (node/bot.mjs);
// in the sandbox this only publishes the bind receipt.
import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync('/output', { recursive: true });
copyFileSync(new URL('./PREDICTED.json', import.meta.url), '/output/PREDICTED.json');
console.log('SPY Jackpot Rotation Five: PREDICTED.json published');
