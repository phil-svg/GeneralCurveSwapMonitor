import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { toChecksumAddress } from 'web3-utils';
import { readJsonFile, stateFile, writeJsonFile } from '../../shared/index.js';

/**
 * What the bot knows about Curve pools on Ethereum: the pools, their coins and how to decode their events.
 *
 * The base is data/curve-snapshot.json (built from the exports in data/source/, see
 * tools/build-snapshot.mjs). Pools created later are picked up from Curve's public API and kept in
 * state/discovered-pools.json, so nothing has to be re-learned after a restart.
 */

export interface EventAbi {
  name: string;
  inputs: { name: string; type: string; indexed: boolean }[];
}

export interface FunctionAbi {
  name: string;
  inputs: { name: string; type: string }[];
  outputs: { name: string; type: string }[];
}

export interface AbiVariant {
  /** topic0 -> event */
  events: Record<string, EventAbi>;
  functions: FunctionAbi[];
}

export interface CoinInfo {
  id: number;
  address: string;
  symbol: string | null;
  decimals: number | null;
}

export interface PoolInfo {
  id: number;
  address: string;
  name: string;
  coins: string[];
  lpToken: string | null;
  basePool: string | null;
  abi: AbiVariant | null;
}

interface StoredPool extends Omit<PoolInfo, 'abi'> {
  abi: number | null;
}

interface Snapshot {
  maxCoinId: number;
  maxPoolId: number;
  abiVariants: AbiVariant[];
  abiByImplementation: Record<string, number>;
  coins: Record<string, CoinInfo>;
  pools: StoredPool[];
}

interface Discovered {
  lastDiscoveryAt: number;
  pools: StoredPool[];
  coins: Record<string, CoinInfo>;
}

// Unverified pools without traffic; skipped to keep the logs clean.
const IGNORED_POOLS = new Set(
  [
    '0x037164C912f9733A0973B18EE339FBeF66cfd2C2',
    '0x38AB39c82BE45f660AFa4A74E85dAd4b4aDd0492',
    '0x3921e2cb3Ac3bC009Fa4ec5Ea1ee0bc7FA4Be4C1',
    '0x0816BC9CED716008c88BB8940C297E9c9167755e',
    '0xAC4Abe9bD07F0ea3b3078880A73f5b3BC4B396e7',
    '0x1a5C82B77cE33Cf5ce87efE5eCdb33f7591B35aa',
  ].map((address) => address.toLowerCase())
);

// Display names maintained by hand. Keys are matched against the lowercased address.
const manualLaborLabels: { [key: string]: string } = {
  '0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7': '3Pool',
  '0xa5407eae9ba41422680e2e00537571bcc53efbfd': 'sUSD v2 Swap',
  '0xd51a44d3fae010294c616388b506acda1bfaae46': 'tricrypto2',
  '0xfa9a30350048b2bf66865ee20363067c66f67e58': 'Router',
  '0x41ea4045de2676727883aa0b4e43d7e32261f559': 'ankrETH/frxETH',
  '0x97adc08fa1d849d2c48c5dcc1dab568b169b0267': 'Zap for Curve Factory',
  '0x838af967537350d2c44abb8c010e49e32673ab94': 'CNC/ETH',
  '0x3993d34e7e99abf6b6f367309975d1360222d446': 'Curve CryptoSwap Deposit Zap',
  '0x9409280dc1e6d33ab7a8c6ec03e5763fb61772b5': 'LDO/ETH',
  '0xdcb11e81c8b8a1e06bf4b50d4f6f3bb31f7478c3': 'DCHF/3CRV',
  '0x880f2fb3704f1875361de6ee59629c6c6497a5e3': 'eUSD/USDC',
  '0x5de4ef4879f4fe3bbadf2227d2ac5d0e2d76c895': 'Zap for Curve Factory',
  '0x271fbe8ab7f1fb262f81c77ea5303f03da9d3d6a': 'Zap for gauge',
  '0xb576491f1e6e5e62f1d8f26062ee822b40b0e0d4': 'CVX/ETH',
  '0x08780fb7E580e492c1935bEe4fA5920b94AA95Da': 'Zap Depositer for permissionless factory metapools',
  '0x7fb53345f1B21aB5d9510ADB38F7d3590BE6364b': 'ETH+/ETH',
  '0x92F3f71CeF740ED5784874B8C70Ff87ECdF33588': '1inch',
  '0x9008D19f58AAbD9eD0D60971565AA8510560ab41': 'CoW Swap',
  '0xF0d4c12A5768D806021F80a262B4d39d26C58b8D': 'CurveRouter v1.0',
  '0x1A8f43e01B78979EB4Ef7feBEC60F32c9A72f58E': 'Bitget Router v1',
  '0x22cE84A7F86662b78E49C6ec9E51D60FddE7b70A': 'Bitget Bridge',
  '0x888888888889758F76e7103c6CbF23ABbF58F946': 'Pendle Router v4',
  '0x111111125421cA6dc452d289314280a0f8842A65': '1Inch Router v6',
};

