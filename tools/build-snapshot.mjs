// Builds data/curve-snapshot.json and data/labels.json from the exports in data/source/.
//
// data/source/ holds database exports about the Curve pools on Ethereum:
//   pools.json          every pool (address, name, coins, LP token, base pool)
//   pool_abi_map.json   pool id -> hash of its ABI
//   abis_distinct.json  the distinct pool ABIs
//   coins.json          id / symbol / decimals of every pool coin and LP token
//   labels.json         names of known router / aggregator contracts
// Optional second argument: a saved response of https://api.curve.finance/v1/getPools/all/ethereum,
// used to learn which factory implementation uses which ABI, so pools created later can be decoded.
//
// usage: node tools/build-snapshot.mjs [sourceDir] [curveApiResponse.json]
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { encodeEventSignature } from 'web3-eth-abi';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = process.argv[2] ?? path.join(root, 'data/source');
const apiFile = process.argv[3];
const read = (name) => JSON.parse(fs.readFileSync(path.join(sourceDir, name), 'utf8'));

const PARSED_EVENTS = new Set(['TokenExchange', 'TokenExchangeUnderlying', 'AddLiquidity', 'RemoveLiquidity', 'RemoveLiquidityOne', 'RemoveLiquidityImbalance']);
const USED_FUNCTIONS = new Set(['get_dy', 'get_dy_underlying', 'calc_token_amount', 'calc_withdraw_one_coin']);
const ZERO = '0x0000000000000000000000000000000000000000';

const pools = read('pools.json');
const abiHashByPool = new Map(read('pool_abi_map.json').map((row) => [row.pool_id, row.h]));
const abiByHash = new Map(read('abis_distinct.json').map((row) => [row.h, row.abi]));
const coinRows = read('coins.json');
const labelRows = read('labels.json');

// Only what the bot needs of an ABI: the six parsed events (keyed by topic0) and the four view functions
// used to simulate what a sandwiched user would have received.
function reduceAbi(abi) {
  const events = {};
  const functions = [];
  for (const item of abi) {
    if (item.type === 'event' && PARSED_EVENTS.has(item.name)) {
      const inputs = item.inputs.map(({ name, type, indexed }) => ({ name, type, indexed: !!indexed }));
      events[encodeEventSignature({ ...item, inputs })] = { name: item.name, inputs };
    } else if (item.type === 'function' && USED_FUNCTIONS.has(item.name)) {
      functions.push({
        name: item.name,
        inputs: item.inputs.map(({ name, type }) => ({ name, type })),
        outputs: (item.outputs ?? []).map(({ name, type }) => ({ name, type })),
      });
    }
  }
  return { events, functions };
}

const variants = [];
const variantIndex = new Map();
function variantOf(abi) {
  const reduced = reduceAbi(abi);
  const key = JSON.stringify(reduced);
  if (!variantIndex.has(key)) {
    variantIndex.set(key, variants.length);
    variants.push(reduced);
  }
  return variantIndex.get(key);
}

// Several rows can exist for one address; the database lookup returned the oldest one.
const coins = {};
for (const row of [...coinRows].sort((a, b) => a.id - b.id)) {
  const key = row.address.toLowerCase();
  if (!coins[key]) coins[key] = { id: row.id, address: row.address, symbol: row.symbol, decimals: row.decimals };
}

const apiPools = new Map();
if (apiFile) {
  const api = JSON.parse(fs.readFileSync(apiFile, 'utf8'));
  for (const pool of api.data?.poolData ?? api) apiPools.set(pool.address.toLowerCase(), pool);
}

const outPools = [];
const votes = new Map(); // "registryId|implementation" -> Map(variant -> count)
for (const pool of pools) {
  const abi = abiByHash.get(abiHashByPool.get(pool.id));
  const entry = {
    id: pool.id,
    address: pool.address,
    name: pool.name,
    coins: pool.coins ?? [],
    lpToken: pool.lp_token ?? null,
    basePool: pool.base_pool && pool.base_pool !== ZERO ? pool.base_pool : null,
    abi: abi ? variantOf(abi) : null,
  };
  outPools.push(entry);
  const api = apiPools.get(pool.address.toLowerCase());
  if (api && entry.abi !== null) {
    for (const key of [`${api.registryId}|${api.implementation ?? ''}`, `${api.registryId}|*`]) {
      if (!votes.has(key)) votes.set(key, new Map());
      votes.get(key).set(entry.abi, (votes.get(key).get(entry.abi) ?? 0) + 1);
    }
  }
}

// For pools created later: which ABI variant a factory implementation (or, failing that, a registry) uses.
const abiByImplementation = {};
for (const [key, counts] of votes) {
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const total = ranked.reduce((sum, [, n]) => sum + n, 0);
  // a registry-wide fallback is only trusted when the registry is uniform
  if (key.endsWith('|*') && ranked[0][1] !== total) continue;
  abiByImplementation[key] = ranked[0][0];
}

const maxCoinId = Math.max(...coinRows.map((row) => row.id));
const snapshot = { generatedAt: new Date().toISOString(), maxCoinId, maxPoolId: Math.max(...pools.map((p) => p.id)), abiVariants: variants, abiByImplementation, coins, pools: outPools };
fs.writeFileSync(path.join(root, 'data/curve-snapshot.json'), JSON.stringify(snapshot));

const labels = {};
for (const row of labelRows) labels[row.address.toLowerCase()] = row.label;
fs.writeFileSync(path.join(root, 'data/labels.json'), JSON.stringify(labels));

const topics = new Set(variants.flatMap((v) => Object.keys(v.events)));
console.log(`pools ${outPools.length} (${outPools.filter((p) => p.abi === null).length} without ABI), coins ${Object.keys(coins).length}, labels ${Object.keys(labels).length}`);
console.log(`ABI variants ${variants.length}, event signatures ${topics.size}, implementation rules ${Object.keys(abiByImplementation).length}`);
console.log(`snapshot ${(fs.statSync(path.join(root, 'data/curve-snapshot.json')).size / 1024).toFixed(0)} KB`);
