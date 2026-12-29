import {
  buildFeeDistributorMessage,
  buildFeeDistributorMessageRewardsHandler,
  buildFeeDistributorSummaryMessage,
  getLastSent,
  getSummaryTarget,
  SummaryTarget,
} from '../telegram/TelegramBot.js';
import { findDelivered, plainText, sendSummary, SEND_TIMEOUT_MS } from '../telegram/SummaryDelivery.js';
import { toChecksumAddress } from 'web3-utils';
import { rpcRequest, toHex } from '../../shared/index.js';
import {
  saveSummaryEvent,
  loadWeeklyState,
  saveWeeklyState,
  readLegacySummary,
  acquireSummaryLock,
  releaseSummaryLock,
  WeeklyState,
} from './SummaryStore.js';

const feeCollectorAddress = '0xa2Bcd1a4Efbd04B63cd03f5aFf2561106ebCCE00';
const rewardsHandlerAddress = '0xE8d1E2531761406Af1615A6764B0d5fF52736F56';
const decimals = 18;

const LOGS_CHUNK = 500; // the RPC plan's eth_getLogs range cap
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const FIRST_BOUNDARY_MS = Date.UTC(1970, 0, 6, 16); // a Tuesday, 16:00 UTC
const SECONDS_PER_SLOT = 12;
const GRACE_MS = 60_000; // after a send without an answer: time for Telegram to finish with it before the group is searched
const MARKER_WAIT_MS = 15 * 60_000; // how long the search waits for the bot's own next message, which makes it exact
const SKEW_S = 3600; // how far this machine's clock may be off Telegram's
const ID_SAVE_EVERY_MS = 10 * 60_000;
const READ_RETRY_MAX_MS = 16 * 60_000;
const WEI = BigInt(10) ** BigInt(decimals);

// This bot no longer carries the web3 library; the node is asked directly (src/shared/Rpc.ts). This stands in for the
// web3 contract object the reads below were written against: crvUSD, and its event
// Transfer(address indexed sender, address indexed receiver, uint256 value).
const crvUSDContract = { options: { address: '0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E' } };
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const asTopic = (address: string) => '0x' + '0'.repeat(24) + address.slice(2).toLowerCase();

/**
 * One eth_getLogs for Transfer events in [fromBlock, toBlock], narrowed by sender and/or receiver, in the shape
 * web3's getPastEvents returned them. An error of the node is thrown; it never reads as "no events".
 */
async function getTransferEvents(
  address: string,
  filter: Record<string, string> | undefined,
  fromBlock: number,
  toBlock: number
): Promise<any[]> {
  const topics: (string | null)[] = [TRANSFER_TOPIC, filter?.sender ? asTopic(filter.sender) : null];
  if (filter?.receiver) topics.push(asTopic(filter.receiver));
  const logs = await rpcRequest<any[]>('eth_getLogs', [
    { address, topics, fromBlock: toHex(fromBlock), toBlock: toHex(toBlock) },
  ]);
  if (!Array.isArray(logs)) throw new Error('the node did not return a list of logs');
  return logs.map((log) => {
    if (!Array.isArray(log.topics) || log.topics.length !== 3) throw new Error('the node returned a log that is not a crvUSD transfer');
    return {
      address: log.address,
      blockNumber: parseInt(log.blockNumber, 16),
      transactionHash: log.transactionHash,
      logIndex: parseInt(log.logIndex, 16),
      removed: log.removed === true,
      returnValues: {
        sender: toChecksumAddress('0x' + log.topics[1].slice(26)),
        receiver: toChecksumAddress('0x' + log.topics[2].slice(26)),
        value: BigInt(log.data === '0x' ? '0x0' : log.data),
      },
    };
  });
}

async function processHitRewardsHandler(eventEmitter: any, txHash: string, sender: string, value: number) {
  const message = await buildFeeDistributorMessageRewardsHandler(txHash, sender, value);
  if (message) eventEmitter.emit('newMessage', message);
}

