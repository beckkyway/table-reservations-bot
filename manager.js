const { config } = require('./config');
const {
  updateReservationStatus,
  getReservationByRow,
  getAvailableSlotsForDate,
  parseTimeToMinutes,
  appendAnalyticsEvent
} = require('./sheets');

const RESERVATION_DURATION_MINUTES = config.reservationDurationMinutes || 120;

function buildManagerButtons(rowNumber, guestTelegramId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Подтвердить', callback_data: `mgr_confirm:${rowNumber}:${guestTelegramId}` },
          { text: '❌ Отклонить', callback_data: `mgr_reject:${rowNumber}:${guestTelegramId}` }
        ],
        [{ text: '🕐 Предложить время', callback_data: `mgr_offer:${rowNumber}:${guestTelegramId}` }]
      ]
    }
  };
}

function toRows(buttons, columns = 3) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += columns) {
    rows.push(buttons.slice(i, i + columns));
  }
  return rows;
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

function pickNearestTimes(sourceTime, candidateTimes, limit = 6) {
  const sourceMinutes = parseTimeToMinutes(sourceTime);
  if (sourceMinutes === null) {
    return candidateTimes.slice(0, limit);
  }

  return [...candidateTimes]
    .sort((a, b) => {
      const aDiff = Math.abs(parseTimeToMinutes(a) - sourceMinutes);
      const bDiff = Math.abs(parseTimeToMinutes(b) - sourceMinutes);
      if (aDiff !== bDiff) {
        return aDiff - bDiff;
      }
      return parseTimeToMinutes(a) - parseTimeToMinutes(b);
    })
    .slice(0, limit);
}

async function sendTimeAlternatives(bot, guestTelegramId, rowNumber, reservation, introText) {
  const times = await getAvailableSlotsForDate(reservation.date, {
    startTime: '12:00',
    endTime: '22:00',
    intervalMinutes: 30,
    durationMinutes: RESERVATION_DURATION_MINUTES
  });

  const withoutOld = times.filter((time) => time !== reservation.time);
  const nearest = pickNearestTimes(reservation.time, withoutOld, 6);

  if (!nearest.length) {
    await bot.sendMessage(
      guestTelegramId,
      `${introText}\n\nПока не видим подходящих свободных слотов.\nНапишите нам чуть позже, пожалуйста.`
    );
    return;
  }

  const buttons = toRows(
    nearest.map((time) => ({ text: time, callback_data: `rebook_time:${rowNumber}:${time}` })),
    3
  );

  await bot.sendMessage(
    guestTelegramId,
    `${introText}\n\nВыберите удобное время:`,
    {
      reply_markup: {
        inline_keyboard: buttons
      }
    }
  );
}

function registerManagerHandlers(bot) {
  bot.on('callback_query', async (query) => {
    const data = query.data || '';
    if (!data.startsWith('mgr_')) {
      return;
    }

    try {
      if (String(query.from.id) !== config.managerTelegramId) {
        await bot.answerCallbackQuery(query.id, { text: 'Только менеджер может это сделать.' });
        return;
      }

      const [action, rowText, guestText] = data.split(':');
      const rowNumber = Number(rowText);
      const guestTelegramId = Number(guestText);

      if (!rowNumber || !guestTelegramId) {
        await bot.answerCallbackQuery(query.id, { text: 'Некорректные данные брони.' });
        return;
      }

      const reservation = await getReservationByRow(rowNumber);
      if (!reservation) {
        await bot.answerCallbackQuery(query.id, { text: 'Бронь не найдена.' });
        return;
      }

      if (action === 'mgr_confirm') {
        await updateReservationStatus(rowNumber, 'confirmed');
        await appendAnalyticsEvent({
          event: 'confirmed',
          rowNumber,
          telegramId: guestTelegramId,
          date: reservation.date,
          time: reservation.time,
          guests: reservation.guests
        });

        await bot.sendMessage(
          guestTelegramId,
          [
            '✅ Бронь подтверждена!',
            '',
            'Мы будем ждать вас:',
            '',
            `📅 ${formatHumanDate(reservation.date)}`,
            `🕐 ${reservation.time}`,
            `👥 ${reservation.guests} гостя`,
            '',
            'До встречи в Tavi 🍷'
          ].join('\n')
        );
        await bot.answerCallbackQuery(query.id, { text: 'Бронь подтверждена.' });
      } else if (action === 'mgr_reject') {
        await updateReservationStatus(rowNumber, 'rejected');
        await appendAnalyticsEvent({
          event: 'rejected',
          rowNumber,
          telegramId: guestTelegramId,
          date: reservation.date,
          time: reservation.time,
          guests: reservation.guests
        });

        await sendTimeAlternatives(
          bot,
          guestTelegramId,
          rowNumber,
          reservation,
          'К сожалению, выбранное время недоступно.\nПожалуйста, выберите другое время.'
        );
        await bot.answerCallbackQuery(query.id, { text: 'Бронь отклонена.' });
      } else if (action === 'mgr_offer') {
        await appendAnalyticsEvent({
          event: 'manager_offered_time',
          rowNumber,
          telegramId: guestTelegramId,
          date: reservation.date,
          time: reservation.time,
          guests: reservation.guests
        });

        await sendTimeAlternatives(
          bot,
          guestTelegramId,
          rowNumber,
          reservation,
          'Менеджер подобрал для вас альтернативные варианты.'
        );
        await bot.answerCallbackQuery(query.id, { text: 'Варианты отправлены гостю.' });
      } else {
        await bot.answerCallbackQuery(query.id, { text: 'Неизвестное действие.' });
        return;
      }

      if (action !== 'mgr_offer' && query.message?.chat?.id && query.message?.message_id) {
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id
        });
      }
    } catch (error) {
      console.error('[manager] Ошибка обработки решения менеджера:', error.message);
      await bot.answerCallbackQuery(query.id, { text: 'Ошибка, попробуйте снова.' });
      try {
        await bot.sendMessage(config.managerTelegramId, `⚠️ Ошибка в manager flow: ${error.message}`);
      } catch (_error) {
        // ignored
      }
    }
  });
}

module.exports = {
  buildManagerButtons,
  registerManagerHandlers
};
