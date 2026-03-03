const { google } = require('googleapis');
const { config } = require('./config');

const auth = new google.auth.GoogleAuth({
  credentials: {
    client_email: config.googleClientEmail,
    private_key: config.googlePrivateKey
  },
  scopes: ['https://www.googleapis.com/auth/spreadsheets']
});

const sheets = google.sheets({ version: 'v4', auth });
const SHEET_NAME = config.sheetName;
const ANALYTICS_SHEET_NAME = 'Analytics';
const HEADERS = [
  'Дата',
  'Время',
  'Количество гостей',
  'Имя',
  'Телефон',
  'Статус',
  'Telegram ID',
  'Напоминание отправлено',
  'Ответ гостя',
  'Комментарий'
];

function sheetRange(a1Range) {
  const escapedName = String(SHEET_NAME).replace(/'/g, "''");
  return `'${escapedName}'!${a1Range}`;
}

function parseTimeToMinutes(time) {
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(time)) {
    return null;
  }

  const [hours, minutes] = time.split(':').map(Number);
  return (hours * 60) + minutes;
}

function intervalsOverlap(startA, endA, startB, endB) {
  return startA < endB && startB < endA;
}

async function withRetry(fn, { attempts = 3, baseDelayMs = 250 } = {}) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await fn();
    } catch (error) {
      lastError = error;
      if (i === attempts - 1) {
        break;
      }
      const waitMs = baseDelayMs * (2 ** i);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  throw lastError;
}

async function getAllRows() {
  const response = await withRetry(() => sheets.spreadsheets.values.get({
    spreadsheetId: config.spreadsheetId,
    range: sheetRange('A:J')
  }));

  return response.data.values || [];
}

function analyticsRange(a1Range) {
  const escaped = String(ANALYTICS_SHEET_NAME).replace(/'/g, "''");
  return `'${escaped}'!${a1Range}`;
}

async function ensureAnalyticsSheet() {
  const response = await withRetry(() => sheets.spreadsheets.get({
    spreadsheetId: config.spreadsheetId,
    fields: 'sheets.properties'
  }));
  const existing = response.data.sheets || [];
  const found = existing.find((sheet) => sheet.properties?.title === ANALYTICS_SHEET_NAME);
  if (!found) {
    await withRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId: config.spreadsheetId,
      requestBody: {
        requests: [{
          addSheet: { properties: { title: ANALYTICS_SHEET_NAME } }
        }]
      }
    }));
  }

  const header = [['Timestamp', 'Event', 'Row', 'TelegramID', 'Date', 'Time', 'Guests', 'Meta']];
  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: config.spreadsheetId,
    range: analyticsRange('A1:H1'),
    valueInputOption: 'RAW',
    requestBody: { values: header }
  }));
}

function parseDateTime(dateText, timeText, now = new Date()) {
  const dateMatch = /^(\d{2})\.(\d{2})$/.exec(dateText || '');
  if (!dateMatch) {
    return null;
  }

  const minutes = parseTimeToMinutes(timeText || '');
  if (minutes === null) {
    return null;
  }

  const day = Number(dateMatch[1]);
  const month = Number(dateMatch[2]) - 1;
  const year = now.getFullYear();
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;

  const reservationDate = new Date(year, month, day, hours, mins, 0, 0);
  if (Number.isNaN(reservationDate.getTime())) {
    return null;
  }

  // Если дата сильно "в прошлом", считаем, что это следующий год.
  const halfYearMs = 180 * 24 * 60 * 60 * 1000;
  if (reservationDate.getTime() < (now.getTime() - halfYearMs)) {
    reservationDate.setFullYear(year + 1);
  }

  return reservationDate;
}

function formatLocalDateTime(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

async function updateCell(cellA1, value) {
  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: config.spreadsheetId,
    range: sheetRange(cellA1),
    valueInputOption: 'RAW',
    requestBody: {
      values: [[value]]
    }
  }));
}

async function getSheetId() {
  const response = await withRetry(() => sheets.spreadsheets.get({
    spreadsheetId: config.spreadsheetId,
    fields: 'sheets.properties'
  }));

  const target = (response.data.sheets || []).find((sheet) => sheet.properties?.title === SHEET_NAME);
  if (!target?.properties?.sheetId && target?.properties?.sheetId !== 0) {
    throw new Error(`Лист "${SHEET_NAME}" не найден в таблице.`);
  }

  return target.properties.sheetId;
}