async function processRawEvent(eventEmitter: any, event: any) {
  const receiver = event.returnValues.receiver?.toLowerCase();
  const sender = event.returnValues.sender?.toLowerCase();
  const txHash = event.transactionHash;
  const value = Number(event.returnValues.value) / 10 ** decimals;
  const blockNumber = Number(event.blockNumber);

  if (!txHash || !receiver || !sender || isNaN(value)) return;

  if (receiver === feeCollectorAddress.toLowerCase()) {
    await saveSummaryEvent({ blockNumber, txHash, sender, value });
    // const msg = await buildFeeDistributorMessage(txHash, sender, value);
    // if (msg) eventEmitter.emit('newMessage', msg);
  }

  /*
  if (receiver === rewardsHandlerAddress.toLowerCase()) {
    // console.log('Event spotted for feeCollector:', event);
    const txHash = event.transactionHash;
    const sender = event.returnValues.sender;
    const factor = BigInt(10 ** decimals);
    const value = Number(event.returnValues.value / factor);
    // if (value < 25) {
    //   console.log('Value is too small to be a hit:', value);
    //   return;
    // }
    await processHitRewardsHandler(eventEmitter, txHash, sender, value);
  }
  */
}

/*
 * THE WEEKLY SUMMARY
 *
 * One summary per week, a week being Tuesday 16:00 UTC to the next Tuesday 16:00 UTC by the blocks' own timestamps.
 *   - The total is read from the chain at print time, for exactly the week's blocks and only once the week's last block
 *     is final. Nothing is collected in between, so no outage of the node or of this machine can make it miss a transfer.
 *   - Whether a summary is due is decided by the clock and by the state file, not by the swap feed.
 *   - A week counts as printed only when Telegram has confirmed the message. The intent is on disk before the send; a
 *     send without an answer is never repeated before the group itself has been searched for the message.
 *   - After an outage of more than a week there is ONE message for all the weeks that were missed.
 */

type Header = { number: number; timestamp: number };

