import { rpcRequest, toHex } from '../../shared/index.js';
import { CoinDetail, TransactionDetail } from '../../Interfaces.js';
import { getCurrentTokenPriceFromDefiLlama, getHistoricalTokenPriceFromDefiLlama } from '../txValue/DefiLlama.js';
import { Envelope, fetchEnvelopes } from './Envelope.js';
import { callPool } from './EthCall.js';
import { ParsedTx, TxCoin } from './Parse.js';
import { coinByAddress, labelOf, modifiedPoolName } from './PoolDirectory.js';

/**
 * Sandwich detection for the transactions of one block. A sandwich is two opposite swaps of one trader in one
 * pool with other users' transactions in between; the victim's loss is what the pool would have paid out one
 * block earlier.
 */

export interface UserLossDetail {
  unit: string;
  unitAddress: string;
  amount: number;
  lossInPercentage: number;
}

export interface SandwichDetail {
  frontrun: TransactionDetail;
  center: TransactionDetail[];
  backrun: TransactionDetail;
  user_losses_details: UserLossDetail[];
  label: string;
  poolAddress: string;
  poolName: string;
  lossInUsd: number;
}

interface SandwichLoss {
  amount: number;
  unit: string;
  unitAddress: string;
  lossInPercentage: number;
}

interface LossTransaction extends SandwichLoss {
  tx: ParsedTx;
  lossInUsd: number | null;
}

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// Blocks older than this are priced with DefiLlama's historical prices (only relevant when replaying).
const CURRENT_PRICE_MAX_AGE_S = 3600;

const sortedCoins = (tx: ParsedTx): TxCoin[] => [...tx.coins].sort((a, b) => a.coin_id - b.coin_id);

/** A parsed transaction in the shape the feed publishes; sender and called contract come from the envelope. */
export function toTransactionDetail(tx: ParsedTx, envelope: Envelope): TransactionDetail {
  const coinsLeavingWallet: CoinDetail[] = [];
  const coinsEnteringWallet: CoinDetail[] = [];
  for (const coin of sortedCoins(tx)) {
    const detail = { coin_id: coin.coin_id, amount: coin.amount, name: coin.symbol!, address: coin.address } as unknown as CoinDetail;
    coin.direction === 'out' ? coinsLeavingWallet.push(detail) : coinsEnteringWallet.push(detail);
  }
  return {
    tx_id: tx.tx_id,
    pool_id: tx.pool_id,
    event_id: tx.event_id,
    tx_hash: tx.tx_hash,
    block_number: tx.block_number,
    block_unixtime: tx.block_unixtime as unknown as number,
    transaction_type: tx.transaction_type as TransactionDetail['transaction_type'],
    called_contract_by_user: envelope.to!,
    trader: envelope.from,
    tx_position: tx.tx_position,
    coins_leaving_wallet: coinsLeavingWallet,
    coins_entering_wallet: coinsEnteringWallet,
  };
}

/** The label of a called contract as the feed shows it: its name if known, otherwise the address itself. */
export function calledContractLabel(address: string): string {
  const label = labelOf(address);
  return !label || label.startsWith('Contract Address') ? address : label;
}

async function priceOf(coinAddress: string, blockUnixtime: number): Promise<number | null> {
  if (Date.now() / 1000 - blockUnixtime > CURRENT_PRICE_MAX_AGE_S) {
    return getHistoricalTokenPriceFromDefiLlama(coinAddress, blockUnixtime);
  }
  return getCurrentTokenPriceFromDefiLlama(coinAddress);
}

// USD value of a transaction: for a swap the first coin with a known price, otherwise the sum of all coins.
async function priceTransaction(tx: ParsedTx): Promise<number | null> {
  const coins = sortedCoins(tx);
  const unixtime = Number(tx.block_unixtime);
  if (tx.transaction_type === 'swap') {
    for (const coin of coins) {
      const price = await priceOf(coin.address, unixtime);
      if (price !== null) return price * Number(coin.amount);
    }
    return null;
  }
  let totalValue = 0;
  for (const coin of coins) {
    const price = await priceOf(coin.address, unixtime);
    if (price !== null) totalValue += price * Number(coin.amount);
  }
  return totalValue > 0 ? totalValue : null;
}