async function ensureSheetFormatting() {
  const sheetId = await getSheetId();

  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: config.spreadsheetId,
    range: sheetRange('A1:J1'),
    valueInputOption: 'RAW',
    requestBody: { values: [HEADERS] }
  }));

  await withRetry(() => sheets.spreadsheets.batchUpdate({
    spreadsheetId: config.spreadsheetId,
    requestBody: {
      requests: [
        {
          updateSheetProperties: {
            properties: {
              sheetId,
              gridProperties: { frozenRowCount: 1 }
            },
            fields: 'gridProperties.frozenRowCount'
          }
        },
        {
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: 0,
              endRowIndex: 1,
              startColumnIndex: 0,
              endColumnIndex: 10
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: { red: 0.12, green: 0.31, blue: 0.26 },
                textFormat: {
                  bold: true,
                  foregroundColor: { red: 1, green: 1, blue: 1 }
                },
                horizontalAlignment: 'CENTER',
                verticalAlignment: 'MIDDLE'
              }
            },
            fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)'
          }
        },
        {
          setBasicFilter: {
            filter: {
              range: {
                sheetId,
                startRowIndex: 0,
                startColumnIndex: 0,
                endColumnIndex: 10
              }
            }
          }
        },
        {
          updateDimensionProperties: {
            range: {
              sheetId,
              dimension: 'COLUMNS',
              startIndex: 0,
              endIndex: 10
            },
            properties: {
              pixelSize: 150
            },
            fields: 'pixelSize'
          }
        }
      ]
    }
  }));

  await ensureAnalyticsSheet();
}

async function getConfirmedReservationsByDate(date) {
  const rows = await getAllRows();
  const result = [];

  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    const rowDate = row[0] || '';
    const rowTime = row[1] || '';
    const rowStatus = (row[5] || '').toLowerCase();

    if (rowDate === date && rowStatus === 'confirmed' && parseTimeToMinutes(rowTime) !== null) {
      result.push({
        rowIndex: i + 1,
        time: rowTime
      });
    }
  }

  return result;
}

async function isTimeAvailable(date, time, durationMinutes = config.reservationDurationMinutes || 120) {
  const startMinutes = parseTimeToMinutes(time);
  if (startMinutes === null) {
    return false;
  }

  const endMinutes = startMinutes + durationMinutes;
  const confirmed = await getConfirmedReservationsByDate(date);

  for (const reservation of confirmed) {
    const confirmedStart = parseTimeToMinutes(reservation.time);
    if (confirmedStart === null) {
      continue;
    }

    const confirmedEnd = confirmedStart + durationMinutes;
    if (intervalsOverlap(startMinutes, endMinutes, confirmedStart, confirmedEnd)) {
      return false;
    }
  }

  return true;
}

async function getAvailableAlternativeSlots(date, requestedTime, durationMinutes = config.reservationDurationMinutes || 120) {
  const requested = parseTimeToMinutes(requestedTime);
  if (requested === null) {
    return [];
  }

  const candidates = [requested - 30, requested, requested + 30];
  const uniqueStarts = [...new Set(candidates)].filter((minutes) => minutes >= 0 && (minutes + durationMinutes) <= (24 * 60));

  const available = [];
  for (const start of uniqueStarts) {
    const hh = String(Math.floor(start / 60)).padStart(2, '0');
    const mm = String(start % 60).padStart(2, '0');
    const slotStart = `${hh}:${mm}`;

    // eslint-disable-next-line no-await-in-loop
    const free = await isTimeAvailable(date, slotStart, durationMinutes);
    if (!free) {
      continue;
    }

    const end = start + durationMinutes;
    const endHh = String(Math.floor(end / 60)).padStart(2, '0');
    const endMm = String(end % 60).padStart(2, '0');

    available.push({
      start: slotStart,
      label: `${slotStart} - ${endHh}:${endMm}`
    });
  }

  return available;
}

async function getAvailableSlotsForDate(date, {
  startTime = '12:00',
  endTime = '22:00',
  intervalMinutes = 30,
  durationMinutes = config.reservationDurationMinutes || 120
} = {}) {
  const start = parseTimeToMinutes(startTime);
  const end = parseTimeToMinutes(endTime);
  if (start === null || end === null || start >= end) {
    return [];
  }

  const confirmed = await getConfirmedReservationsByDate(date);
  const confirmedIntervals = confirmed
    .map((reservation) => parseTimeToMinutes(reservation.time))
    .filter((value) => value !== null)
    .map((confirmedStart) => ({
      start: confirmedStart,
      end: confirmedStart + durationMinutes
    }));

  const slots = [];
  for (let current = start; current + durationMinutes <= end; current += intervalMinutes) {
    const currentEnd = current + durationMinutes;
    const overlaps = confirmedIntervals.some((interval) => intervalsOverlap(current, currentEnd, interval.start, interval.end));
    if (!overlaps) {
      const hh = String(Math.floor(current / 60)).padStart(2, '0');
      const mm = String(current % 60).padStart(2, '0');
      slots.push(`${hh}:${mm}`);
    }
  }

  return slots;
}

