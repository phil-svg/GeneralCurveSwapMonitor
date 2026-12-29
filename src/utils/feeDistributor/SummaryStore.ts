import fs from 'fs';
import path from 'path';
import { readFile } from 'fs/promises';
import { stateFile } from '../../shared/index.js';

// All of this bot's files live in its state folder (outside git), see src/shared/BotEnv.ts.
const SUMMARY_PATH = stateFile('fee_summary_data.json');

type SummaryEvent = {
  txHash: string;
  sender: string;
  value: number;
  blockNumber: number;
  handler?: boolean;
};

type SummaryFile = {
  events: SummaryEvent[];
  processedTimestamps: number[];
  highestProcessedBlock: number;
};

function ensureSummaryFile(): SummaryFile {
  try {
    if (!fs.existsSync(SUMMARY_PATH)) {
      const initial: SummaryFile = {
        events: [],
        processedTimestamps: [],
        highestProcessedBlock: 0,
      };
      fs.writeFileSync(SUMMARY_PATH, JSON.stringify(initial, null, 2));
    }

    const data = fs.readFileSync(SUMMARY_PATH, 'utf8');
    const parsed = JSON.parse(data);

    if (typeof parsed.highestProcessedBlock !== 'number') {
      parsed.highestProcessedBlock = 0;
    }

    return parsed;
  } catch (err) {
    console.error('Failed to load summary file:', err);
    return {
      events: [],
      processedTimestamps: [],
      highestProcessedBlock: 0,
    };
  }
}

// function writeSummaryFile(data: SummaryFile) {
//   fs.writeFileSync(SUMMARY_PATH, JSON.stringify(data, null, 2));
// }

function writeSummaryFile(data: SummaryFile) {
  const tmp = SUMMARY_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, SUMMARY_PATH); // atomic on same FS: no half-written file on crash
}

export async function saveSummaryEvent(event: SummaryEvent) {
  const data = ensureSummaryFile();

  if (event.blockNumber <= data.highestProcessedBlock) return;

  const alreadyExists = data.events.some(
    (e) =>
      e.txHash === event.txHash &&
      e.sender === event.sender &&
      e.value === event.value &&
      e.blockNumber === event.blockNumber &&
      e.handler === event.handler
  );

  if (!alreadyExists) {
    data.events.push(event);
    writeSummaryFile(data);
  }
}

/**
 * Commit a successful weekly post atomically: clear events, advance the block
 * watermark, and record the processed timestamp — all in one write.
 */
export async function commitSummaryPosted(timestampMs: number) {
  const data = ensureSummaryFile();
  const maxBlock = data.events.reduce((m, e) => Math.max(m, e.blockNumber), data.highestProcessedBlock);
  data.events = [];
  data.highestProcessedBlock = maxBlock;
  if (!data.processedTimestamps.includes(timestampMs)) {
    data.processedTimestamps.push(timestampMs);
  }
  writeSummaryFile(data);
}

export async function loadSummaryStore(): Promise<SummaryFile> {
  return ensureSummaryFile();
}

export async function flushSummaryStore() {
  const data = ensureSummaryFile();

  const maxBlock = data.events.reduce((max, e) => Math.max(max, e.blockNumber), data.highestProcessedBlock);

  data.events = [];
  data.highestProcessedBlock = maxBlock;

  writeSummaryFile(data);
}

async function wasSummaryProcessed(timestampMs: number): Promise<boolean> {
  const data = ensureSummaryFile();
  return data.processedTimestamps.includes(timestampMs);
}

export async function markSummaryProcessed(timestampMs: number) {
  const data = ensureSummaryFile();
  if (!data.processedTimestamps.includes(timestampMs)) {
    data.processedTimestamps.push(timestampMs);
  }
  writeSummaryFile(data);
}

