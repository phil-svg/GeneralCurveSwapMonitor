import { toChecksumAddress } from 'web3-utils';
import { rpcBatch, sleep } from '../../shared/index.js';

/** Who sent a transaction and which contract it called. */
export interface Envelope {
  from: string;
  to: string | null;
}

const cache = new Map<string, Envelope>();
const CACHE_SIZE = 5000;

function remember(hash: string, envelope: Envelope): void {
  cache.set(hash, envelope);
  for (const key of cache.keys()) {
    if (cache.size <= CACHE_SIZE) break;
    cache.delete(key);
  }
}

/**
 * Looks up sender / called contract of the given transactions (one batched request). The feed only asks
 * for transactions it is about to announce, which is a small fraction of all Curve transactions.
 * A load-balanced provider can answer "not found" for a moment, so missing ones are asked for again.
 */
export async function fetchEnvelopes(txHashes: string[]): Promise<Map<string, Envelope>> {
  const wanted = [...new Set(txHashes.map((hash) => hash.toLowerCase()))];
  const missing = () => wanted.filter((hash) => !cache.has(hash));

  for (let attempt = 0; attempt < 4 && missing().length > 0; attempt++) {
    if (attempt > 0) await sleep(400 * attempt);
    const results = await rpcBatch(
      missing().map((hash) => ({ method: 'eth_getTransactionByHash', params: [hash] }))
    ).catch(() => []);
    for (const tx of results) {
      if (tx?.blockNumber) {
        remember(tx.hash.toLowerCase(), { from: toChecksumAddress(tx.from), to: tx.to ? toChecksumAddress(tx.to) : null });
      }
    }
  }

  const found = new Map<string, Envelope>();
  for (const hash of wanted) {
    const envelope = cache.get(hash);
    if (envelope) found.set(hash, envelope);
  }
  return found;
}

export async function fetchEnvelope(txHash: string): Promise<Envelope | null> {
  return (await fetchEnvelopes([txHash])).get(txHash.toLowerCase()) ?? null;
}
