// This file is the same in every monitor bot repository that uses it (GeneralCurveSwapMonitor, scrvUSDbot,
// crvUSD_Monitor, ResupplyMonitor, yieldbasis_monitor, CurveProposalNotify, VoteMonitorCustom).
// Each repository keeps its own copy and depends on none of the others; when you fix something here,
// apply the same fix to the other copies.

import sha3 from 'js-sha3';

/**
 * Every block header carries a 2048-bit filter of all addresses and topics that emitted logs in the block.
 * The filter never misses: if an address is not in it, the block has no logs of that address, and the
 * getLogs call can be skipped. (It can report an address that is not there; then the call just returns nothing.)
 */
export class BlockBloom {
  private readonly bytes: Buffer;

  /** Returns null when the header carried no usable filter; callers then query the node as usual. */
  static from(logsBloom: string | undefined | null): BlockBloom | null {
    if (typeof logsBloom !== 'string') return null;
    const hex = logsBloom.startsWith('0x') ? logsBloom.slice(2) : logsBloom;
    if (hex.length !== 512 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
    return new BlockBloom(Buffer.from(hex, 'hex'));
  }

  private constructor(bytes: Buffer) {
    this.bytes = bytes;
  }

  /** `value` is a hex address (20 bytes) or topic (32 bytes). */
  mayContain(value: string): boolean {
    for (const bit of bloomBits(value)) {
      if ((this.bytes[255 - (bit >> 3)] & (1 << (bit & 7))) === 0) return false;
    }
    return true;
  }
}

const bitCache = new Map<string, number[]>();

function bloomBits(value: string): number[] {
  const key = value.toLowerCase();
  let bits = bitCache.get(key);
  if (!bits) {
    const hash = sha3.keccak256.array(Buffer.from(key.startsWith('0x') ? key.slice(2) : key, 'hex'));
    bits = [0, 2, 4].map((i) => ((hash[i] << 8) | hash[i + 1]) & 2047);
    bitCache.set(key, bits);
  }
  return bits;
}
