const { config, createBot } = require('./config');
const {
  getAvailableSlotsForDate,
  addPendingReservation,
  findDuplicatePending,
  getReservationByRow,
  isTimeAvailable,
  ensureSheetFormatting,
  getDueReminders,
  markReminderSent,
  setGuestResponse,
  updateReservationStatus,
  formatLocalDateTime,
  appendAnalyticsEvent
} = require('./sheets');
const { buildManagerButtons, registerManagerHandlers } = require('./manager');
const { startWebhookServer } = require('./server');

const bot = createBot();
const sessions = new Map();
const slotCache = new Map();
let reminderRunning = false;

const RESERVATION_DURATION_MINUTES = config.reservationDurationMinutes;
const SESSION_TTL_MS = config.sessionTtlMinutes * 60 * 1000;

function log(event, payload = {}) {
  console.log(`[bot] ${event}`, payload);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getTodayDateString() {
  const now = new Date();
  return `${String(now.getDate()).padStart(2, '0')}.${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function getTomorrowDateString() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return `${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function formatHumanDate(dateText) {
  const months = [
    'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
    'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'
  ];
  const match = /^(\d{2})\.(\d{2})$/.exec(dateText || '');
  if (!match) {
    return dateText;
  }

  const day = String(Number(match[1]));
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) {
    return dateText;
  }

  return `${day} ${months[monthIndex]}`;
}

function isValidDateInput(value) {
  const match = /^(\d{2})\.(\d{2})$/.exec(value || '');
  if (!match) {
    return false;
  }

  const day = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    return false;
  }

  const year = new Date().getFullYear();
  const candidate = new Date(year, month - 1, day);
  return candidate.getDate() === day && candidate.getMonth() === (month - 1);
}

function toRows(buttons, columns = 3) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += columns) {
    rows.push(buttons.slice(i, i + columns));
  }
  return rows;
}

function resetSession(userId) {
  sessions.set(userId, {
    step: 'idle',
    date: null,
    guests: null,
    time: null,
    name: null,
    availableTimes: [],
    updatedAt: Date.now()
  });
}

function ensureSession(userId) {
  if (!sessions.has(userId)) {
    resetSession(userId);
  }

  const session = sessions.get(userId);
  if ((Date.now() - session.updatedAt) > SESSION_TTL_MS && session.step !== 'idle') {
    resetSession(userId);
    return sessions.get(userId);
  }

  return session;
}

function setSession(userId, patch) {
  const current = ensureSession(userId);
  sessions.set(userId, {
    ...current,
    ...patch,
    updatedAt: Date.now()
  });
}

function cacheKey(date) {
  return `${date}|${RESERVATION_DURATION_MINUTES}`;
}

async function getAvailableTimesCached(date) {
  const key = cacheKey(date);
  const cached = slotCache.get(key);
  if (cached && (Date.now() - cached.createdAt) < config.slotCacheTtlMs) {
    return cached.times;
  }

  const times = await getAvailableSlotsForDate(date, {
    startTime: '12:00',
    endTime: '22:00',
    intervalMinutes: 30,
    durationMinutes: RESERVATION_DURATION_MINUTES
  });

  slotCache.set(key, {
    createdAt: Date.now(),
    times
  });

  return times;
}

async function clearInlineKeyboard(query) {
  if (!query.message?.chat?.id || !query.message?.message_id) {
    return;
  }

  try {
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id
    });
  } catch (error) {
    if (!String(error.message).includes('message is not modified')) {
      console.warn('[bot] Не удалось скрыть кнопки:', error.message);
    }
  }
}

async function notifyManagerError(error, context = '') {
  try {
    await bot.sendMessage(config.managerTelegramId, `⚠️ Ошибка бота${context ? ` (${context})` : ''}: ${error.message}`);
  } catch (_error) {
    // ignored
  }
}

async function sendStartMessage(chatId) {
  await bot.sendMessage(
    chatId,
    '🍷 Ресторан Tavi\n\nДобро пожаловать.\nМы с радостью подготовим для вас столик.',
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🍽 Забронировать столик', callback_data: 'main_book' }],
          [{ text: '📋 Меню', callback_data: 'main_menu' }],
          [{ text: '✍️ Обратная связь', callback_data: 'main_feedback' }]
        ]
      }
    }
  );
}

