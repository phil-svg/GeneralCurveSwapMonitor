import { encodeEventSignature } from 'web3-eth-abi';
import { rpcRequest, toHex } from '../../shared/index.js';
import { buildFeeSplitterMessage } from '../telegram/TelegramBot.js';
import { watchContractLogs } from '../curve/CurveStream.js';

const feeSplitterAddress = '0x2dFd89449faff8a532790667baB21cF733C064f2';
const LIVENESS_PROTECTION_TOPIC = encodeEventSignature({ type: 'event', name: 'LivenessProtectionTriggered', inputs: [] });

async function processHit(eventEmitter: any, txHash: string) {
  const message = await buildFeeSplitterMessage(txHash);
  if (message) eventEmitter.emit('newMessage', message);
}

async function processRawEvent(eventEmitter: any, event: any) {
  console.log('Event spotted for feeSplitter:', event);
  const txHash = event.transactionHash;
  await processHit(eventEmitter, txHash);
}

export async function startFeeSplitter(eventEmitter: any) {
  // LIVE: the event rides on the block stream's per-block log request (no separate subscription).
  watchContractLogs(feeSplitterAddress, LIVENESS_PROTECTION_TOPIC, async (log) => {
    await processRawEvent(eventEmitter, log);
  });

  //  HISTORICAL
  try {
    const currentBlock = parseInt(await rpcRequest<string>('eth_blockNumber', []), 16);
    const blocksPerMinute = 5;
    const startBlock = currentBlock - blocksPerMinute * 90; // past 1.5h
    // 'latest' instead of the block number just read: a node can report a block a moment before it serves its logs.
    const pastEvents = await rpcRequest<any[]>(
      'eth_getLogs',
      [{ address: feeSplitterAddress, topics: [LIVENESS_PROTECTION_TOPIC], fromBlock: toHex(startBlock), toBlock: 'latest' }],
      { retryRpcErrors: true }
    );
    if (Array.isArray(pastEvents)) {
      console.log('found', pastEvents.length, 'events');
      for (const event of pastEvents) {
        await processRawEvent(eventEmitter, event);
      }
    }
  } catch (err) {
    console.error('feeSplitter: could not read the past 1.5h of events:', err);
  }
}
