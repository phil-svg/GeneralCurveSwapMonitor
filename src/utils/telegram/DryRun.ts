// Trial hook: with TELEGRAM_DRY_RUN_FILE set, nothing is sent to Telegram; every message is appended to that file
// as one JSON line instead. For running a bot somewhere new without posting. Never set it in production.
import fs from 'fs';

export function isDryRun(): boolean {
  return !!process.env.TELEGRAM_DRY_RUN_FILE;
}

export function recordInsteadOfSending(kind: string, text: string): void {
  fs.appendFileSync(process.env.TELEGRAM_DRY_RUN_FILE!, JSON.stringify({ at: new Date().toISOString(), kind, text }) + '\n');
}