async function askDate(chatId) {
  await bot.sendMessage(chatId, '📅 Выберите дату визита', {
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Сегодня', callback_data: 'date_today' },
          { text: 'Завтра', callback_data: 'date_tomorrow' }
        ],
        [{ text: 'Выбрать дату', callback_data: 'date_custom' }]
      ]
    }
  });
}

async function askGuests(chatId, dateText) {
  await bot.sendMessage(chatId, `📅 ${formatHumanDate(dateText)}\n\nСколько гостей будет за столиком?`);
}

async function askTime(chatId, times) {
  const rows = toRows(times.map((time) => ({ text: time, callback_data: `time_pick:${time}` })), 3);
  await bot.sendMessage(chatId, '🕐 Выберите удобное время:', {
    reply_markup: {
      inline_keyboard: [
        ...rows,
        [{ text: 'Выбрать другую дату', callback_data: 'date_again' }]
      ]
    }
  });
}

async function showReviewCard(chatId, session) {
  await bot.sendMessage(
    chatId,
    [
      '✨ Ваша бронь почти готова',
      '',
      `📅 Дата: ${formatHumanDate(session.date)}`,
      `🕐 Время: ${session.time}`,
      `👥 Гостей: ${session.guests}`
    ].join('\n'),
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Всё верно', callback_data: 'review_confirm' }],
          [
            { text: 'Изменить дату', callback_data: 'review_edit_date' },
            { text: 'Изменить гостей', callback_data: 'review_edit_guests' }
          ],
          [{ text: 'Изменить время', callback_data: 'review_edit_time' }]
        ]
      }
    }
  );
}