export async function shouldPostSummary(): Promise<{ shouldPost: boolean; timestamp: Date }> {
  const ts = await getLatestSeenTimestamp();
  if (!ts) return { shouldPost: false, timestamp: new Date(0) };

  const lastTuesday = getLastTuesdayAt16UTC(ts);
  const nextTuesday = new Date(lastTuesday.getTime());
  nextTuesday.setUTCDate(lastTuesday.getUTCDate() + 7);

  const now = new Date();

  const alreadyProcessed = await wasSummaryProcessed(lastTuesday.getTime());
  const shouldPost = now >= lastTuesday && now < nextTuesday && !alreadyProcessed;

  return { shouldPost, timestamp: lastTuesday };
}

export async function getLatestSeenTimestamp(): Promise<Date | null> {
  const LAST_SEEN_PATH = stateFile('lastSeen.json');
  try {
    const content = await readFile(LAST_SEEN_PATH, 'utf8');
    const { txTimestamp } = JSON.parse(content);
    return txTimestamp ? new Date(txTimestamp) : null;
  } catch (err) {
    console.warn('Failed to read lastSeen.json:', err);
    return null;
  }
}

function getLastTuesdayAt16UTC(ref: Date): Date {
  const date = new Date(ref);
  const day = date.getUTCDay();
  const diffToTuesday = (day + 7 - 2) % 7; // 2 = Tuesday
  date.setUTCDate(date.getUTCDate() - diffToTuesday);
  date.setUTCHours(16, 0, 0, 0);
  return date;
}

// ---------------------------------------------------------------------------------------------------------------------
// The weekly summary's own memory: the week that was printed last, and a print that is under way.
// It has its own file, which git ignores: no pull, checkout or reset can set it back to an older state.
// ---------------------------------------------------------------------------------------------------------------------

const STATE_PATH = stateFile('weekly_summary_state.json');
const LOCK_PATH = STATE_PATH + '.lock';
const LOCK_MAX_AGE_MS = 60 * 60 * 1000;

// A summary that is being printed. It is on disk BEFORE the send, so a stop in the middle of it is seen at the next start.
export type PendingSummary = {
  periodStartTs: number; // ms, a Tuesday 16:00 UTC
  periodEndTs: number; // ms, a later Tuesday 16:00 UTC
  fromBlock: number;
  toBlock: number;
  totalWei: string;
  transfers: number;
  weeks: number;
  text: string;
  // sending: a send is under way | failed: Telegram did not take it, for sure | unknown: no answer, it may be printed
  state: 'sending' | 'failed' | 'unknown';
  attemptAt: number; // ms, start of the last send
  firstAttemptAt: number; // ms, start of the first send
  baselineId: number | null; // a message id of the group from before the first send
};

export type WeeklyState = {
  lastPeriodEndTs: number; // ms, the Tuesday 16:00 UTC up to which everything is printed
  lastPeriodEndBlock: number | null; // the last block before it; null until it is read from the chain
  minNextBlock: number; // from the old store: blocks below this one were counted by its last summary
  lastMessageId: number | null; // the newest message id of the group this bot knows
  lastTotalWei: string | null; // the last printed total
  pending: PendingSummary | null;
};

function isCount(x: any): boolean {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
}

function checkWeeklyState(s: any): WeeklyState {
  const bad = (what: string) => new Error(`weekly summary state is damaged (${what}): nothing is printed until it is repaired`);
  if (!s || typeof s !== 'object') throw bad('not an object');
  if (!isCount(s.lastPeriodEndTs)) throw bad('lastPeriodEndTs');
  if (s.lastPeriodEndBlock !== null && !isCount(s.lastPeriodEndBlock)) throw bad('lastPeriodEndBlock');
  if (!isCount(s.minNextBlock)) throw bad('minNextBlock');
  if (s.lastMessageId !== null && !isCount(s.lastMessageId)) throw bad('lastMessageId');
  if (s.lastTotalWei !== null && typeof s.lastTotalWei !== 'string') throw bad('lastTotalWei');
  const p = s.pending;
  if (p !== null) {
    if (!p || typeof p !== 'object') throw bad('pending');
    for (const k of ['periodStartTs', 'periodEndTs', 'fromBlock', 'toBlock', 'transfers', 'weeks', 'attemptAt', 'firstAttemptAt']) {
      if (!isCount(p[k])) throw bad(`pending.${k}`);
    }
    if (typeof p.totalWei !== 'string' || typeof p.text !== 'string' || !p.text) throw bad('pending text');
    if (!['sending', 'failed', 'unknown'].includes(p.state)) throw bad('pending.state');
    if (p.baselineId !== null && !isCount(p.baselineId)) throw bad('pending.baselineId');
  }
  return s as WeeklyState;
}

