import { Decimal } from 'decimal.js';
import { decodeParameter } from 'web3-eth-abi';
import { rpcRequest } from '../../shared/index.js';
import { PoolEvent } from './Decode.js';
import { PoolInfo, coinByAddress, poolByAddress } from './PoolDirectory.js';

/**
 * Turns pool events into transactions (who moved which coins), working on the events of one block held
 * in memory.
 */

export type TransactionKind = 'swap' | 'deposit' | 'remove';

export interface TxCoin {
  coin_id: number;
  /** Fixed 15 decimals, as the database column rendered it. */
  amount: string;
  direction: 'in' | 'out';
  symbol: string | null;
  address: string;
}

export interface ParsedTx {
  tx_id: number;
  event_id: number;
  pool_id: number;
  pool: PoolInfo;
  tx_hash: string;
  block_number: number;
  block_unixtime: string;
  transaction_type: TransactionKind;
  /** The address the pool event names (buyer / provider), not the sender of the transaction. */
  trader: string;
  tx_position: number;
  eventName: string;
  returnValues: Record<string, any>;
  coins: TxCoin[];
}

const ETHER = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
// Pools with underlying coins but no base pool; their underlying exchanges were never parsed.
const UNDERLYING_NOT_PARSED = new Set([2, 4, 5, 8, 10, 12, 16, 17, 18]);

let nextTxId = 1;

/** A number with exactly 15 decimals, as a string. */
function dbAmount(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  return new Decimal(String(value)).toFixed(15);
}

function newTx(event: PoolEvent, blockUnixtime: number, kind: TransactionKind, trader: string): ParsedTx {
  return {
    tx_id: nextTxId++,
    event_id: event.eventId,
    pool_id: event.pool.id,
    pool: event.pool,
    tx_hash: event.transactionHash,
    block_number: event.blockNumber,
    block_unixtime: String(blockUnixtime),
    transaction_type: kind,
    trader,
    tx_position: event.transactionIndex,
    eventName: event.event,
    returnValues: event.returnValues,
    coins: [],
  };
}

// Zero amounts are left out.
function addCoin(tx: ParsedTx, address: string, coinId: number, amount: number, direction: 'in' | 'out'): void {
  if (amount === 0) return;
  const coin = coinByAddress(address);
  tx.coins.push({ coin_id: coinId, amount: dbAmount(amount), direction, symbol: coin?.symbol ?? null, address: coin?.address ?? address });
}

function parseTokenExchange(event: PoolEvent, unixtime: number): ParsedTx | null {
  const poolCoins = event.pool.coins;
  const sold = coinByAddress(poolCoins[event.returnValues.sold_id]);
  if (!sold) return null;
  if (!sold.decimals && sold.decimals !== 0) return null;
  const soldAmount = event.returnValues.tokens_sold / 10 ** sold.decimals;
  const bought = coinByAddress(poolCoins[event.returnValues.bought_id]);
  if (!bought) return null;
  if (!bought.decimals && bought.decimals !== 0) return null;
  const boughtAmount = event.returnValues.tokens_bought / 10 ** bought.decimals;

  const tx = newTx(event, unixtime, 'swap', event.returnValues.buyer);
  addCoin(tx, sold.address, sold.id, Number(soldAmount.toFixed(15)), 'out');
  addCoin(tx, bought.address, bought.id, Number(boughtAmount.toFixed(15)), 'in');
  return tx;
}

// AddLiquidity, RemoveLiquidity and RemoveLiquidityImbalance share one shape: an amount per pool coin.
function parseLiquidityChange(event: PoolEvent, unixtime: number, kind: TransactionKind, direction: 'in' | 'out'): ParsedTx | null {
  const tx = newTx(event, unixtime, kind, event.returnValues.provider);
  event.pool.coins.forEach((address, index) => {
    const coin = coinByAddress(address);
    if (!coin) return;
    if (!coin.decimals) return;
    const amount = event.returnValues.token_amounts[index] / 10 ** coin.decimals;
    addCoin(tx, coin.address, coin.id, Number(amount.toFixed(15)), direction);
  });
  return tx;
}

