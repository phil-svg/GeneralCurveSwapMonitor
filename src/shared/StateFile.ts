// This file is the same in every monitor bot repository that uses it (GeneralCurveSwapMonitor, scrvUSDbot,
// crvUSD_Monitor, ResupplyMonitor, yieldbasis_monitor, CurveProposalNotify, VoteMonitorCustom).
// Each repository keeps its own copy and depends on none of the others; when you fix something here,
// apply the same fix to the other copies.

import fs from 'fs';
import path from 'path';

/** Reads a small JSON state file; a missing or damaged file yields the fallback. */
export function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (err) {
    return fallback;
  }
}

/** Writes via a temp file and rename, so a crash or restart mid-write never leaves a half-written file. */
export function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}
