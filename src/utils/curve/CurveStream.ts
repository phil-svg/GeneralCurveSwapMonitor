import { EventEmitter } from 'events';
import {
  BlockBloom,
  BlockHead,
  RpcError,
  logRpcUsage,
  readJsonFile,
  rpcRequest,
  sleep,
  startHeadTracker,
  stateFile,
  toHex,
  writeJsonFile,
} from '../../shared/index.js';
import { PoolEvent, RawLog, decodePoolLog } from './Decode.js';
import { ParsedTx, parseBlockEvents } from './Parse.js';
import { discoverNewPools, loadPoolDirectory, parsedEventTopics, routedPool } from './PoolDirectory.js';
import { SandwichDetail, detectSandwiches } from './Sandwich.js';

/**
 * The bot's own source of Curve transactions.
 *
 * Per block: one `eth_getLogs` filtered to the pool events that get parsed (skipped when the block header's
 * filter shows none of them occurred). The logs are decoded and parsed in memory, sandwiches are detected,
 * and both are handed to the listeners:
 *   'NewGeneralTx' (ParsedTx)        every parsed transaction
 *   'NewSandwich'  (SandwichDetail)  a sandwich that cost a Curve user something, right after its transactions
 *
 * Nothing is stored except the number of the last finished block, so a restart continues where it stopped.
 */

// After an outage or restart, at most this many missed blocks (20 minutes) are caught up, in one eth_getLogs call.
const MAX_BACKFILL_BLOCKS = Number(process.env.MAX_CATCH_UP_BLOCKS) || 100;
// The HTTP nodes of a provider import a block a moment after the head notification went out. Asking for the
// block right away mostly costs a failed call, so the first request waits this long after the notification.
const HEAD_SETTLE_MS = 2000;
const REMEMBERED_TX_HASHES = 5000;
const REMEMBERED_BLOCK_HASHES = 64;
// A block whose handling keeps failing is given up on after this many attempts, so it cannot stall the feed.
const MAX_ATTEMPTS_PER_BLOCK = 5;
const STATUS_EVERY_MS = 5 * 60_000;

const CURSOR_FILE = () => stateFile('cursor.json');

interface ContractWatch {
  address: string;
  topic: string;
  handler: (log: RawLog) => void | Promise<void>;
}

let emitter: EventEmitter | null = null;
let lastProcessedBlock: number | null = null;
let lastProgressAt = Date.now();
const processedBlockHashes = new Map<number, string>();
// Transactions already handled in an earlier block; after a reorg they must not be announced a second time.
const handledTxHashes = new Set<string>();
const contractWatches: ContractWatch[] = [];
let queue: Promise<void> = Promise.resolve();
let stopped = false;
let failingBlock = 0;
let failedAttempts = 0;
const stats = { blocks: 0, skippedByBloom: 0, parsed: 0, sandwiches: 0 };

/** Wall-clock time at which the feed last finished a block; watchdogs read this. */
export function lastStreamProgressAt(): number {
  return lastProgressAt;
}

/** Also deliver the logs of one event of one other contract, riding on the same per-block request. */
export function watchContractLogs(address: string, topic: string, handler: ContractWatch['handler']): void {
  contractWatches.push({ address: address.toLowerCase(), topic, handler });
}

function topicFilter(): string[] {
  return [...parsedEventTopics(), ...new Set(contractWatches.map((watch) => watch.topic))];
}