// Old pools do not say which coin was withdrawn. It is found in the transaction's receipt: the transfer of
// exactly the withdrawn amount out of the pool.
async function coinAddressFromReceipt(event: PoolEvent): Promise<string | null> {
  let receipt: any;
  try {
    receipt = await rpcRequest('eth_getTransactionReceipt', [event.transactionHash]);
  } catch (error) {
    console.error('Error fetching receip for', event.transactionHash);
    return null;
  }
  if (!receipt) return null;
  const poolCoins = event.pool.coins.map((address) => address.toLowerCase());
  const transfers = (receipt.logs as any[]).filter((log) => poolCoins.includes(log.address.toLowerCase()));
  if (transfers.length === 0) return null;
  try {
    for (const log of transfers) {
      if (log.topics.length < 3) continue;
      const fromAddress = String(decodeParameter('address', log.topics[1]));
      const value = String(decodeParameter('uint256', log.data));
      if (value === event.returnValues.coin_amount && fromAddress === event.address) {
        return coinByAddress(log.address)?.address ?? log.address;
      }
    }
  } catch (error) {
    return null;
  }
  return null;
}

async function parseRemoveLiquidityOne(event: PoolEvent, unixtime: number): Promise<ParsedTx | null> {
  const poolCoins = event.pool.coins;
  let coinAddress: string | null | undefined;
  if (event.returnValues.coin_index) {
    coinAddress = poolCoins[event.returnValues.coin_index];
  } else {
    coinAddress = await coinAddressFromReceipt(event);
    // Ether does not show up as an ERC20 transfer.
    if (coinAddress === null && poolCoins.includes(ETHER)) coinAddress = ETHER;
  }
  if (!coinAddress) return null;

  const coin = coinByAddress(coinAddress);
  if (!coin) return null;
  if (!coin.decimals) return null;
  const amount = Number((event.returnValues.coin_amount / 10 ** coin.decimals).toFixed(15));

  const tx = newTx(event, unixtime, 'remove', event.returnValues.provider);
  addCoin(tx, coin.address, coin.id, amount, 'out');
  return tx;
}

// An exchange through a metapool names the base pool's LP amount; the real coin amount is the closest
// movement of that coin in the base pool within the same transaction.
function nearestBasePoolMovement(lpAmount: string, movements: TxCoin[], coinAddress: string): string | undefined {
  const transferAmount = new Decimal(lpAmount).dividedBy(new Decimal(10).pow(18));
  const ofCoin = movements.filter((movement) => movement.address === coinAddress);
  ofCoin.sort((a, b) =>
    transferAmount.minus(new Decimal(a.amount)).abs().comparedTo(transferAmount.minus(new Decimal(b.amount)).abs())
  );
  return ofCoin[0]?.amount;
}