const CURVE_POOLS_URL = 'https://api.curve.finance/v1/getPools/all/ethereum';
const DISCOVERY_EVERY_MS = 6 * 60 * 60 * 1000;
const DISCOVERED_FILE = () => stateFile('discovered-pools.json');

const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data');

let abiVariants: AbiVariant[] = [];
let abiByImplementation: Record<string, number> = {};
let maxCoinId = 0;
let maxPoolId = 0;
const coinsByAddress = new Map<string, CoinInfo>();
const poolsByAddress = new Map<string, PoolInfo>();
const poolsById = new Map<number, PoolInfo>();
let labels: Record<string, string> = {};
let topicFilter: string[] = [];
let loaded = false;

function addPool(stored: StoredPool): void {
  const pool: PoolInfo = { ...stored, abi: stored.abi === null ? null : (abiVariants[stored.abi] ?? null) };
  poolsByAddress.set(pool.address.toLowerCase(), pool);
  poolsById.set(pool.id, pool);
  maxPoolId = Math.max(maxPoolId, pool.id);
}

function addCoin(coin: CoinInfo): void {
  const key = coin.address.toLowerCase();
  if (!coinsByAddress.has(key)) coinsByAddress.set(key, coin);
  maxCoinId = Math.max(maxCoinId, coin.id);
}

export function loadPoolDirectory(): void {
  if (loaded) return;
  const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, 'curve-snapshot.json'), 'utf8')) as Snapshot;
  abiVariants = snapshot.abiVariants;
  abiByImplementation = snapshot.abiByImplementation;
  maxCoinId = snapshot.maxCoinId;
  maxPoolId = snapshot.maxPoolId;
  for (const coin of Object.values(snapshot.coins)) addCoin(coin);
  for (const pool of snapshot.pools) addPool(pool);

  const discovered = readJsonFile<Discovered | null>(DISCOVERED_FILE(), null);
  if (discovered) {
    for (const coin of Object.values(discovered.coins ?? {})) addCoin(coin);
    for (const pool of discovered.pools ?? []) {
      if (!poolsByAddress.has(pool.address.toLowerCase())) addPool(pool);
    }
  }

  labels = readJsonFile<Record<string, string>>(path.join(dataDir, 'labels.json'), {});
  topicFilter = [...new Set(abiVariants.flatMap((variant) => Object.keys(variant.events)))];
  loaded = true;
  console.log(`[pools] ${poolsByAddress.size} pools, ${coinsByAddress.size} coins, ${topicFilter.length} event signatures.`);
}

/** topic0 of every pool event that gets parsed; the per-block log request filters on these. */
export function parsedEventTopics(): string[] {
  return topicFilter;
}

/** The pool behind a log's address, or null when it is not a (decodable, non-ignored) Curve pool. */
export function routedPool(address: string): PoolInfo | null {
  const key = address.toLowerCase();
  if (IGNORED_POOLS.has(key)) return null;
  const pool = poolsByAddress.get(key);
  return pool && pool.abi ? pool : null;
}

export function poolByAddress(address: string): PoolInfo | null {
  return poolsByAddress.get(address.toLowerCase()) ?? null;
}

export function poolById(id: number): PoolInfo | null {
  return poolsById.get(id) ?? null;
}

export function coinByAddress(address: string | undefined | null): CoinInfo | null {
  if (typeof address !== 'string') return null;
  return coinsByAddress.get(address.toLowerCase()) ?? null;
}

