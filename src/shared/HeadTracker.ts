// This file is the same in every monitor bot repository that uses it (GeneralCurveSwapMonitor, scrvUSDbot,
// crvUSD_Monitor, ResupplyMonitor, yieldbasis_monitor, CurveProposalNotify, VoteMonitorCustom).
// Each repository keeps its own copy and depends on none of the others; when you fix something here,
// apply the same fix to the other copies.

import WebSocket from 'ws';
import { rpcRequest } from './Rpc.js';

export interface BlockHead {
  number: number;
  /** Missing when the head was learned through the HTTP fallback. */
  hash?: string;
  timestamp?: number;
  /** The header's 2048-bit log filter (hex). Missing when the head was learned through the HTTP fallback. */
  logsBloom?: string;
}

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
// Three missed slots: the subscription is considered silent and HTTP polling takes over until it is back.
const SILENCE_BEFORE_FALLBACK_MS = 40_000;
const FALLBACK_POLL_MS = 12_000;
// An open socket that delivered nothing for this long is treated as dead and replaced.
const SILENCE_BEFORE_RECONNECT_MS = 90_000;

/**
 * Follows the chain head through a single `newHeads` subscription.
 *
 * The socket reconnects on its own, and while it is silent the head is polled over HTTP,
 * so a dropped WebSocket never stops the bot.
 */
export function startHeadTracker(onHead: (head: BlockHead) => void): void {
  let lastHeadAt = Date.now();
  let reconnectDelay = RECONNECT_MIN_MS;
  let lastPolledNumber = 0;
  let dropCurrentSocket: (() => void) | null = null;
  let socketOpenedAt = 0;

  const connect = () => {
    const url = process.env.WEB_WS_MAINNET;
    if (!url) {
      console.error('[head] WEB_WS_MAINNET is not set, relying on HTTP polling only.');
      return;
    }

    const socket = new WebSocket(url);
    let alive = true;
    socketOpenedAt = Date.now();

    const scheduleReconnect = () => {
      if (!alive) return;
      alive = false;
      dropCurrentSocket = null;
      socket.removeAllListeners();
      socket.on('error', () => {});
      try {
        socket.terminate();
      } catch (err) {
        // already closed
      }
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    };

    dropCurrentSocket = scheduleReconnect;

    socket.on('open', () => {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['newHeads'] }));
    });

    socket.on('message', (data) => {
      let message: any;
      try {
        message = JSON.parse(data.toString());
      } catch (err) {
        return;
      }
      if (message.id === 1 && message.error) {
        console.error('[head] newHeads subscription rejected:', message.error.message);
        scheduleReconnect();
        return;
      }
      const header = message.method === 'eth_subscription' ? message.params?.result : null;
      if (!header?.number) return;

      reconnectDelay = RECONNECT_MIN_MS;
      lastHeadAt = Date.now();
      onHead({
        number: parseInt(header.number, 16),
        hash: header.hash,
        timestamp: parseInt(header.timestamp, 16),
        logsBloom: header.logsBloom,
      });
    });

    socket.on('close', () => {
      console.log('[head] WebSocket closed, reconnecting.');
      scheduleReconnect();
    });
    socket.on('error', (err) => {
      console.log('[head] WebSocket error:', err.message);
      scheduleReconnect();
    });
  };

  connect();

  setInterval(async () => {
    const silentFor = Date.now() - lastHeadAt;
    if (silentFor < SILENCE_BEFORE_FALLBACK_MS) return;
    const socketAge = Date.now() - socketOpenedAt;
    if (Math.min(silentFor, socketAge) > SILENCE_BEFORE_RECONNECT_MS && dropCurrentSocket) {
      console.log('[head] subscription silent, replacing the WebSocket.');
      dropCurrentSocket();
    }
    try {
      const number = parseInt(await rpcRequest<string>('eth_blockNumber', []), 16);
      if (number > lastPolledNumber) {
        lastPolledNumber = number;
        onHead({ number });
      }
    } catch (err) {
      console.error('[head] fallback poll failed:', (err as Error).message);
    }
  }, FALLBACK_POLL_MS);
}
