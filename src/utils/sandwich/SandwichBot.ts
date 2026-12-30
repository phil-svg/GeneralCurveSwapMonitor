import TelegramBot from 'node-telegram-bot-api';
import dotenv from 'dotenv';
import fs from 'fs';
import { EventEmitter } from 'events';
import { telegramPolling } from '../../shared/index.js';
import { SandwichDetail } from '../curve/Sandwich.js';
import { buildSandwichMessage, send } from './SandwichMessage.js';
import { isDryRun, recordInsteadOfSending } from '../telegram/DryRun.js';

/**
 * Announces sandwiches.
 *
 * With a second bot's credentials in ../.env.sandwich the messages are posted by that bot into its own group.
 * If that file is missing, its token is not accepted by Telegram, or a message is refused, the sandwich is
 * posted by this bot into the general swap group instead, so it is never lost.
 */
export function startSandwichAnnouncer(env: string, stream: EventEmitter, generalMessages: EventEmitter): void {
  let settings: Record<string, string> = {};
  try {
    settings = dotenv.parse(fs.readFileSync('../.env.sandwich'));
  } catch (err) {
    console.log('[sandwich] no ../.env.sandwich found: sandwiches are posted into the general swap group.');
  }

  const token = env === 'prod' ? settings.TELEGRAM_SANDWICHMONITOR_PROD_KEY : settings.TELEGRAM_SANDWICHMONITOR_TEST_KEY;
  const groupID = env === 'prod' ? settings.TELEGRAM_PROD_GROUP_ID : settings.TELEGRAM_TEST_GROUP_ID;

  let bot: TelegramBot | null = null;
  if (token && groupID) {
    const candidate = new TelegramBot(token, { polling: false });
    bot = candidate;
    // Ask Telegram once whether it knows this bot. A dead token would otherwise only show with the first sandwich.
    candidate
      .getMe()
      .then(() => {
        if (!telegramPolling()) return;
        candidate.on('message', async (msg) => {
          if (msg.text === 'bot u with us') {
            await new Promise((resolve) => setTimeout(resolve, 850));
            candidate.sendMessage(msg.chat.id, 'right here ser').catch(() => {});
          }
        });
        candidate.startPolling().catch((err) => console.error('[sandwich] could not start reading messages:', err?.message ?? err));
      })
      .catch((err) => {
        const message = String(err?.message ?? err);
        if (message.includes('401')) {
          console.error(
            `[sandwich] Telegram does not accept the ${env} token in ../.env.sandwich (${message}). ` +
              'Sandwiches are posted into the general swap group until the token is fixed.'
          );
          bot = null;
        } else {
          console.error('[sandwich] could not verify the sandwich bot token (will still try to send):', message);
        }
      });
  }

  const viaGeneralGroup = (message: string) => generalMessages.emit('newMessage', message);

  stream.on('NewSandwich', async (sandwich: SandwichDetail) => {
    try {
      console.dir(sandwich, { depth: null, colors: true });
      const message = await buildSandwichMessage(sandwich);
      if (!message) return;
      if (isDryRun()) return recordInsteadOfSending('sandwich', message);
      if (!bot) {
        viaGeneralGroup(message);
        return;
      }
      const sent = send(bot, message, parseInt(groupID));
      if (sent) {
        sent.catch((err) => {
          if (err?.outcome === 'unknown') {
            // It went out and may have been posted; posting it again through the other bot could show it twice.
            console.error('[sandwich] no answer for the sandwich message, not posting it a second time:', err?.message ?? err);
            return;
          }
          console.error('[sandwich] the sandwich bot could not post, using the general swap group:', err?.message ?? err);
          viaGeneralGroup(message);
        });
      }
    } catch (err) {
      console.error('[sandwich] could not announce sandwich:', err);
    }
  });
}
