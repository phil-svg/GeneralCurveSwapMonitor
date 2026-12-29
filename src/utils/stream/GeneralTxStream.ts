import fs from 'fs';
import { promisify } from 'util';
import { EventEmitter } from 'events';
import { stateFile, writeJsonFile } from '../../shared/index.js';
import { EnrichedTransactionDetail } from '../../Interfaces.js';
import { buildGeneralTransactionMessage } from '../telegram/TelegramBot.js';
import { priceTransaction } from '../txValue/PriceTransaction.js';
import { FILTER_VALUE_DEXDEX } from '../../GeneralSwapMonitor.js';
import { solverLabels } from '../whitelisting/Whitelist.js';
import { startCurveStream } from '../curve/CurveStream.js';
import { fetchEnvelope } from '../curve/Envelope.js';
import { ParsedTx } from '../curve/Parse.js';
import { modifiedPoolName } from '../curve/PoolDirectory.js';
import { SandwichDetail, calledContractLabel, toTransactionDetail } from '../curve/Sandwich.js';

/**
 * Takes the transactions from the bot's own block stream (curve/CurveStream.ts) and decides what gets posted:
 * last-seen bookkeeping, duplicate guards, the 5-second wait during which a sandwich can claim its
 * transactions, pricing, the size filter and the message.
 *
 * The sender of a transaction is only looked up once the transaction has passed the size filter.
 */

const processedTxIds = new Set();

export const readFileAsync = promisify(fs.readFile);
export const LAST_SEEN_FILE = () => stateFile('lastSeen.json');

async function saveLastSeenToFile(hash: string, timestamp: Date) {
  writeJsonFile(LAST_SEEN_FILE(), { txHash: hash, txTimestamp: timestamp.toISOString() });
}

// Clear the cache every 5 minutes
setInterval(
  () => {
    processedTxIds.clear();
  },
  5 * 60 * 1000
);

export async function connectToCurveStream(eventEmitter: any): Promise<EventEmitter> {
  const stream = new EventEmitter();

  // A map to store transactions that are being delayed
  const pendingTransactions = new Map();

  stream.on('NewSandwich', async (enrichedSandwich: SandwichDetail) => {
    // Remove related transactions from the pendingTransactions map
    // by looking for transactions from the frontrun, center, and backrun parts of the sandwich
    (['frontrun', 'backrun'] as const).forEach((type) => {
      const hash = enrichedSandwich[type].tx_hash;
      if (pendingTransactions.has(hash)) {
        clearTimeout(pendingTransactions.get(hash));
        pendingTransactions.delete(hash);
      }
    });
    enrichedSandwich.center.forEach((transaction: { tx_hash: any }) => {
      if (pendingTransactions.has(transaction.tx_hash)) {
        clearTimeout(pendingTransactions.get(transaction.tx_hash));
        pendingTransactions.delete(transaction.tx_hash);
      }
    });
  });

  stream.on('NewGeneralTx', async (parsedTx: ParsedTx) => {
    // Saving last-seen values, in case bot goes quite.
    let lastSeenTxHash = parsedTx.tx_hash;
    let lastSeenTxTimestamp = new Date();
    await saveLastSeenToFile(lastSeenTxHash, lastSeenTxTimestamp);

    console.log('enrichedTransaction', parsedTx.tx_hash);

    // Check if the transaction has already been processed
    if (processedTxIds.has(parsedTx.tx_id)) return;

    // Check if transaction is in pending
    if (pendingTransactions.has(parsedTx.tx_hash)) return;

    // Start a timer that waits for 5 seconds before processing the transaction
    const timerId = setTimeout(async () => {
      try {
        // Process the transaction after 5 seconds, unless it's part of a sandwich transaction

        // Coins and pool are known from the event; sender and called contract are filled in further down.
        const transaction = toTransactionDetail(parsedTx, { from: '', to: '' });
        const poolAddress = parsedTx.pool.address;

        // If no coins were moved in the transaction, there's nothing to process
        if (transaction.coins_leaving_wallet.length === 0 && transaction.coins_entering_wallet.length === 0) {
          console.log(`No Coins were moved in tx ${parsedTx.tx_hash}`);
          return;
        }

        // Add transaction id to the set of processed transactions
        processedTxIds.add(parsedTx.tx_id);

        // Calculate the value of the transaction and build a message about it
        const value = await priceTransaction(transaction);

        const whitelistedAddresses = solverLabels.map((solver) => solver.Address.toLowerCase());

        if (value) {
          if (value < FILTER_VALUE_DEXDEX && !whitelistedAddresses.includes(poolAddress.toLowerCase())) {
            return;
          }
          const envelope = await fetchEnvelope(parsedTx.tx_hash);
          if (!envelope || !envelope.to) {
            console.log(`Couldn't find the sender of transaction ${parsedTx.tx_hash}`);
          } else {
            const enrichedTransaction: EnrichedTransactionDetail = {
              ...toTransactionDetail(parsedTx, envelope),
              poolAddress,
              poolName: modifiedPoolName(parsedTx.pool)!,
              calledContractLabel: calledContractLabel(envelope.to),
              from: envelope.from,
            };
            const message = await buildGeneralTransactionMessage(enrichedTransaction, value);
            eventEmitter.emit('newMessage', message);
          }
        } else {
          console.log(`Couldn't price transaction ${parsedTx.tx_hash}`);
        }

        // After processing the transaction, remove it from the pendingTransactions map
        pendingTransactions.delete(parsedTx.tx_hash);
      } catch (err) {
        console.error(`Failed to process transaction ${parsedTx.tx_hash}:`, err);
        pendingTransactions.delete(parsedTx.tx_hash);
      }
    }, 5000); // Wait for 5 seconds

    // Add the transaction to the pendingTransactions map along with its timer
    pendingTransactions.set(parsedTx.tx_hash, timerId);
  });

  startCurveStream(stream);
  return stream;
}
