import axios from 'axios';
import type { SummaryTarget } from './TelegramBot.js';

/**
 * Sending the weekly summary so that it is printed once and only once.
 *
 * A send ends in one of three ways:
 *   delivered  Telegram answered with the message's id
 *   failed     Telegram did not take it, for sure (it said no, or was never reached): sending again is safe
 *   unknown    no usable answer (timeout, dropped connection, gateway error): the message may be in the group
 * After "unknown" nothing is sent again before findDelivered has looked for the message in the group. A bot cannot read
 * a group's history, but it can forward a message by its id: the check forwards the messages in question into another
 * chat, reads them there and deletes the copies.
 */

// (TELEGRAM_API_BASE: a stand-in server, for local tests only)
const API_BASE = () => process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

const REQUEST_TIMEOUT_MS = 30_000;
export const SEND_TIMEOUT_MS = REQUEST_TIMEOUT_MS + 5_000; // after this a send has ended, with or without an answer
const RATE_WAIT_MAX_MS = 10 * 60_000; // one check waits out Telegram's rate limit at most this long in all
const MAX_MISSES = 300; // ids in a row without a message at which a search without a far end stops
const MAX_OLDER = 10; // older messages in a row at which a downward search without a lower end stops
const MAX_CALLS = 1500;

export type SendOutcome =
  | { kind: 'delivered'; messageId: number }
  | { kind: 'failed'; why: string }
  | { kind: 'unknown'; why: string };

type ApiResult =
  | { ok: true; result: any }
  | { ok: false; definite: boolean; code: number | null; description: string; retryAfter: number | null };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(target: SummaryTarget, method: string, params: Record<string, any>): Promise<ApiResult> {
  try {
    const res = await axios.post(`${API_BASE()}/bot${target.token}/${method}`, params, {
      timeout: REQUEST_TIMEOUT_MS,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      validateStatus: () => true,
    });
    const body = res.data;
    if (body && typeof body === 'object' && body.ok === true) return { ok: true, result: body.result };
    if (body && typeof body === 'object' && body.ok === false) {
      const code = Number(body.error_code ?? res.status);
      return {
        ok: false,
        definite: code >= 400 && code < 500, // Telegram itself refused the call; a 5xx can hide a call that went through
        code,
        description: String(body.description ?? ''),
        retryAfter: typeof body.parameters?.retry_after === 'number' ? body.parameters.retry_after : null,
      };
    }
    return { ok: false, definite: false, code: res.status, description: 'no answer from Telegram itself', retryAfter: null };
  } catch (err: any) {
    // never connected: nothing reached Telegram. Everything else (timeout, reset) may have been received
    const neverReached = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(err?.code);
    return {
      ok: false,
      definite: neverReached,
      code: null,
      description: String(err?.code ?? err?.name ?? 'error'),
      retryAfter: null,
    };
  }
}