/** null = there is no state yet. A file that is there but cannot be read THROWS: it never reads as "nothing printed". */
export function loadWeeklyState(): WeeklyState | null {
  if (!fs.existsSync(STATE_PATH)) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch (err: any) {
    throw new Error(`weekly summary state cannot be read (${err?.message ?? err}): nothing is printed until it is repaired`);
  }
  return checkWeeklyState(parsed);
}

/** Written to a second file, forced to disk, then renamed: after it returns the state survives a crash or a power cut. */
export function saveWeeklyState(state: WeeklyState) {
  checkWeeklyState(state);
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  const tmp = STATE_PATH + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(state, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, STATE_PATH);
  try {
    const dir = fs.openSync(path.dirname(STATE_PATH), 'r');
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } catch {
    // not every file system lets a directory be forced to disk
  }
}

/** What the old store (fee_summary_data.json) knows of the last printed summary. Read once, when the new state starts. */
export function readLegacySummary(): { lastTimestamp: number | null; highestBlock: number } {
  try {
    const parsed = JSON.parse(fs.readFileSync(SUMMARY_PATH, 'utf8'));
    const stamps = (Array.isArray(parsed.processedTimestamps) ? parsed.processedTimestamps : []).filter(isCount);
    return {
      lastTimestamp: stamps.length ? Math.max(...stamps) : null,
      highestBlock: isCount(parsed.highestProcessedBlock) ? parsed.highestProcessedBlock : 0,
    };
  } catch {
    return { lastTimestamp: null, highestBlock: 0 };
  }
}

/** One process at a time works on the summary: a second copy of the bot in the same folder gets false. */
export function acquireSummaryLock(): boolean {
  fs.mkdirSync(path.dirname(LOCK_PATH), { recursive: true });
  for (let i = 0; i < 3; i++) {
    try {
      const fd = fs.openSync(LOCK_PATH, 'wx'); // fails if the file is there: only one process can create it
      fs.writeSync(fd, `${process.pid} ${Date.now()}`);
      fs.closeSync(fd);
      return true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
    }
    // Held. It is taken over only when its holder is gone (or was this very process id, left over from an earlier
    // run), or when it is older than any print takes.
    let content: string;
    try {
      content = fs.readFileSync(LOCK_PATH, 'utf8');
    } catch {
      continue; // released in the meantime
    }
    const [pid, at] = content.split(' ').map(Number);
    let stale = pid === process.pid || !(Date.now() - at < LOCK_MAX_AGE_MS);
    if (!stale) {
      try {
        process.kill(pid, 0);
      } catch (e: any) {
        stale = e?.code === 'ESRCH';
      }
    }
    if (!stale) return false;
    // Move it aside (only one process can move a given file) and look at what was moved: if another process has put
    // its own fresh lock there in the meantime, that one goes back.
    const aside = `${LOCK_PATH}.${process.pid}.${i}`;
    try {
      fs.renameSync(LOCK_PATH, aside);
    } catch {
      continue;
    }
    let moved = '';
    try {
      moved = fs.readFileSync(aside, 'utf8');
    } catch {}
    if (moved !== content) {
      try {
        fs.linkSync(aside, LOCK_PATH);
      } catch {}
    }
    try {
      fs.unlinkSync(aside);
    } catch {}
    if (moved !== content) return false;
  }
  return false;
}

export function releaseSummaryLock() {
  try {
    // only its own: after a takeover the file belongs to another process
    if (Number(fs.readFileSync(LOCK_PATH, 'utf8').split(' ')[0]) === process.pid) fs.unlinkSync(LOCK_PATH);
  } catch {}
}