async function addPendingReservation({ date, time, guests, name, phone, telegramId }) {
  const response = await withRetry(() => sheets.spreadsheets.values.append({
    spreadsheetId: config.spreadsheetId,
    range: sheetRange('A:J'),
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    includeValuesInResponse: false,
    requestBody: {
      values: [[date, time, String(guests), name, phone, 'pending', String(telegramId), '', '', `created ${formatLocalDateTime(new Date())}`]]
    }
  }));

  const updatedRange = response.data.updates?.updatedRange || '';
  const match = updatedRange.match(/!(?:[A-Z]+)(\d+):/);
  const rowNumber = match ? Number(match[1]) : null;

  return rowNumber;
}

async function findDuplicatePending({ telegramId, date, time }) {
  const rows = await getAllRows();
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    const rowDate = row[0] || '';
    const rowTime = row[1] || '';
    const rowStatus = (row[5] || '').toLowerCase();
    const rowTelegram = String(row[6] || '');
    if (rowStatus === 'pending' && rowTelegram === String(telegramId) && rowDate === date && rowTime === time) {
      return {
        rowNumber: i + 1,
        date: rowDate,
        time: rowTime,
        guests: row[2] || '',
        name: row[3] || '',
        phone: row[4] || ''
      };
    }
  }
  return null;
}

async function updateReservationStatus(rowNumber, status) {
  await updateCell(`F${rowNumber}`, status);
}

async function markReminderSent(rowNumber, value = formatLocalDateTime(new Date())) {
  await updateCell(`H${rowNumber}`, value);
}

async function setGuestResponse(rowNumber, value) {
  await updateCell(`I${rowNumber}`, value);
}

async function getReservationByRow(rowNumber) {
  const rows = await getAllRows();
  const row = rows[rowNumber - 1];
  if (!row) {
    return null;
  }

  return {
    rowNumber,
    date: row[0] || '',
    time: row[1] || '',
    guests: row[2] || '',
    name: row[3] || '',
    phone: row[4] || '',
    status: (row[5] || '').toLowerCase(),
    telegramId: row[6] || '',
    reminderSentAt: row[7] || '',
    guestResponse: row[8] || ''
  };
}

async function getDueReminders({
  leadMinutes = 120,
  now = new Date()
} = {}) {
  const rows = await getAllRows();
  const due = [];

  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    const status = (row[5] || '').toLowerCase();
    const telegramId = row[6] || '';
    const reminderSentAt = row[7] || '';

    if (status !== 'confirmed') {
      continue;
    }
    if (!telegramId) {
      continue;
    }
    if (reminderSentAt) {
      continue;
    }

    const reservationDateTime = parseDateTime(row[0], row[1], now);
    if (!reservationDateTime) {
      continue;
    }

    const reminderTime = new Date(reservationDateTime.getTime() - (leadMinutes * 60 * 1000));
    const afterReminder = now.getTime() >= reminderTime.getTime();
    const beforeReservationEnd = now.getTime() <= (reservationDateTime.getTime() + (15 * 60 * 1000));
    if (!afterReminder || !beforeReservationEnd) {
      continue;
    }

    due.push({
      rowNumber: i + 1,
      date: row[0] || '',
      time: row[1] || '',
      guests: row[2] || '',
      name: row[3] || '',
      phone: row[4] || '',
      telegramId: String(telegramId)
    });
  }

  return due;
}

async function appendAnalyticsEvent({
  event,
  rowNumber = '',
  telegramId = '',
  date = '',
  time = '',
  guests = '',
  meta = ''
}) {
  await ensureAnalyticsSheet();
  await withRetry(() => sheets.spreadsheets.values.append({
    spreadsheetId: config.spreadsheetId,
    range: analyticsRange('A:H'),
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: {
      values: [[formatLocalDateTime(new Date()), event, String(rowNumber), String(telegramId), date, time, String(guests), meta]]
    }
  }));
}

module.exports = {
  parseTimeToMinutes,
  ensureSheetFormatting,
  getConfirmedReservationsByDate,
  isTimeAvailable,
  getAvailableAlternativeSlots,
  getAvailableSlotsForDate,
  addPendingReservation,
  findDuplicatePending,
  updateReservationStatus,
  markReminderSent,
  setGuestResponse,
  getReservationByRow,
  getDueReminders,
  formatLocalDateTime,
  appendAnalyticsEvent
};
