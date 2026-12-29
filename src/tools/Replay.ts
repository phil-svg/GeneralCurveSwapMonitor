import fs from 'fs';
import { rpcRequest, logRpcUsage, toHex } from '../shared/index.js';
import { EnrichedTransactionDetail } from '../Interfaces.js';
import { processBlock } from '../utils/curve/CurveStream.js';
import { RawLog } from '../utils/curve/Decode.js';
import { fetchEnvelopes } from '../utils/curve/Envelope.js';
import { loadPoolDirectory, modifiedPoolName, parsedEventTopics } from '../utils/curve/PoolDirectory.js';
import { calledContractLabel, toTransactionDetail } from '../utils/curve/Sandwich.js';

/**
 * Runs a range of past blocks through the bot's parser and sandwich detection and writes everything it would
 * announce to a file, one JSON object per line. Nothing is sent to Telegram. Used to check the parser against
 * known results after a change.
 *
 * usage (from dist/): node tools/Replay.js <fromBlock> <toBlock> <outFile>
 */
const [fromArg, toArg, outFile] = process.argv.slice(2);
const fromBlock = Number(fromArg);
const toBlock = Number(toArg);
if (!Number.isInteger(fromBlock) || !Number.isInteger(toBlock) || !outFile) {
  console.error('usage: node tools/Replay.js <fromBlock> <toBlock> <outFile>');
  process.exit(1);
}

loadPoolDirectory();
const out = fs.createWriteStream(outFile);
const CHUNK = 500;
let txCount = 0;
let sandwichCount = 0;

for (let start = fromBlock; start <= toBlock; start += CHUNK) {
  const end = Math.min(start + CHUNK - 1, toBlock);
  const logs = await rpcRequest<RawLog[]>('eth_getLogs', [
    { fromBlock: toHex(start), toBlock: toHex(end), topics: [parsedEventTopics()] },
  ]);
  const byBlock = new Map<number, RawLog[]>();
  for (const log of logs) {
    const blockNumber = parseInt(log.blockNumber, 16);
    if (!byBlock.has(blockNumber)) byBlock.set(blockNumber, []);
    byBlock.get(blockNumber)!.push(log);
  }
  for (const blockNumber of [...byBlock.keys()].sort((a, b) => a - b)) {
    const { transactions, sandwiches } = await processBlock(blockNumber, byBlock.get(blockNumber)!);
    const envelopes = await fetchEnvelopes(transactions.map((tx) => tx.tx_hash));
    for (const tx of transactions) {
      const envelope = envelopes.get(tx.tx_hash.toLowerCase());
      if (!envelope || !envelope.to) continue;
      const payload: EnrichedTransactionDetail = {
        ...toTransactionDetail(tx, envelope),
        poolAddress: tx.pool.address,
        poolName: modifiedPoolName(tx.pool)!,
        calledContractLabel: calledContractLabel(envelope.to),
        from: envelope.from,
      };
      out.write(JSON.stringify({ type: 'NewGeneralTx', payload }) + '\n');
      txCount++;
    }
    for (const sandwich of sandwiches) {
      out.write(JSON.stringify({ type: 'NewSandwich', payload: sandwich }) + '\n');
      sandwichCount++;
    }
  }
  console.log(`[replay] blocks ${start}..${end} done, ${txCount} transactions, ${sandwichCount} sandwiches so far.`);
}

await new Promise((resolve) => out.end(resolve));
logRpcUsage();
console.log(`[replay] wrote ${txCount} transactions and ${sandwichCount} sandwiches to ${outFile}`);
process.exit(0);
