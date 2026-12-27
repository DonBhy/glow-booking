// Date and time helpers. Dates are 'YYYY-MM-DD' strings in the salon's own
// timezone; times of day are minutes since midnight in that timezone.
const cache = new Map();
function formatter(tz) {
  if (!cache.has(tz)) {
    cache.set(tz, new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    }));
  }
  return cache.get(tz);
}

export function localParts(date, tz) {
  const p = {};
  for (const x of formatter(tz).formatToParts(date)) p[x.type] = x.value;
  const dateStr = `${p.year}-${p.month}-${p.day}`;
  return { dateStr, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: weekdayOf(dateStr) };
}

export function zonedToUtc(dateStr, minutes, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  const lp = localParts(new Date(guess), tz);
  const [ly, lm, ld] = lp.dateStr.split('-').map(Number);
  const offset = Date.UTC(ly, lm - 1, ld, 0, lp.minutes) - guess;
  return new Date(guess - offset);
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export const isDateStr = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && addDays(s, 0) === s;

const asUtc = (dateStr) => new Date(`${dateStr}T00:00:00Z`);
const fmt = (opts) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...opts });
const shortDay = fmt({ weekday: 'short', day: 'numeric', month: 'short' });
const longDay = fmt({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

export const fmtDay = (dateStr) => shortDay.format(asUtc(dateStr));      // Sat, 28 Nov
export const fmtDayLong = (dateStr) => longDay.format(asUtc(dateStr));   // Saturday, 28 November 2026

export function fmtMinutes(minutes) {                                    // 2:30 PM
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

export const timeToMinutes = (t) => {            // '08:30:00' -> 510
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + m;
};
export const minutesToTime = (min) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// Turns 0712 345 678, 712345678 or +254 712 345 678 into 254712345678.
export function normalizePhone(input, countryCode = '254') {
  let d = String(input || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = countryCode + d.slice(1);
  else if (d.length === 9) d = countryCode + d;
  return d.length >= 10 && d.length <= 15 ? d : null;
}

export const prettyPhone = (waId) => (waId ? `+${waId}` : '');

// Reads a date a client typed, such as "15 March", "March 15 2027", "15/03/2027"
// or "15-3". Day comes first, as in Kenya. Without a year, the next such date
// is meant. Returns 'YYYY-MM-DD', or null when the words are not a date.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export function parseTypedDate(input, todayStr) {
  const t = String(input || '').toLowerCase();
  let day, month, year;
  let m = /\b(\d{1,2})\s*[\/.-]\s*(\d{1,2})(?:\s*[\/.-]\s*(\d{4}|\d{2}))?\b/.exec(t);
  if (m) { day = +m[1]; month = +m[2]; year = m[3] ? +m[3] : null; }
  else {
    const name = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
    m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${name}\\.?,?(?:\\s+(\\d{4}))?`).exec(t);
    if (m) { day = +m[1]; month = MONTHS.indexOf(m[2]) + 1; year = m[3] ? +m[3] : null; }
    else {
      m = new RegExp(`\\b${name}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?(?:\\s+(\\d{4}))?`).exec(t);
      if (!m) return null;
      month = MONTHS.indexOf(m[1]) + 1; day = +m[2]; year = m[3] ? +m[3] : null;
    }
  }
  if (year !== null && year < 100) year += 2000;
  const make = (y) => {
    const d = new Date(Date.UTC(y, month - 1, day));
    return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d.toISOString().slice(0, 10) : null;
  };
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (year !== null) return make(year);
  const thisYear = +todayStr.slice(0, 4);
  const first = make(thisYear);
  return first && first >= todayStr ? first : make(thisYear + 1);
}