async function lossForExchange(tx: ParsedTx): Promise<SandwichLoss | null> {
  const inCoin = sortedCoins(tx).find((coin) => coin.direction === 'in');
  if (!inCoin) return null;
  const amountUnhappyUser = Number(inCoin.amount);
  const { sold_id: FROM, bought_id: TO, tokens_sold: AMOUNT_IN } = tx.returnValues;
  const raw: any = await callPool(tx.pool, 'get_dy', [FROM, TO, AMOUNT_IN], tx.block_number - 1);
  const decimals = coinByAddress(inCoin.address)?.decimals;
  if (!decimals) return null;
  const amountHappyUser = raw / 10 ** decimals;
  const lossAmount = amountHappyUser - amountUnhappyUser;
  return { amount: lossAmount, unit: inCoin.symbol!, unitAddress: inCoin.address, lossInPercentage: (lossAmount / amountHappyUser) * 100 };
}

async function lossForExchangeUnderlying(tx: ParsedTx): Promise<SandwichLoss | null> {
  const coins = sortedCoins(tx);
  const inCoin = coins.find((coin) => coin.direction === 'in');
  if (!inCoin) return null;
  const outCoin = coins.find((coin) => coin.direction === 'out');
  if (!outCoin) return null;
  const roundedAmount = outCoin.amount;
  if (!roundedAmount || isNaN(Number(roundedAmount))) return null;
  const coinInDecimals = coinByAddress(outCoin.address)?.decimals;
  const amountUnhappyUser = Number(inCoin.amount);
  const { sold_id: FROM, bought_id: TO } = tx.returnValues;
  let amountIn: string;
  try {
    amountIn = BigInt(roundedAmount.split('.')[0] + roundedAmount.split('.')[1].slice(0, coinInDecimals!)).toString();
  } catch (err) {
    console.log(err);
    return null;
  }
  const raw: any = await callPool(tx.pool, 'get_dy_underlying', [FROM, TO, amountIn], tx.block_number - 1);
  const decimals = coinByAddress(inCoin.address)?.decimals;
  if (!decimals) return null;
  const amountHappyUser = raw / 10 ** decimals;
  const lossAmount = amountHappyUser - amountUnhappyUser;
  return { amount: lossAmount, unit: inCoin.symbol!, unitAddress: inCoin.address, lossInPercentage: (lossAmount / amountHappyUser) * 100 };
}

// The LP amount a depositor really received: the LP-token transfer of that block closest to the expected amount.
async function closestLpTransfer(lpToken: string, blockNumber: number, expected: number): Promise<number | null> {
  let logs: any[];
  try {
    logs = await rpcRequest<any[]>('eth_getLogs', [
      { address: lpToken, topics: [TRANSFER_TOPIC], fromBlock: toHex(blockNumber), toBlock: toHex(blockNumber) },
    ]);
  } catch (err) {
    console.log('Error in getPastEvents:', err);
    return null;
  }
  if (!Array.isArray(logs)) return null;
  const amounts = logs.map((log) => Number(BigInt(log.data === '0x' ? '0x0' : log.data).toString()) / 1e18);
  if (amounts.length === 0) throw new TypeError('Reduce of empty array with no initial value');
  return amounts.reduce((prev, curr) => (Math.abs(curr - expected) < Math.abs(prev - expected) ? curr : prev));
}

