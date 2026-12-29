import { EventEmitter } from 'events';
import { botEnv, exitOnFatalError } from './shared/index.js';
import { telegramBotMain } from './utils/telegram/TelegramBot.js';
import { connectToCurveStream } from './utils/stream/GeneralTxStream.js';
import { startSandwichAnnouncer } from './utils/sandwich/SandwichBot.js';
import { startFeeDistributor } from './utils/feeDistributor/FeeDistributorMain.js';
import { startFeeSplitter } from './utils/feeSplitter/FeeSplitterMain.js';

console.clear();

// A failed startup or an unhandled error ends the process (see src/shared/FatalErrors.ts).
exitOnFatalError('GeneralSwapMonitor');

// Telegram environment: the test groups unless BOT_ENV=prod is set (see src/shared/BotEnv.ts).
const ENV = botEnv();

// Swaps below this USD value are not posted (pools on the whitelist always are). FILTER_VALUE_DEXDEX=0 in the
// environment posts everything, which is handy for testing.
export const FILTER_VALUE_DEXDEX =
  process.env.FILTER_VALUE_DEXDEX !== undefined && process.env.FILTER_VALUE_DEXDEX !== ''
    ? Number(process.env.FILTER_VALUE_DEXDEX)
    : 450000;

const eventEmitter = new EventEmitter();

async function main() {
  await telegramBotMain(ENV, eventEmitter);
  // Curve transactions and sandwiches come from the bot's own block stream.
  const curveStream = await connectToCurveStream(eventEmitter);
  startSandwichAnnouncer(ENV, curveStream, eventEmitter);
  await startFeeDistributor(eventEmitter);
  await startFeeSplitter(eventEmitter);
}

await main();
// await telegramBotMain(ENV, eventEmitter);
// await startFeeDistributor(eventEmitter);