async function askNameAndPhone(chatId) {
  await bot.sendMessage(
    chatId,
    ['Введите ваше имя', 'и нажмите кнопку ниже, чтобы отправить номер телефона'].join('\n'),
    {
      reply_markup: {
        keyboard: [[{ text: '📱 Отправить номер', request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: false
      }
    }
  );
}

function managerReservationText(data, title = 'Новая бронь') {
  return [
    `${title} 🍷`,
    '',
    `Дата: ${data.date}`,
    `Время: ${data.time}`,
    `Гостей: ${data.guests}`,
    `Имя: ${data.name}`,
    `Телефон: ${data.phone}`
  ].join('\n');
}

async function submitPendingReservation(chatId, userId, payload) {
  await bot.sendMessage(chatId, '⏳ Проверяем доступность столика…', {
    reply_markup: { remove_keyboard: true }
  });

  const stillFree = await isTimeAvailable(payload.date, payload.time, RESERVATION_DURATION_MINUTES);
  if (!stillFree) {
    const available = await getAvailableTimesCached(payload.date);
    const alternatives = available.filter((time) => time !== payload.time).slice(0, 6);
    const rows = toRows(alternatives.map((time) => ({ text: time, callback_data: `quick_alt:${time}` })), 3);

    await bot.sendMessage(
      chatId,
      'К сожалению, это время уже занято.\nВыберите другой вариант:',
      {
        reply_markup: {
          inline_keyboard: rows
        }
      }
    );

    setSession(userId, { step: 'awaiting_time' });
    return;
  }

  const duplicate = await findDuplicatePending({
    telegramId: userId,
    date: payload.date,
    time: payload.time
  });

  if (duplicate) {
    await bot.sendMessage(chatId, 'Мы уже отправили эту бронь менеджеру.\nСкоро вернёмся с ответом.');
    return;
  }

  const rowNumber = await addPendingReservation({
    date: payload.date,
    time: payload.time,
    guests: payload.guests,
    name: payload.name,
    phone: payload.phone,
    telegramId: userId
  });

  if (!rowNumber) {
    throw new Error('Не удалось сохранить бронь в таблицу.');
  }

  await appendAnalyticsEvent({
    event: 'pending_created',
    rowNumber,
    telegramId: userId,
    date: payload.date,
    time: payload.time,
    guests: payload.guests
  });

  await bot.sendMessage(config.managerTelegramId, managerReservationText(payload), buildManagerButtons(rowNumber, userId));
  await delay(1300);
  await bot.sendMessage(chatId, '📩 Запрос отправлен менеджеру\nПодтверждение придёт в ближайшее время.');
}

async function handleReminderResponse(query, userId, chatId, data) {
  const [action, rowText] = data.split(':');
  const rowNumber = Number(rowText);
  if (!rowNumber) {
    await bot.answerCallbackQuery(query.id, { text: 'Некорректный ответ.' });
    return;
  }

  const reservation = await getReservationByRow(rowNumber);
  if (!reservation) {
    await bot.answerCallbackQuery(query.id, { text: 'Бронь не найдена.' });
    return;
  }

  if (String(reservation.telegramId) !== String(userId)) {
    await bot.answerCallbackQuery(query.id, { text: 'Это напоминание не для вас.' });
    return;
  }

  if (action === 'rem_yes') {
    await setGuestResponse(rowNumber, `yes ${formatLocalDateTime(new Date())}`);
    await appendAnalyticsEvent({
      event: 'reminder_yes',
      rowNumber,
      telegramId: userId,
      date: reservation.date,
      time: reservation.time,
      guests: reservation.guests
    });
    await bot.answerCallbackQuery(query.id, { text: 'Спасибо за подтверждение!' });
    await bot.sendMessage(chatId, 'Отлично, будем ждать вас 🍷');
    await bot.sendMessage(config.managerTelegramId, `Гость подтвердил визит (#${rowNumber})\nДата: ${reservation.date}\nВремя: ${reservation.time}`);
  } else if (action === 'rem_no') {
    await setGuestResponse(rowNumber, `no ${formatLocalDateTime(new Date())}`);
    await updateReservationStatus(rowNumber, 'rejected');
    await appendAnalyticsEvent({
      event: 'reminder_no',
      rowNumber,
      telegramId: userId,
      date: reservation.date,
      time: reservation.time,
      guests: reservation.guests
    });
    await bot.answerCallbackQuery(query.id, { text: 'Поняли, спасибо.' });
    await bot.sendMessage(chatId, 'Поняли. Будем рады видеть вас в другой день.');
    await bot.sendMessage(config.managerTelegramId, `Гость отказался от визита (#${rowNumber})\nДата: ${reservation.date}\nВремя: ${reservation.time}`);
  }

  await clearInlineKeyboard(query);
}

async function handleRebookTimeSelection(query, userId, chatId, callbackData) {
  const parts = callbackData.split(':');
  const sourceRow = Number(parts[1]);
  const selectedTime = parts.slice(2).join(':');

  if (!sourceRow || !selectedTime) {
    await bot.answerCallbackQuery(query.id, { text: 'Некорректный выбор времени.' });
    return;
  }

  const source = await getReservationByRow(sourceRow);
  if (!source) {
    await bot.answerCallbackQuery(query.id, { text: 'Бронь не найдена.' });
    return;
  }

  if (String(source.telegramId) !== String(userId)) {
    await bot.answerCallbackQuery(query.id, { text: 'Этот вариант не для вас.' });
    return;
  }

  const free = await isTimeAvailable(source.date, selectedTime, RESERVATION_DURATION_MINUTES);
  if (!free) {
    await bot.answerCallbackQuery(query.id, { text: 'Это время уже заняли, выберите другое.' });
    return;
  }

  await clearInlineKeyboard(query);
  await bot.answerCallbackQuery(query.id, { text: `Выбрано: ${selectedTime}` });

  await submitPendingReservation(chatId, userId, {
    date: source.date,
    time: selectedTime,
    guests: Number(source.guests) || source.guests,
    name: source.name,
    phone: source.phone
  });
}

async function runReminderCycle() {
  if (!config.reminderEnabled || reminderRunning) {
    return;
  }

  reminderRunning = true;
  try {
    const due = await getDueReminders({
      leadMinutes: config.reminderLeadMinutes,
      now: new Date()
    });

    for (const reservation of due) {
      try {
        await bot.sendMessage(
          Number(reservation.telegramId),
          [
            '⏰ Напоминаем о вашем визите',
            '',
            `📅 ${formatHumanDate(reservation.date)}`,
            `🕐 ${reservation.time}`,
            '',
            'Подтвердите, пожалуйста, что будете.'
          ].join('\n'),
          {
            reply_markup: {
              inline_keyboard: [[
                { text: '✅ Будем', callback_data: `rem_yes:${reservation.rowNumber}` },
                { text: '❌ Не сможем', callback_data: `rem_no:${reservation.rowNumber}` }
              ]]
            }
          }
        );

        await markReminderSent(reservation.rowNumber, formatLocalDateTime(new Date()));
        await appendAnalyticsEvent({
          event: 'reminder_sent',
          rowNumber: reservation.rowNumber,
          telegramId: reservation.telegramId,
          date: reservation.date,
          time: reservation.time,
          guests: reservation.guests
        });
      } catch (error) {
        log('reminder_send_error', { row: reservation.rowNumber, error: error.message });
      }
    }
  } catch (error) {
    await notifyManagerError(error, 'reminders');
  } finally {
    reminderRunning = false;
  }
}

bot.onText(/^\/start$/, async (msg) => {
  const userId = msg.from.id;
  resetSession(userId);
  log('/start', { userId });

  try {
    await sendStartMessage(msg.chat.id);
  } catch (error) {
    await notifyManagerError(error, '/start');
  }
});

bot.on('callback_query', async (query) => {
  const userId = query.from.id;
  const chatId = query.message?.chat?.id;
  const data = query.data || '';

  if (!chatId || data.startsWith('mgr_')) {
    return;
  }

  try {
    if (data.startsWith('rem_yes:') || data.startsWith('rem_no:')) {
      await handleReminderResponse(query, userId, chatId, data);
      return;
    }

    if (data.startsWith('rebook_time:')) {
      await handleRebookTimeSelection(query, userId, chatId, data);
      return;
    }

    const session = ensureSession(userId);

    if (data.startsWith('quick_alt:')) {
      const selected = data.slice('quick_alt:'.length);
      setSession(userId, { step: 'awaiting_review', time: selected });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await showReviewCard(chatId, ensureSession(userId));
      return;
    }

    if (data === 'main_book') {
      resetSession(userId);
      setSession(userId, { step: 'awaiting_date' });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await askDate(chatId);
      return;
    }

    if (data === 'main_menu' || data === 'main_feedback') {
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await bot.sendMessage(chatId, 'Раздел в разработке. Скоро добавим.');
      return;
    }

    if (data === 'review_confirm') {
      if (session.step !== 'awaiting_review') {
        await bot.answerCallbackQuery(query.id, { text: 'Начните заново через /start' });
        return;
      }
      setSession(userId, { step: 'awaiting_name_or_contact' });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await askNameAndPhone(chatId);
      return;
    }

    if (data === 'review_edit_date') {
      setSession(userId, { step: 'awaiting_date', time: null, guests: null });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await askDate(chatId);
      return;
    }

    if (data === 'review_edit_guests') {
      if (!session.date) {
        setSession(userId, { step: 'awaiting_date' });
        await clearInlineKeyboard(query);
        await bot.answerCallbackQuery(query.id);
        await askDate(chatId);
        return;
      }
      setSession(userId, { step: 'awaiting_guests', time: null });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await askGuests(chatId, session.date);
      return;
    }

    if (data === 'review_edit_time') {
      if (!session.date) {
        setSession(userId, { step: 'awaiting_date' });
        await clearInlineKeyboard(query);
        await bot.answerCallbackQuery(query.id);
        await askDate(chatId);
        return;
      }
      const times = await getAvailableTimesCached(session.date);
      setSession(userId, { step: 'awaiting_time', availableTimes: times });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await askTime(chatId, times);
      return;
    }

    if (data === 'date_again') {
      setSession(userId, { step: 'awaiting_date', guests: null, time: null, availableTimes: [] });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await askDate(chatId);
      return;
    }

    if (data === 'date_today' || data === 'date_tomorrow' || data === 'date_custom') {
      if (session.step !== 'awaiting_date') {
        await bot.answerCallbackQuery(query.id, { text: 'Нажмите /start и начните заново.' });
        return;
      }

      if (data === 'date_custom') {
        setSession(userId, { step: 'awaiting_custom_date' });
        await clearInlineKeyboard(query);
        await bot.answerCallbackQuery(query.id);
        await bot.sendMessage(chatId, 'Введите дату в формате DD.MM\nНапример: 22.03');
        return;
      }

      const selectedDate = data === 'date_today' ? getTodayDateString() : getTomorrowDateString();
      setSession(userId, { step: 'awaiting_guests', date: selectedDate });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await askGuests(chatId, selectedDate);
      return;
    }

    if (data.startsWith('time_pick:')) {
      const selectedTime = data.slice('time_pick:'.length);
      if (session.step !== 'awaiting_time') {
        await bot.answerCallbackQuery(query.id, { text: 'Нажмите /start и начните заново.' });
        return;
      }

      setSession(userId, { step: 'awaiting_review', time: selectedTime });
      await clearInlineKeyboard(query);
      await bot.answerCallbackQuery(query.id);
      await showReviewCard(chatId, ensureSession(userId));
      return;
    }

    await bot.answerCallbackQuery(query.id);
  } catch (error) {
    log('callback_error', { error: error.message, data, userId });
    await bot.answerCallbackQuery(query.id, { text: 'Произошла ошибка.' });
    await notifyManagerError(error, 'callback');
  }
});

bot.on('message', async (msg) => {
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const session = ensureSession(userId);

  if (msg.text?.startsWith('/')) {
    return;
  }

  try {
    if (session.step === 'awaiting_custom_date' && msg.text) {
      const dateText = msg.text.trim();
      if (!isValidDateInput(dateText)) {
        await bot.sendMessage(chatId, 'Дата выглядит неверно. Используйте формат DD.MM');
        return;
      }

      setSession(userId, { step: 'awaiting_guests', date: dateText });
      await askGuests(chatId, dateText);
      return;
    }

    if (session.step === 'awaiting_guests' && msg.text) {
      const guests = Number(msg.text.trim());
      if (!Number.isInteger(guests) || guests <= 0) {
        await bot.sendMessage(chatId, 'Пожалуйста, отправьте количество гостей числом.');
        return;
      }

      if (!session.date) {
        resetSession(userId);
        await bot.sendMessage(chatId, 'Сессия завершилась. Нажмите /start');
        return;
      }

      const times = await getAvailableTimesCached(session.date);
      if (!times.length) {
        await bot.sendMessage(chatId, 'На эту дату свободных столиков не осталось.\nПопробуйте другую дату.');
        setSession(userId, { step: 'awaiting_date', guests: null, time: null, availableTimes: [] });
        await askDate(chatId);
        return;
      }

      setSession(userId, { step: 'awaiting_time', guests, availableTimes: times });
      await askTime(chatId, times);
      return;
    }

    if (session.step === 'awaiting_name_or_contact') {
      if (msg.contact) {
        if (!session.name) {
          await bot.sendMessage(chatId, 'Сначала введите ваше имя.');
          return;
        }

        if (!session.date || !session.time || !session.guests) {
          resetSession(userId);
          await bot.sendMessage(chatId, 'Сессия завершилась. Нажмите /start');
          return;
        }

        const phone = msg.contact.phone_number.startsWith('+')
          ? msg.contact.phone_number
          : `+${msg.contact.phone_number}`;

        await submitPendingReservation(chatId, userId, {
          date: session.date,
          time: session.time,
          guests: session.guests,
          name: session.name,
          phone
        });

        resetSession(userId);
        return;
      }

      if (msg.text) {
        const name = msg.text.trim();
        if (!name) {
          await bot.sendMessage(chatId, 'Введите имя, пожалуйста.');
          return;
        }

        if (!session.name) {
          setSession(userId, { name });
          await bot.sendMessage(chatId, 'Спасибо. Теперь нажмите «📱 Отправить номер».');
          return;
        }

        await bot.sendMessage(chatId, 'Чтобы завершить бронь, нажмите «📱 Отправить номер».');
        return;
      }
    }

    if (session.step !== 'idle') {
      await bot.sendMessage(chatId, 'Сессия устарела или шаг неактивен. Нажмите /start');
    }
  } catch (error) {
    log('message_error', { error: error.message, userId });
    await bot.sendMessage(chatId, 'Что-то пошло не так. Попробуйте ещё раз чуть позже.');
    await notifyManagerError(error, 'message');
  }
});

registerManagerHandlers(bot);

if (config.useWebhook) {
  startWebhookServer(bot);
} else {
  console.log('[bot] Бот запущен в polling-режиме');
}

(async () => {
  try {
    await ensureSheetFormatting();
    log('sheet_formatting_ready');
  } catch (error) {
    await notifyManagerError(error, 'sheet_init');
  }

  if (config.reminderEnabled) {
    await runReminderCycle();
    setInterval(runReminderCycle, config.reminderCheckIntervalMs);
    log('reminders_enabled', {
      intervalMs: config.reminderCheckIntervalMs,
      leadMinutes: config.reminderLeadMinutes
    });
  }
})();

process.on('unhandledRejection', async (error) => {
  console.error('[process] Unhandled rejection:', error);
  await notifyManagerError(error, 'unhandledRejection');
});

process.on('uncaughtException', async (error) => {
  console.error('[process] Uncaught exception:', error);
  await notifyManagerError(error, 'uncaughtException');
});