export async function sendSummary(target: SummaryTarget, html: string): Promise<SendOutcome> {
  const res = await call(target, 'sendMessage', {
    chat_id: target.chatId,
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  if (res.ok) {
    const messageId = Number(res.result?.message_id);
    if (Number.isSafeInteger(messageId)) return { kind: 'delivered', messageId };
    return { kind: 'unknown', why: 'an answer without a message id' };
  }
  const why = `${res.code ?? ''} ${res.description}`.trim();
  return res.definite ? { kind: 'failed', why } : { kind: 'unknown', why };
}

// a message's text as Telegram shows it: no tags, single spaces
export function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

type Seen = { exists: false } | { exists: true; date: number | null; text: string; ours: boolean };

/**
 * Looks for the summary among the group's messages. Returns its id, or null when it is not there.
 * THROWS while there is no clear answer: then nothing is known, and nothing may be sent.
 *
 *   baselineId  a message id of the group from before the first send: the summary's id is above it
 *   upperId     the id of a message this bot sent after the send had ended: the summary's id is below it
 * With both, every id between them is looked at: that answer is exact. With the baseline alone the search goes upward
 * from it until the ids end (MAX_MISSES ids in a row without a message); with the upper id alone, downward until the
 * messages are older than the send.
 */
export async function findDelivered(
  target: SummaryTarget,
  wanted: { text: string; notBefore: number; baselineId: number | null; upperId: number | null }
): Promise<number | null> {
  const { text, notBefore, baselineId, upperId } = wanted;
  if (baselineId === null && upperId === null) throw new Error('delivery check: no message id to search from yet');

  const botId = Number(target.token.split(':')[0]);
  let waited = 0;
  let calls = 0;

  async function api(method: string, params: Record<string, any>): Promise<ApiResult> {
    for (;;) {
      if (++calls > MAX_CALLS) throw new Error('delivery check: too many messages to look through');
      const res = await call(target, method, params);
      if (!res.ok && res.code === 429 && waited < RATE_WAIT_MAX_MS) {
        const wait = ((res.retryAfter ?? 5) + 1) * 1000;
        waited += wait;
        await sleep(wait);
        continue;
      }
      return res;
    }
  }

  // In a group that forbids forwarding every message looks like one that cannot be forwarded: no answer is possible.
  const chat = await api('getChat', { chat_id: target.chatId });
  if (!chat.ok) throw new Error(`delivery check: the group cannot be read (${chat.code ?? ''} ${chat.description})`);
  if (chat.result?.has_protected_content) throw new Error('delivery check: the group forbids forwarding');

  // one message of the group by its id
  async function look(id: number): Promise<Seen> {
    const res = await api('forwardMessage', {
      chat_id: target.probeChatId,
      from_chat_id: target.chatId,
      message_id: id,
      disable_notification: true,
    });
    if (res.ok) {
      const copy = res.result;
      // the copy has done its job; if the delete fails a stray copy stays in the other chat, nothing more
      const gone = await api('deleteMessage', { chat_id: target.probeChatId, message_id: copy.message_id });
      if (!gone.ok) {
        console.error(`delivery check: a forwarded copy stays in the other chat (${gone.code ?? ''} ${gone.description})`);
      }
      const origin = copy.forward_origin;
      const date = origin?.date ?? copy.forward_date ?? null;
      const senderId = origin?.sender_user?.id ?? copy.forward_from?.id ?? null;
      return {
        exists: true,
        date: typeof date === 'number' ? date : null,
        text: plainText(String(copy.text ?? '')),
        ours: senderId === null || senderId === botId,
      };
    }
    const d = res.description.toLowerCase();
    // only these two answers mean "no message with this id"
    if (res.definite && (d.includes('message to forward not found') || d.includes('message_id_invalid'))) {
      return { exists: false };
    }
    // a message that is there but is not a text of ours (a "joined the group" line and the like)
    if (res.definite && d.includes("can't be forwarded")) return { exists: true, date: null, text: '', ours: false };
    throw new Error(`delivery check: no clear answer for message ${id} (${res.code ?? ''} ${res.description})`);
  }

  if (upperId !== null) {
    // downward from the bot's own later message
    const lowest = baselineId !== null ? baselineId + 1 : 1;
    let older = 0;
    let misses = 0;
    for (let id = upperId - 1; id >= lowest; id--) {
      const seen = await look(id);
      if (!seen.exists) {
        if (baselineId === null && ++misses >= MAX_MISSES) break; // below the group's first message
        continue;
      }
      misses = 0;
      const fresh = seen.date === null || seen.date >= notBefore;
      if (seen.ours && seen.text === text && (baselineId !== null || fresh)) return id;
      if (baselineId !== null) continue; // a known lower end: every id down to it is looked at
      // No lower end: stop once the messages are older than the send. One old date alone does not count, because a
      // message that somebody forwarded into the group carries the date of its original.
      older = fresh ? 0 : older + 1;
      if (older >= MAX_OLDER) break;
    }
    return null;
  }

  // upward from the last id known before the send, until the ids end
  let misses = 0;
  for (let id = (baselineId as number) + 1; misses < MAX_MISSES; id++) {
    const seen = await look(id);
    if (!seen.exists) {
      misses++;
      continue;
    }
    misses = 0;
    if (seen.ours && seen.text === text) return id;
  }
  return null;
}