/** The latest Tuesday 16:00 UTC at or before the given time (ms). */
export function boundaryAtOrBefore(ms: number): number {
  return FIRST_BOUNDARY_MS + Math.floor((ms - FIRST_BOUNDARY_MS) / WEEK_MS) * WEEK_MS;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z';
const clean = (err: any) => String(err?.message ?? err).replace(/(https?|wss?):\/\/\S+/g, '<url>');

function weiToNumber(wei: bigint): number {
  return Number(wei / WEI) + Number(wei % WEI) / 10 ** decimals;
}

async function getHeader(tag: number | 'finalized'): Promise<Header> {
  const block: any = await rpcRequest('eth_getBlockByNumber', [tag === 'finalized' ? tag : toHex(tag), false]);
  if (!block || block.number === undefined || block.number === null) throw new Error(`the node has no block ${tag}`);
  return { number: Number(block.number), timestamp: Number(block.timestamp) };
}

/** The first block whose timestamp is at or after tsSec. `top` is a block at or after it. */
async function firstBlockAtOrAfter(tsSec: number, top: Header): Promise<number> {
  if (top.timestamp < tsSec) throw new Error('the boundary is ahead of the given block');
  let hi = top;
  // k blocks back are at least 12k seconds back
  let back = Math.floor((top.timestamp - tsSec) / SECONDS_PER_SLOT) + 1;
  let lo = await getHeader(Math.max(0, top.number - back));
  while (lo.timestamp >= tsSec) {
    if (lo.number === 0) return 0;
    hi = lo;
    back *= 2;
    lo = await getHeader(Math.max(0, top.number - back));
  }
  // lo is before the boundary, hi at or after it
  while (hi.number - lo.number > 1) {
    const mid = await getHeader(Math.floor((lo.number + hi.number) / 2));
    if (mid.timestamp >= tsSec) hi = mid;
    else lo = mid;
  }
  return hi.number;
}

/** The crvUSD transfers to the fee collector in [fromBlock, toBlock], each once, by transaction and log index. */
async function readTransfers(contract: any, fromBlock: number, toBlock: number, chunkSize: number) {
  const events = await getPastEventsChunked(contract, 'Transfer', fromBlock, toBlock, 16, chunkSize, 5, {
    receiver: feeCollectorAddress,
  });
  const byLog = new Map<string, bigint>();
  for (const event of events) {
    const block = Number(event.blockNumber);
    if (event.removed) throw new Error('the node returned a removed log');
    if (!(block >= fromBlock && block <= toBlock)) throw new Error('the node returned a log outside the asked blocks');
    if (String(event.returnValues?.receiver).toLowerCase() !== feeCollectorAddress.toLowerCase()) {
      throw new Error('the node returned a transfer to another receiver');
    }
    if (!event.transactionHash || event.logIndex === undefined || event.logIndex === null) {
      throw new Error('the node returned a log without its position');
    }
    byLog.set(`${event.transactionHash}:${event.logIndex}`, BigInt(event.returnValues.value));
  }
  return byLog;
}

/** The week's total. Read twice, cut into different pieces: both reads must show the same transfers. */
async function periodTotal(contract: any, fromBlock: number, toBlock: number) {
  if (fromBlock > toBlock) return { totalWei: BigInt(0), transfers: 0 };
  const first = await readTransfers(contract, fromBlock, toBlock, LOGS_CHUNK);
  const second = await readTransfers(contract, fromBlock, toBlock, LOGS_CHUNK - 100);
  if (first.size !== second.size) throw new Error('two reads of the same blocks show different transfers');
  let totalWei = BigInt(0);
  for (const [key, value] of first) {
    if (second.get(key) !== value) throw new Error('two reads of the same blocks show different transfers');
    totalWei += value;
  }
  return { totalWei, transfers: first.size };
}

export async function startFeeDistributor(eventEmitter: any) {
  const contractCrvUSD = crvUSDContract;

  let tickRunning = false;
  let readFailures = 0;
  let nextReadAt = 0;
  let lastIdSave = 0;
  let lastWaitLog = 0;

  // No state yet: start from what the old store knows, if that is the week before this one at the oldest.
  // Anything older, or no store at all, says nothing about what was printed: then the past is left alone.
  function firstState(): WeeklyState {
    const latest = boundaryAtOrBefore(Date.now());
    const legacy = readLegacySummary();
    const last = legacy.lastTimestamp;
    const usable = last !== null && boundaryAtOrBefore(last) === last && last <= latest && last >= latest - WEEK_MS;
    const state: WeeklyState = {
      lastPeriodEndTs: usable ? (last as number) : latest,
      lastPeriodEndBlock: null,
      minNextBlock: usable ? legacy.highestBlock + 1 : 0,
      lastMessageId: null,
      lastTotalWei: null,
      pending: null,
    };
    saveWeeklyState(state);
    console.log(
      usable
        ? `weekly summary: continuing after the old store, printed up to ${iso(state.lastPeriodEndTs)}`
        : `weekly summary: no record of an earlier print, starting with the week from ${iso(state.lastPeriodEndTs)}`
    );
    return state;
  }

  function printed(state: WeeklyState, messageId: number) {
    const p = state.pending!;
    state.lastPeriodEndTs = p.periodEndTs;
    state.lastPeriodEndBlock = p.toBlock;
    state.minNextBlock = 0;
    state.lastTotalWei = p.totalWei;
    state.lastMessageId = Math.max(messageId, state.lastMessageId ?? 0);
    state.pending = null;
    saveWeeklyState(state);
    console.log(
      `weekly summary printed (message ${messageId}): ${iso(p.periodStartTs)} to ${iso(p.periodEndTs)}, blocks ${p.fromBlock}-${p.toBlock}, ${p.transfers} transfers, ${p.totalWei} wei`
    );
  }

  async function attempt(state: WeeklyState, target: SummaryTarget) {
    const p = state.pending!;
    p.state = 'sending';
    p.attemptAt = Date.now();
    saveWeeklyState(state); // on disk before anything leaves this machine
    const outcome = await sendSummary(target, p.text);
    if (outcome.kind === 'delivered') {
      printed(state, outcome.messageId);
      return;
    }
    p.state = outcome.kind;
    saveWeeklyState(state);
    console.error(
      outcome.kind === 'failed'
        ? `weekly summary: Telegram did not take it (${outcome.why}), next try in a minute`
        : `weekly summary: no answer from Telegram (${outcome.why}), the group is searched before anything is sent again`
    );
  }

  // true: nothing is under way any more, the tick may look for a due summary
  async function settlePending(state: WeeklyState, target: SummaryTarget): Promise<boolean> {
    const p = state.pending!;
    const superseded = () => boundaryAtOrBefore(Date.now()) > p.periodEndTs;

    if (p.state !== 'failed') {
      // 'unknown', or 'sending' left by a process that stopped in the middle of the send: it may be in the group
      const ended = p.attemptAt + SEND_TIMEOUT_MS + GRACE_MS;
      if (Date.now() < ended) return false;
      const marker = getLastSent(target.chatId);
      const upperId = marker && marker.startedAt >= ended ? marker.id : null;
      // A message this bot sent after the send had ended lies above the summary: with it every id in question is looked
      // at. Without one the search waits a while for the next swap print before it goes upward from the last known id.
      if (upperId === null && Date.now() < ended + MARKER_WAIT_MS) return false;
      let foundId: number | null;
      try {
        foundId = await findDelivered(target, {
          text: plainText(p.text),
          notBefore: Math.floor(p.firstAttemptAt / 1000) - SKEW_S,
          baselineId: p.baselineId,
          upperId,
        });
      } catch (err) {
        if (Date.now() - lastWaitLog >= 30 * 60_000) {
          lastWaitLog = Date.now();
          console.error(`weekly summary: cannot tell yet whether it was printed, nothing is sent (${clean(err)})`);
        }
        return false;
      }
      if (foundId !== null) {
        printed(state, foundId);
        return true;
      }
      console.log('weekly summary: it is not in the group');
    }

    // it was not printed
    if (superseded()) {
      // another week has ended in the meantime: one summary for all of it
      state.pending = null;
      saveWeeklyState(state);
      return true;
    }
    await attempt(state, target);
    return false;
  }

  async function printIfDue(state: WeeklyState, target: SummaryTarget) {
    if (boundaryAtOrBefore(Date.now()) <= state.lastPeriodEndTs) return; // by the clock no week has ended: no call

    // The clock only says when to look. Which weeks are over is decided by the chain's own time, at its final block:
    // a week is printed once its last block can no longer change.
    const finalized = await getHeader('finalized');
    const due = boundaryAtOrBefore(finalized.timestamp * 1000);
    if (due <= state.lastPeriodEndTs) return;
    if (Date.now() < nextReadAt) return;

    let fromBlock: number;
    let toBlock: number;
    let total: { totalWei: bigint; transfers: number };
    try {
      toBlock = (await firstBlockAtOrAfter(due / 1000, finalized)) - 1;
      fromBlock =
        state.lastPeriodEndBlock !== null
          ? state.lastPeriodEndBlock + 1
          : await firstBlockAtOrAfter(state.lastPeriodEndTs / 1000, finalized);
      fromBlock = Math.max(fromBlock, state.minNextBlock);
      total = await periodTotal(contractCrvUSD, fromBlock, toBlock);
      readFailures = 0;
    } catch (err) {
      // the node answers but the read fails: try again after 1, 2, 4, 8, 16 minutes
      readFailures++;
      nextReadAt = Date.now() + Math.min(READ_RETRY_MAX_MS, 60_000 * 2 ** (readFailures - 1)) - 5_000;
      throw err;
    }

    const weeks = Math.round((due - state.lastPeriodEndTs) / WEEK_MS);
    const now = Date.now();
    const known = [getLastSent(target.chatId)?.id, state.lastMessageId].filter((x): x is number => typeof x === 'number');
    state.pending = {
      periodStartTs: state.lastPeriodEndTs,
      periodEndTs: due,
      fromBlock,
      toBlock,
      totalWei: total.totalWei.toString(),
      transfers: total.transfers,
      weeks,
      text: buildFeeDistributorSummaryMessage(weiToNumber(total.totalWei), weeks),
      state: 'sending',
      attemptAt: now,
      firstAttemptAt: now,
      baselineId: known.length ? Math.max(...known) : null,
    };
    await attempt(state, target);
  }

  async function tick() {
    const target = getSummaryTarget();
    if (!target) return;

    // a look without the lock: most minutes there is nothing to do, and then nothing is called or written
    const peek = loadWeeklyState();
    const sent = getLastSent(target.chatId);
    const idToSave = sent !== null && Date.now() - lastIdSave >= ID_SAVE_EVERY_MS;
    if (peek && !peek.pending && boundaryAtOrBefore(Date.now()) <= peek.lastPeriodEndTs) {
      if (!idToSave || (sent as { id: number }).id <= (peek.lastMessageId ?? 0)) return;
    }

    if (!acquireSummaryLock()) return; // another process of this bot is at it
    try {
      const state = loadWeeklyState() ?? firstState();
      if (boundaryAtOrBefore(state.lastPeriodEndTs) !== state.lastPeriodEndTs) {
        throw new Error('weekly summary state is damaged (not a Tuesday 16:00 UTC): nothing is printed until it is repaired');
      }
      // keep the newest known message id of the group on disk: after a restart the search for a summary starts there
      if (idToSave && sent && sent.id > (state.lastMessageId ?? 0)) {
        state.lastMessageId = sent.id;
        saveWeeklyState(state);
        lastIdSave = Date.now();
      }
      if (state.pending && !(await settlePending(state, target))) return;
      await printIfDue(state, target);
    } finally {
      releaseSummaryLock();
    }
  }

  setInterval(async () => {
    if (tickRunning) return; // a tick that is still at work must not be joined by the next one
    tickRunning = true;
    try {
      await tick();
    } catch (err) {
      console.error('weekly summary: this minute failed, next try in a minute:', clean(err));
    } finally {
      tickRunning = false;
    }
  }, 60_000);
}

function isRateLimitError(err: any): boolean {
  if (!err) return false;
  const status = err.status ?? err.statusCode ?? err.response?.status;
  if (status === 429) return true;
  const code = err.code ?? err.error?.code ?? err.response?.data?.error?.code;
  if (code === -32005 || code === -32016 || code === -32097) return true;
  const msg = (err.message ?? err.error?.message ?? err.response?.data?.error?.message ?? '').toString().toLowerCase();
  return ['rate limit', 'too many requests', '429', 'throttle', 'capacity', 'exceeded', 'limit exceeded'].some((s) =>
    msg.includes(s)
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Drop-in for getPastEvents that bypasses the provider's getLogs range cap.
 * Splits [fromBlock, toBlock] into <=chunkSize-block windows and fetches them with
 * bounded concurrency + 429 backoff. Returns all events in block order.
 * Throws if any window can't be fetched (no silent partial results).
 * `filter` narrows by indexed event parameters, e.g. { receiver: address }.
 */
export async function getPastEventsChunked(
  contract: any,
  eventName: string,
  fromBlock: number,
  toBlock: number,
  concurrency = 16,
  chunkSize = LOGS_CHUNK,
  maxRetries = 5,
  filter?: Record<string, string>
): Promise<any[]> {
  if (eventName !== 'Transfer') throw new Error(`getPastEventsChunked: only Transfer is read here, not ${eventName}`);

  // build inclusive [from, to] windows; getLogs is inclusive both ends, so span = size - 1
  const chunks: Array<[number, number]> = [];
  const span = chunkSize - 1;
  for (let from = fromBlock; from <= toBlock; from += chunkSize) {
    chunks.push([from, Math.min(from + span, toBlock)]);
  }

  const results: any[][] = new Array(chunks.length);
  let next = 0;
  let failed: { chunk: [number, number]; err: any } | null = null;

  async function fetchOne(from: number, to: number): Promise<any[]> {
    let attempt = 0;
    for (;;) {
      try {
        // called directly: generic getPastEvents returns [] after its retries, which would read as "no events"
        return await getTransferEvents(contract.options.address, filter, from, to);
      } catch (err) {
        if (isRateLimitError(err) && attempt < maxRetries) {
          await sleep(Math.min(8000, 250 * 2 ** attempt)); // 250,500,1000,2000,4000ms
          attempt++;
          continue;
        }
        throw err;
      }
    }
  }

  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= chunks.length || failed) return;
      const [from, to] = chunks[i];
      try {
        results[i] = await fetchOne(from, to);
      } catch (err) {
        failed = { chunk: chunks[i], err };
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));

  if (failed) {
    const f = failed as { chunk: [number, number]; err: any };
    const why = String(f.err?.message ?? f.err).replace(/(https?|wss?):\/\/\S+/g, '<url>');
    throw new Error(`getPastEventsChunked: blocks ${f.chunk[0]}-${f.chunk[1]} could not be read: ${why}`);
  }

  // results are filled in chunk order (ascending blocks), so flatten preserves order
  return results.flat();
}
