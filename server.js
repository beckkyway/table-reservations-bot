const express = require('express');
const { config } = require('./config');

function startWebhookServer(bot) {
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.status(200).send('ok');
  });

  app.post(`/bot${config.telegramToken}`, (req, res) => {
    bot.processUpdate(req.body);
    res.sendStatus(200);
  });

  app.listen(config.port, async () => {
    console.log(`[server] Webhook server started on port ${config.port}`);

    if (config.webhookUrl) {
      try {
        await bot.setWebHook(`${config.webhookUrl}/bot${config.telegramToken}`);
        console.log('[server] Webhook установлен.');
      } catch (error) {
        console.error('[server] Ошибка установки webhook:', error.message);
      }
    } else {
      console.warn('[server] WEBHOOK_URL не задан, webhook не установлен.');
    }
  });
}

module.exports = { startWebhookServer };
