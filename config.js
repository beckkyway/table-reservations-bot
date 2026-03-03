const dotenv = require('dotenv');
const TelegramBot = require('node-telegram-bot-api');

dotenv.config();

const requiredVars = [
  'TELEGRAM_TOKEN',
  'GOOGLE_CLIENT_EMAIL',
  'GOOGLE_PRIVATE_KEY',
  'SPREADSHEET_ID',
  'MANAGER_TELEGRAM_ID'
];

for (const key of requiredVars) {
  if (!process.env[key]) {
    throw new Error(`Missing required env variable: ${key}`);
  }
}

const config = {
  telegramToken: process.env.TELEGRAM_TOKEN,
  googleClientEmail: process.env.GOOGLE_CLIENT_EMAIL,
  googlePrivateKey: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
  spreadsheetId: process.env.SPREADSHEET_ID,
  sheetName: process.env.SHEET_NAME || 'Reservations',
  managerTelegramId: String(process.env.MANAGER_TELEGRAM_ID),
  reservationDurationMinutes: Number(process.env.RESERVATION_DURATION_MINUTES || 120),
  sessionTtlMinutes: Number(process.env.SESSION_TTL_MINUTES || 15),
  slotCacheTtlMs: Number(process.env.SLOT_CACHE_TTL_MS || 120000),
  reminderEnabled: String(process.env.REMINDER_ENABLED || 'true').toLowerCase() === 'true',
  reminderLeadMinutes: Number(process.env.REMINDER_LEAD_MINUTES || 120),
  reminderCheckIntervalMs: Number(process.env.REMINDER_CHECK_INTERVAL_MS || 60000),
  useWebhook: String(process.env.USE_WEBHOOK || 'false').toLowerCase() === 'true',
  webhookUrl: process.env.WEBHOOK_URL,
  port: Number(process.env.PORT || 3000)
};

function createBot() {
  return new TelegramBot(config.telegramToken, { polling: !config.useWebhook });
}

module.exports = { config, createBot };