async function lossForDeposit(tx: ParsedTx): Promise<SandwichLoss | null> {
  const lpToken = tx.pool.lpToken ? coinByAddress(tx.pool.lpToken) : null;
  const calcTokenAmount = tx.pool.abi?.functions.find((fn) => fn.name === 'calc_token_amount');
  if (!calcTokenAmount) throw new Error('calc_token_amount function not found in ABI');
  const amounts = tx.returnValues.token_amounts;
  const params = calcTokenAmount.inputs.length === 2 ? [amounts, true] : [amounts];
  try {
    const raw: any = await callPool(tx.pool, 'calc_token_amount', params, tx.block_number - 1);
    if (!lpToken || !lpToken.decimals) return null;
    const amountHappyUser = raw / 10 ** lpToken.decimals;
    const amountUnhappyUser = await closestLpTransfer(lpToken.address, tx.block_number, amountHappyUser);
    if (!amountUnhappyUser) return null;
    const lossAmount = amountHappyUser - amountUnhappyUser;
    return { amount: lossAmount, unit: lpToken.symbol!, unitAddress: lpToken.address, lossInPercentage: (lossAmount / amountHappyUser) * 100 };
  } catch (err) {
    console.log(err);
    return null;
  }
}

async function lossForWithdraw(tx: ParsedTx): Promise<SandwichLoss | null> {
  const outCoin = sortedCoins(tx).find((coin) => coin.direction === 'out');
  if (!outCoin) return null;
  const amount = tx.returnValues.token_amount;
  const position = tx.pool.coins.map((coin) => coin.toLowerCase()).indexOf(outCoin.address.toLowerCase());
  const raw: any = amount === undefined ? undefined : await callPool(tx.pool, 'calc_withdraw_one_coin', [amount, position], tx.block_number - 1);
  if (raw === undefined) return null;
  const decimals = coinByAddress(outCoin.address)?.decimals;
  if (!decimals) return null;
  const amountHappyUser = raw / 10 ** decimals;
  const lossAmount = amountHappyUser - Number(outCoin.amount);
  return { amount: lossAmount, unit: outCoin.symbol!, unitAddress: outCoin.address, lossInPercentage: (lossAmount / amountHappyUser) * 100 };
}

async function lossOfCurveUser(tx: ParsedTx): Promise<SandwichLoss | null> {
  if (tx.transaction_type === 'swap') {
    if (tx.eventName === 'TokenExchange') return lossForExchange(tx);
    if (tx.eventName === 'TokenExchangeUnderlying') return lossForExchangeUnderlying(tx);
    return null;
  }
  if (tx.transaction_type === 'deposit') return lossForDeposit(tx);
  if (tx.transaction_type === 'remove') return lossForWithdraw(tx);
  return null;
}

// Pairs of opposite swaps by the same trader. Of several back-runs for one front-run the earliest is kept.
function botTransactionPairs(candidate: ParsedTx[]): ParsedTx[][] {
  let pairs: ParsedTx[][] = [];
  candidate.sort((a, b) => a.tx_position - b.tx_position);

  for (let i = 0; i < candidate.length; i++) {
    for (let j = i + 1; j < candidate.length; j++) {
      const tx1 = candidate[i];
      const tx2 = candidate[j];
      if (tx1.trader === tx2.trader && tx1.transaction_type === 'swap' && tx2.transaction_type === 'swap') {
        const tx1Coins = sortedCoins(tx1);
        const tx2Coins = sortedCoins(tx2);
        const tx1InCoin = tx1Coins.find((coin) => coin.direction === 'in');
        const tx1OutCoin = tx1Coins.find((coin) => coin.direction === 'out');
        const tx2InCoin = tx2Coins.find((coin) => coin.direction === 'in');
        const tx2OutCoin = tx2Coins.find((coin) => coin.direction === 'out');
        if (tx1InCoin && tx1OutCoin && tx2InCoin && tx2OutCoin) {
          if (tx1InCoin.coin_id === tx2OutCoin.coin_id && tx1OutCoin.coin_id === tx2InCoin.coin_id) {
            pairs.push([tx1, tx2]);
          }
        }
      }
    }
  }

  if (pairs.length > 1) {
    const groupedByFrontrun: Record<number, ParsedTx[][]> = {};
    for (const pair of pairs) {
      const position = pair[0].tx_position;
      if (!groupedByFrontrun[position]) groupedByFrontrun[position] = [];
      groupedByFrontrun[position].push(pair);
    }
    pairs = [];
    for (const key in groupedByFrontrun) {
      const group = groupedByFrontrun[key];
      if (group.length > 1) group.sort((a, b) => a[1].tx_position - b[1].tx_position);
      pairs.push(group[0]);
    }
  }
  return pairs;
}