export function startCurveStream(target: EventEmitter): void {
  if (emitter) return;
  emitter = target;
  loadPoolDirectory();
  discoverNewPools().catch((err) => console.error('[pools] discovery failed:', err));

  startHeadTracker((head) => {
    if (stopped) return;
    const receivedAt = Date.now();
    queue = queue
      .then(() => advanceTo(head, receivedAt))
      .catch((err) => console.error(`[live] failed to process block ${head.number}:`, err));
  });

  setInterval(() => {
    console.log(
      `[live] ${stats.blocks} blocks followed (${stats.skippedByBloom} without a node request), ` +
        `${stats.parsed} transactions parsed, ${stats.sandwiches} sandwiches.`
    );
    logRpcUsage();
  }, STATUS_EVERY_MS).unref();

  // On a stop signal: finish the block in progress and let pending messages (5 s delay) go out.
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    stopped = true;
    await Promise.race([queue, sleep(6000)]);
    await sleep(6000);
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function advanceTo(head: BlockHead, receivedAt: number): Promise<void> {
  if (lastProcessedBlock === null) lastProcessedBlock = resumePoint(head.number);

  const settleFor = receivedAt + HEAD_SETTLE_MS - Date.now();
  if (settleFor > 0) await sleep(settleFor);

  if (head.number <= lastProcessedBlock) {
    // The same height again is only interesting if the block was replaced (reorg).
    const knownHash = processedBlockHashes.get(head.number);
    if (!head.hash || !knownHash || knownHash === head.hash) return;
    await processBlock(head.number, await fetchLogsOfHead(head), head.timestamp);
    rememberBlockHash(head.number, head.hash);
    return;
  }

  let from = lastProcessedBlock + 1;
  if (head.number - from > MAX_BACKFILL_BLOCKS) {
    console.warn(`[live] ${head.number - from} blocks behind, skipping ahead to ${head.number}.`);
    from = head.number;
  }

  if (from < head.number) {
    const logs = await fetchLogsByRange(from, head.number - 1);
    const byBlock = groupByBlock(logs);
    for (let block = from; block < head.number; block++) {
      if (stopped) return;
      await guarded(block, async () => void (await processBlock(block, byBlock.get(block) ?? [])));
      finished(block);
    }
  }

  if (stopped) return;
  await guarded(head.number, async () => void (await processBlock(head.number, await fetchLogsOfHead(head), head.timestamp)));
  finished(head.number);
  if (head.hash) rememberBlockHash(head.number, head.hash);
}

// Runs the work for one block. A failure is thrown (and the block retried with the next head) until the block
// has failed too often; then it is logged and skipped, so a single bad block cannot stop the feed for good.
async function guarded(block: number, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (failingBlock !== block) {
      failingBlock = block;
      failedAttempts = 0;
    }
    failedAttempts++;
    if (failedAttempts < MAX_ATTEMPTS_PER_BLOCK) throw err;
    console.error(`[live] giving up on block ${block} after ${failedAttempts} attempts:`, err);
  }
}

function finished(block: number): void {
  lastProcessedBlock = block;
  lastProgressAt = Date.now();
  stats.blocks++;
  writeJsonFile(CURSOR_FILE(), { block });
}

// Where to continue after a (re)start: right after the last block the previous process finished, as long as
// that is recent. After a longer downtime only new blocks are processed.
function resumePoint(headNumber: number): number {
  const stored = readJsonFile<{ block?: number }>(CURSOR_FILE(), {}).block;
  if (typeof stored === 'number' && stored < headNumber && headNumber - stored <= MAX_BACKFILL_BLOCKS) {
    if (headNumber - stored > 1) console.log(`[live] resuming after block ${stored}, ${headNumber - stored} blocks to catch up.`);
    return stored;
  }
  if (typeof stored === 'number' && stored < headNumber) {
    console.warn(`[live] last run stopped at block ${stored}, too far back; starting at ${headNumber}.`);
  }
  return headNumber - 1;
}

function rememberBlockHash(blockNumber: number, hash: string): void {
  processedBlockHashes.set(blockNumber, hash);
  for (const key of processedBlockHashes.keys()) {
    if (processedBlockHashes.size <= REMEMBERED_BLOCK_HASHES) break;
    processedBlockHashes.delete(key);
  }
}

function rememberTxHash(hash: string): void {
  handledTxHashes.add(hash);
  for (const key of handledTxHashes) {
    if (handledTxHashes.size <= REMEMBERED_TX_HASHES) break;
    handledTxHashes.delete(key);
  }
}

async function fetchLogsOfHead(head: BlockHead): Promise<RawLog[]> {
  const topics = topicFilter();
  // The header's filter never misses: if none of the event signatures is in it, the block has no such log.
  const bloom = BlockBloom.from(head.logsBloom);
  if (bloom && !topics.some((topic) => bloom.mayContain(topic))) {
    stats.skippedByBloom++;
    return [];
  }
  if (!head.hash) return fetchLogsByRange(head.number, head.number);
  // Asking by block hash makes a node that has not seen the block yet fail loudly instead of answering "no logs".
  try {
    return await rpcRequest<RawLog[]>('eth_getLogs', [{ blockHash: head.hash, topics: [topics] }], {
      attempts: 5,
      retryRpcErrors: true,
    });
  } catch (err) {
    if (!(err instanceof RpcError)) throw err;
    return fetchLogsByRange(head.number, head.number);
  }
}

