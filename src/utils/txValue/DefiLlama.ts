import axios from 'axios';

interface LlamaPriceResponse {
  coins: {
    [key: string]: {
      decimals: number;
      symbol: string;
      price: number;
      timestamp: number;
      confidence: number;
    };
  };
}

// Most swaps move the same few coins (USDC, USDT, crvUSD, WETH, ...). A price asked for a moment ago is reused,
// which removes most of the requests to DefiLlama without changing what gets printed.
const PRICE_REUSE_MS = 60_000;
const recentPrices = new Map<string, { price: number | null; at: number }>();

export async function getCurrentTokenPriceFromDefiLlama(token: string): Promise<number | null> {
  const key = token.toLowerCase();
  const recent = recentPrices.get(key);
  if (recent && Date.now() - recent.at < PRICE_REUSE_MS) return recent.price;

  let price: number | null = null;
  let answered = false;
  try {
    const url = `https://coins.llama.fi/prices/current/ethereum:${token}?searchWidth=4h`;
    const response = await axios.get<LlamaPriceResponse>(url, { timeout: 20_000 });
    const fullTokenKey = `ethereum:${token}`;
    answered = true;
    if (response.data.coins[fullTokenKey]) {
      price = response.data.coins[fullTokenKey].price;
    } else {
      console.log(`No price data for token: ${token}`);
    }
  } catch (err) {
    console.log(`Failed to fetch price from DefiLlama for token: ${token}, error: ${err}`);
  }

  // Only real answers are remembered; after a failed request the next transaction asks again.
  if (answered) {
    recentPrices.set(key, { price, at: Date.now() });
    if (recentPrices.size > 2000) recentPrices.clear();
  }
  return price;
}

export async function getHistoricalTokenPriceFromDefiLlama(tokenAddress: string, unixTimestamp: number): Promise<number | null> {
  try {
    const url = `https://coins.llama.fi/prices/historical/${unixTimestamp}/ethereum:${tokenAddress}?searchWidth=4h`;
    const response = await axios.get<LlamaPriceResponse>(url, { timeout: 20_000 });
    const fullTokenKey = `ethereum:${tokenAddress}`;
    if (response.data.coins[fullTokenKey]) {
      return response.data.coins[fullTokenKey].price;
    } else {
      console.log(`No historical price data for token: ${tokenAddress} at timestamp: ${unixTimestamp}`);
    }
  } catch (err) {
    console.log(`Failed to fetch historical price from DefiLlama for token: ${tokenAddress} at timestamp: ${unixTimestamp}, error: ${err}`);
  }
  return null;
}