function parseTokenExchangeUnderlying(event: PoolEvent, unixtime: number, parsedSoFar: ParsedTx[]): ParsedTx | null {
  if (UNDERLYING_NOT_PARSED.has(event.pool.id)) return null;
  const poolCoins = event.pool.coins;

  const soldEventId = parseInt(event.returnValues.sold_id);
  const boughtEventId = parseInt(event.returnValues.bought_id);
  let soldAmount: any = event.returnValues.tokens_sold;
  let boughtAmount: any = event.returnValues.tokens_bought;
  let soldCoin: { id: number; address: string } | null = null;
  let boughtCoin: { id: number; address: string } | null = null;

  // id 0 is the pool's own coin (e.g. PUSD in PUSD/3Crv); ids from 1 on are coins of the base pool.
  if (soldEventId === 0) {
    const coin = coinByAddress(poolCoins[soldEventId]);
    if (!coin) return null;
    if (!coin.decimals) return null;
    soldCoin = coin;
    soldAmount = event.returnValues.tokens_sold / 10 ** coin.decimals;
  } else if (boughtEventId === 0) {
    const coin = coinByAddress(poolCoins[boughtEventId]);
    if (!coin) return null;
    if (!coin.decimals) return null;
    boughtCoin = coin;
    boughtAmount = event.returnValues.tokens_bought / 10 ** coin.decimals;
  }

  const basePoolMovements = (): { basePool: PoolInfo; movements: TxCoin[] } | null => {
    if (!event.pool.basePool) return null;
    const basePool = poolByAddress(event.pool.basePool);
    if (!basePool || !basePool.coins) return null;
    const movements = parsedSoFar
      .filter((tx) => tx.pool_id === basePool.id && tx.tx_hash === event.transactionHash)
      .flatMap((tx) => tx.coins);
    return { basePool, movements };
  };

  if (soldEventId !== 0) {
    const base = basePoolMovements();
    if (!base) return null;
    const address = base.basePool.coins[soldEventId - 1];
    if (typeof address !== 'string') throw new Error(`base pool of ${event.pool.address} has no coin ${soldEventId - 1}`);
    const coin = coinByAddress(address);
    soldCoin = coin;
    soldAmount = nearestBasePoolMovement(event.returnValues.tokens_sold, base.movements, address);
  }
  if (boughtEventId !== 0) {
    const base = basePoolMovements();
    if (!base) return null;
    const address = base.basePool.coins[boughtEventId - 1];
    if (typeof address !== 'string') throw new Error(`base pool of ${event.pool.address} has no coin ${boughtEventId - 1}`);
    const coin = coinByAddress(address);
    boughtCoin = coin;
    boughtAmount = nearestBasePoolMovement(event.returnValues.tokens_bought, base.movements, address);
  }

  const tx = newTx(event, unixtime, 'swap', event.returnValues.buyer);
  // Both coins must be known, otherwise the transaction is kept without coins (and never announced).
  if (soldCoin && boughtCoin) {
    addCoin(tx, soldCoin.address, soldCoin.id, Number(soldAmount), 'out');
    addCoin(tx, boughtCoin.address, boughtCoin.id, Number(boughtAmount), 'in');
  }
  return tx;
}

/**
 * Parses the events of one block. Order matters: plain events first, then single-coin withdrawals (may need
 * a receipt), and exchanges through a metapool last, because those look at what was parsed for the base pool.
 */
export async function parseBlockEvents(events: PoolEvent[], blockUnixtime: number): Promise<ParsedTx[]> {
  const parsed: ParsedTx[] = [];
  const attempt = async (event: PoolEvent, parse: () => ParsedTx | null | Promise<ParsedTx | null>) => {
    try {
      const tx = await parse();
      if (tx) parsed.push(tx);
    } catch (error) {
      console.error(`[parse] ${event.event} in ${event.transactionHash}:`, error);
    }
  };

  for (const event of events) {
    if (event.event === 'TokenExchange') await attempt(event, () => parseTokenExchange(event, blockUnixtime));
    else if (event.event === 'AddLiquidity') await attempt(event, () => parseLiquidityChange(event, blockUnixtime, 'deposit', 'in'));
    else if (event.event === 'RemoveLiquidity') await attempt(event, () => parseLiquidityChange(event, blockUnixtime, 'remove', 'out'));
    else if (event.event === 'RemoveLiquidityImbalance') await attempt(event, () => parseLiquidityChange(event, blockUnixtime, 'remove', 'out'));
  }
  for (const event of events) {
    if (event.event === 'RemoveLiquidityOne') await attempt(event, () => parseRemoveLiquidityOne(event, blockUnixtime));
  }
  const beforeUnderlying = [...parsed];
  for (const event of events) {
    if (event.event === 'TokenExchangeUnderlying') {
      await attempt(event, () => parseTokenExchangeUnderlying(event, blockUnixtime, beforeUnderlying));
    }
  }

  return parsed.sort((a, b) => a.pool_id - b.pool_id || a.tx_position - b.tx_position || a.tx_id - b.tx_id);
}