// Range requests go by number, and a node that has not imported the last block yet may answer with an
// incomplete list instead of an error. So the node's own head is checked first.
async function fetchLogsByRange(fromBlock: number, toBlock: number): Promise<RawLog[]> {
  const nodeHead = parseInt(await rpcRequest<string>('eth_blockNumber', []), 16);
  if (!(nodeHead >= toBlock)) throw new RpcError(`node is at block ${nodeHead}, block ${toBlock} is not available yet`);
  return rpcRequest<RawLog[]>(
    'eth_getLogs',
    [{ fromBlock: toHex(fromBlock), toBlock: toHex(toBlock), topics: [topicFilter()] }],
    { retryRpcErrors: true }
  );
}

function groupByBlock(logs: RawLog[]): Map<number, RawLog[]> {
  const byBlock = new Map<number, RawLog[]>();
  for (const log of logs) {
    const blockNumber = parseInt(log.blockNumber, 16);
    if (!byBlock.has(blockNumber)) byBlock.set(blockNumber, []);
    byBlock.get(blockNumber)!.push(log);
  }
  return byBlock;
}

// A load-balanced provider can answer "not found" for a block one of its nodes has not imported yet.
async function blockTimestamp(blockNumber: number): Promise<number | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(400 * attempt);
    const block = await rpcRequest<any>('eth_getBlockByNumber', [toHex(blockNumber), false]).catch(() => null);
    if (block?.timestamp) return parseInt(block.timestamp, 16);
  }
  return null;
}

/** Parses one block's logs and announces what it finds. Exported for the replay tool. */
export async function processBlock(
  blockNumber: number,
  rawLogs: RawLog[],
  knownTimestamp?: number
): Promise<{ transactions: ParsedTx[]; sandwiches: SandwichDetail[] }> {
  // 0) events of other watched contracts (e.g. the fee splitter)
  for (const rawLog of rawLogs) {
    if (rawLog.removed) continue;
    for (const watch of contractWatches) {
      if (watch.address === rawLog.address.toLowerCase() && watch.topic === rawLog.topics[0]) {
        try {
          await watch.handler(rawLog);
        } catch (err) {
          console.error(`[live] watcher failed for ${rawLog.transactionHash}:`, err);
        }
      }
    }
  }

  // 1) keep only logs of known pools that carry one of the parsed events
  const events: PoolEvent[] = [];
  for (const rawLog of rawLogs) {
    if (rawLog.removed) continue;
    const pool = routedPool(rawLog.address);
    if (!pool) continue;
    if (handledTxHashes.has(rawLog.transactionHash.toLowerCase())) continue;
    try {
      const event = decodePoolLog(rawLog, pool);
      if (event) events.push(event);
    } catch (err) {
      console.log(`[live] failed to decode log of ${rawLog.transactionHash}:`, err);
    }
  }
  if (events.length === 0) return { transactions: [], sandwiches: [] };
  events.sort((a, b) => a.logIndex - b.logIndex);

  // 2) when did it happen
  const timestamp = knownTimestamp ?? (await blockTimestamp(blockNumber));
  if (timestamp === null) throw new Error(`no timestamp for block ${blockNumber}`);

  // 3) events -> transactions
  const transactions = await parseBlockEvents(events, timestamp);

  // 4) sandwich detection for this block
  let sandwiches: SandwichDetail[] = [];
  try {
    sandwiches = await detectSandwiches(transactions);
  } catch (err) {
    console.log(`[live] sandwich detection failed for block ${blockNumber}:`, err);
  }

  // 5) announce: the transactions first, directly followed by the sandwiches they belong to
  //    (the general feed uses the sandwich to suppress its legs).
  transactions.forEach((tx) => emitter?.emit('NewGeneralTx', tx));
  sandwiches.forEach((sandwich) => emitter?.emit('NewSandwich', sandwich));

  new Set(events.map((event) => event.transactionHash.toLowerCase())).forEach(rememberTxHash);
  stats.parsed += transactions.length;
  stats.sandwiches += sandwiches.length;
  console.log(`[live] block ${blockNumber}: ${transactions.length} tx parsed, ${sandwiches.length} sandwiches.`);
  return { transactions, sandwiches };
}
