// This file is the same in every monitor bot repository that uses it (GeneralCurveSwapMonitor, scrvUSDbot,
// crvUSD_Monitor, ResupplyMonitor, yieldbasis_monitor, CurveProposalNotify, VoteMonitorCustom).
// Each repository keeps its own copy and depends on none of the others; when you fix something here,
// apply the same fix to the other copies.

/**
 * Minimal JSON-RPC client. Every call is counted per method, so the RPC footprint
 * can be read from the logs (logRpcUsage).
 */

export class RpcError extends Error {
  constructor(
    message: string,
    public readonly code?: number
  ) {
    super(message);
  }
}

const callCounts = new Map<string, number>();
const countingSince = Date.now();

function count(method: string): void {
  callCounts.set(method, (callCounts.get(method) ?? 0) + 1);
}

export function logRpcUsage(): void {
  const total = [...callCounts.values()].reduce((sum, n) => sum + n, 0);
  const minutes = (Date.now() - countingSince) / 60_000;
  const perDay = minutes > 0 ? Math.round((total / minutes) * 1440) : 0;
  console.log(
    `[rpc] ${total} calls in ${minutes.toFixed(1)} min (~${perDay}/day):`,
    JSON.stringify(Object.fromEntries(callCounts))
  );
}

function rpcUrl(): string {
  const url = process.env.WEB3_HTTP_MAINNET;
  if (!url) throw new Error('WEB3_HTTP_MAINNET is not set');
  return url;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface RpcOptions {
  /** Attempts in total. Transport failures and rate limits are always retried. */
  attempts?: number;
  /** Also retry when the node answers with a JSON-RPC error (e.g. a node that has not seen the block yet). */
  retryRpcErrors?: boolean;
}

const REQUEST_TIMEOUT_MS = 30_000;

async function post(body: unknown): Promise<any> {
  const response = await fetch(rpcUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // A node that accepts the connection and then never answers must not stall the bot.
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`RPC HTTP ${response.status}`);
  }
  return response.json();
}

function isRateLimit(error: { code?: number; message?: string }): boolean {
  const message = (error.message ?? '').toLowerCase();
  return (
    error.code === 429 ||
    error.code === -32005 ||
    message.includes('rate limit') ||
    message.includes('too many requests') ||
    message.includes('capacity')
  );
}

export async function rpcRequest<T = any>(method: string, params: unknown[], options: RpcOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 5;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(Math.min(250 * 2 ** (attempt - 1), 4000));
    count(method);
    try {
      const data = await post({ jsonrpc: '2.0', id: 1, method, params });
      if (data.error) {
        const rpcError = new RpcError(`${method}: ${data.error.message}`, data.error.code);
        if (options.retryRpcErrors || isRateLimit(data.error)) {
          lastError = rpcError;
          continue;
        }
        throw rpcError;
      }
      return data.result as T;
    } catch (error) {
      if (error instanceof RpcError) throw error;
      lastError = error; // transport failure: retry
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`${method} failed after ${attempts} attempts`);
}

/** Sends several calls in one HTTP request. Results come back in the order of `calls`; a failed call yields null. */
export async function rpcBatch(calls: { method: string; params: unknown[] }[], attempts = 5): Promise<any[]> {
  if (calls.length === 0) return [];
  if (calls.length === 1) {
    return [await rpcRequest(calls[0].method, calls[0].params, { attempts }).catch(() => null)];
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(Math.min(250 * 2 ** (attempt - 1), 4000));
    calls.forEach((call) => count(call.method));
    try {
      const data = await post(
        calls.map((call, id) => ({ jsonrpc: '2.0', id, method: call.method, params: call.params }))
      );
      if (!Array.isArray(data)) {
        lastError = new Error(`batch rejected: ${JSON.stringify(data).slice(0, 200)}`);
        continue;
      }
      const results = new Array(calls.length).fill(null);
      for (const entry of data) {
        if (typeof entry.id === 'number' && !entry.error) results[entry.id] = entry.result ?? null;
      }
      return results;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`batch failed after ${attempts} attempts`);
}

export const toHex = (n: number): string => '0x' + n.toString(16);
