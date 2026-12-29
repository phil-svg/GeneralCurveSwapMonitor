import { decodeLog } from 'web3-eth-abi';
import { toChecksumAddress } from 'web3-utils';
import { PoolInfo } from './PoolDirectory.js';

export interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  transactionIndex: string;
  blockHash: string;
  logIndex: string;
  removed?: boolean;
}

export interface PoolEvent {
  eventId: number;
  pool: PoolInfo;
  address: string;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
  event: string;
  /** Named arguments; numbers are decimal strings, exactly as the old pipeline stored them. */
  returnValues: Record<string, any>;
}

let nextEventId = 1;

function plain(value: any): any {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(plain);
  return value;
}

/** Decodes a pool log with that pool's ABI. Returns null when the pool does not define the event. */
export function decodePoolLog(log: RawLog, pool: PoolInfo): PoolEvent | null {
  const eventAbi = pool.abi?.events[log.topics[0]];
  if (!eventAbi) return null;
  const decoded = decodeLog(eventAbi.inputs as any, log.data, log.topics.slice(1)) as Record<string, any>;
  const returnValues: Record<string, any> = {};
  for (const [key, value] of Object.entries(decoded)) {
    if (isNaN(Number(key)) && key !== '__length__') returnValues[key] = plain(value);
  }
  return {
    eventId: nextEventId++,
    pool,
    address: toChecksumAddress(log.address),
    blockNumber: parseInt(log.blockNumber, 16),
    blockHash: log.blockHash,
    transactionHash: log.transactionHash,
    transactionIndex: parseInt(log.transactionIndex, 16),
    logIndex: parseInt(log.logIndex, 16),
    event: eventAbi.name,
    returnValues,
  };
}