export function labelOf(address: string): string | null {
  return labels[address.toLowerCase()] ?? null;
}

/** The pool name as the feed has always shown it. */
export function modifiedPoolName(pool: PoolInfo): string | null {
  const lowercasedAddress = pool.address.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(manualLaborLabels, lowercasedAddress)) {
    return manualLaborLabels[lowercasedAddress];
  }
  if (!pool.name) return null;
  let name = pool.name;
  if (name.startsWith('Curve.fi ')) name = name.replace('Curve.fi ', '');
  const nameParts = name.split(':');
  return nameParts.length > 1 ? nameParts[1].trim() : name;
}

/**
 * Looks for pools created since the snapshot. Runs at most every few hours (the time of the last run is kept
 * on disk, because the process itself only lives for minutes) and never blocks the feed: a failed lookup is
 * simply tried again after the next restart.
 */
export async function discoverNewPools(): Promise<void> {
  const stored = readJsonFile<Discovered>(DISCOVERED_FILE(), { lastDiscoveryAt: 0, pools: [], coins: {} });
  if (Date.now() - (stored.lastDiscoveryAt ?? 0) < DISCOVERY_EVERY_MS) return;

  let apiPools: any[];
  try {
    const response = await fetch(CURVE_POOLS_URL, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    apiPools = (await response.json())?.data?.poolData;
    if (!Array.isArray(apiPools) || apiPools.length === 0) throw new Error('empty pool list');
  } catch (err) {
    console.error('[pools] discovery failed, keeping the known pools:', (err as Error).message);
    return;
  }

  const newPools: StoredPool[] = [];
  const newCoins: Record<string, CoinInfo> = {};
  const noAbi: Record<string, number> = {};
  const rememberCoin = (address: string, symbol: string | null, decimals: number | null) => {
    if (coinsByAddress.has(address.toLowerCase())) return;
    const coin: CoinInfo = { id: ++maxCoinId, address, symbol, decimals };
    addCoin(coin);
    newCoins[address.toLowerCase()] = coin;
  };

  for (const apiPool of apiPools) {
    try {
      if (typeof apiPool?.address !== 'string' || poolsByAddress.has(apiPool.address.toLowerCase())) continue;
      const variant =
        abiByImplementation[`${apiPool.registryId}|${apiPool.implementation ?? ''}`] ??
        abiByImplementation[`${apiPool.registryId}|*`];
      if (variant === undefined) {
        // A pool type the bot has never decoded (e.g. the twocrypto-ng factory). Not followed.
        noAbi[apiPool.registryId] = (noAbi[apiPool.registryId] ?? 0) + 1;
        continue;
      }
      const coins: string[] = [];
      for (const coin of apiPool.coins ?? []) {
        const address = toChecksumAddress(coin.address);
        coins.push(address);
        const decimals = Number(coin.decimals);
        rememberCoin(address, coin.symbol ?? null, Number.isFinite(decimals) ? decimals : null);
      }
      if (coins.length === 0) continue;
      const lpToken = apiPool.lpTokenAddress ? toChecksumAddress(apiPool.lpTokenAddress) : null;
      if (lpToken) rememberCoin(lpToken, apiPool.symbol ?? null, 18);
      const pool: StoredPool = {
        id: maxPoolId + 1,
        address: toChecksumAddress(apiPool.address),
        name: apiPool.name ?? apiPool.symbol ?? apiPool.address,
        coins,
        lpToken,
        basePool: apiPool.basePoolAddress ? toChecksumAddress(apiPool.basePoolAddress) : null,
        abi: variant,
      };
      addPool(pool);
      newPools.push(pool);
    } catch (err) {
      console.error(`[pools] could not add pool ${apiPool?.address}:`, (err as Error).message);
    }
  }

  writeJsonFile(DISCOVERED_FILE(), {
    lastDiscoveryAt: Date.now(),
    pools: [...(stored.pools ?? []), ...newPools],
    coins: { ...(stored.coins ?? {}), ...newCoins },
  });
  console.log(
    `[pools] discovery: ${newPools.length} new pools added, ${poolsByAddress.size} known.` +
      (Object.keys(noAbi).length > 0 ? ` Not followed (unknown pool type): ${JSON.stringify(noAbi)}` : '')
  );
}