async function lossesOfSandwich(pair: ParsedTx[], candidate: ParsedTx[]): Promise<LossTransaction[]> {
  const between = candidate.filter((tx) => tx.tx_position > pair[0].tx_position && tx.tx_position < pair[1].tx_position);
  const losses: LossTransaction[] = [];
  for (const tx of between) {
    const lossInfo = await lossOfCurveUser(tx);
    if (!lossInfo) continue;
    if (lossInfo.amount > 0) {
      const priced = await priceTransaction(tx);
      const lossInUsd = priced ? (priced * lossInfo.lossInPercentage) / 100 : null;
      losses.push({ ...lossInfo, tx, lossInUsd });
    }
  }
  return losses;
}

const announced = new Set<string>();

/**
 * Finds the sandwiches among the parsed transactions of a block and returns them ready to announce.
 * Only sandwiches that cost a Curve user something are returned.
 */
export async function detectSandwiches(parsedTx: ParsedTx[]): Promise<SandwichDetail[]> {
  const groups: { [key: string]: ParsedTx[] } = {};
  for (const tx of parsedTx) {
    const key = `${tx.block_number}-${tx.pool_id}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(tx);
  }

  const found: { pair: ParsedTx[]; losses: LossTransaction[] }[] = [];
  for (const key in groups) {
    const candidate = groups[key];
    if (candidate.length < 2) continue;
    for (const pair of botTransactionPairs(candidate)) {
      const id = `${pair[0].tx_hash}:${pair[0].event_id}|${pair[1].tx_hash}:${pair[1].event_id}`;
      if (announced.has(id)) continue;
      const losses = await lossesOfSandwich(pair, candidate);
      announced.add(id);
      if (announced.size > 5000) announced.clear();
      if (losses.length > 0) found.push({ pair, losses });
    }
  }
  if (found.length === 0) return [];

  const envelopes = await fetchEnvelopes(found.flatMap(({ pair, losses }) => [...pair, ...losses.map((loss) => loss.tx)].map((tx) => tx.tx_hash)));
  const detailOf = (tx: ParsedTx): TransactionDetail | null => {
    const envelope = envelopes.get(tx.tx_hash.toLowerCase());
    if (!envelope || !envelope.to) return null;
    return toTransactionDetail(tx, envelope);
  };

  const sandwiches: SandwichDetail[] = [];
  for (const { pair, losses } of found) {
    const frontrun = detailOf(pair[0]);
    const backrun = detailOf(pair[1]);
    if (!frontrun || !backrun) {
      console.log(`[sandwich] sender lookup failed for ${pair[0].tx_hash} / ${pair[1].tx_hash}`);
      continue;
    }
    const center: TransactionDetail[] = [];
    const userLossesDetails: UserLossDetail[] = [];
    for (const loss of losses) {
      const centerTransaction = detailOf(loss.tx);
      if (centerTransaction) center.push(centerTransaction);
      userLossesDetails.push({ unit: loss.unit, unitAddress: loss.unitAddress, amount: loss.amount, lossInPercentage: loss.lossInPercentage });
    }
    if (center.length === 0) continue;
    sandwiches.push({
      frontrun,
      center,
      backrun,
      user_losses_details: userLossesDetails,
      label: calledContractLabel(center[0].called_contract_by_user),
      poolAddress: pair[0].pool.address,
      poolName: modifiedPoolName(pair[0].pool)!,
      lossInUsd: losses[0].lossInUsd!,
    });
  }
  return sandwiches;
}
