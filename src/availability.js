// Works out which appointment times are free.
import { rows, one } from './db.js';
import { now as clockNow } from './clock.js';
import { addDays, localParts, timeToMinutes, weekdayOf, zonedToUtc } from './time.js';

// Loads everything needed to work out free times between two local dates.
// artistId null = any makeup artist who offers the service.
export async function loadCtx(q, salon, { serviceId, artistId = null, fromDate, toDate, excludeId = null, noticeMinutes = null, people = 1 }) {
  const service = await one(q,
    'SELECT * FROM services WHERE id = $1 AND salon_id = $2 AND active', [serviceId, salon.id]);
  const artists = service ? await rows(q,
    `SELECT a.id, a.name FROM artists a
       JOIN artist_services x ON x.artist_id = a.id AND x.service_id = $2
      WHERE a.salon_id = $1 AND a.active AND ($3::int IS NULL OR a.id = $3::int)
      ORDER BY a.sort_order, a.id`, [salon.id, serviceId, artistId]) : [];
  const hours = await rows(q,
    `SELECT artist_id, weekday, opens::text AS opens, closes::text AS closes,
            break_start::text AS break_start, break_end::text AS break_end
       FROM working_hours WHERE salon_id = $1`,
    [salon.id]);
  const closed = await rows(q,
    `SELECT artist_id, day::text AS day FROM closed_dates
      WHERE salon_id = $1 AND day BETWEEN $2::date AND $3::date`, [salon.id, fromDate, toDate]);
  const from = zonedToUtc(fromDate, 0, salon.timezone);
  const to = zonedToUtc(addDays(toDate, 1), 0, salon.timezone);
  const busy = await rows(q,
    `SELECT artist_id, starts_at, ends_at, busy_until FROM appointments
      WHERE salon_id = $1 AND status NOT IN ('cancelled', 'rescheduled') AND starts_at < $3 AND busy_until > $2
        AND ($4::int IS NULL OR id <> $4::int)`, [salon.id, from, to, excludeId]);
  const notice = noticeMinutes ?? salon.min_notice_minutes;
  // A service priced "per person" takes its time once for each person.
  const count = service?.per_person ? Math.max(1, Math.min(20, Number(people) || 1)) : 1;
  return {
    salon, service, artists, hours, busy, people: count, gap: salon.gap_minutes ?? 0, artistId,
    duration: service ? service.duration_minutes * count : 0,
    closed: new Set(closed.map((c) => `${c.artist_id ?? 0}|${c.day.slice(0, 10)}`)),
    ownHours: new Set(hours.filter((h) => h.artist_id).map((h) => h.artist_id)),
    earliest: clockNow().getTime() + notice * 60000,
  };
}

// Why one makeup artist cannot take a start time. null = she can.
// The checks run in this order: working that day, inside working hours, fits
// before closing time, not in her break, no other appointment (the cleaning
// and preparation gap after each appointment counts as busy).
function artistReason(ctx, artist, dateStr, weekday, salonDay, m) {
  if (ctx.closed.has(`${artist.id}|${dateStr}`)) return 'artist_off';
  const owner = ctx.ownHours.has(artist.id) ? artist.id : null;
  const day = ctx.hours.find((h) => (h.artist_id ?? null) === owner && h.weekday === weekday);
  if (!day) return 'artist_off';
  // An artist's own hours never reach outside the salon's opening hours.
  const opens = Math.max(timeToMinutes(day.opens), timeToMinutes(salonDay.opens));
  const closes = Math.min(timeToMinutes(day.closes), timeToMinutes(salonDay.closes));
  if (m < opens || m >= closes) return 'outside_hours';
  if (m + ctx.duration > closes) return 'no_fit';
  if ((m - opens) % ctx.salon.slot_minutes !== 0) return 'not_offered';
  // An appointment may not run into the artist's break.
  if (day.break_start && m < timeToMinutes(day.break_end) && m + ctx.duration > timeToMinutes(day.break_start)) return 'break';
  const start = zonedToUtc(dateStr, m, ctx.salon.timezone).getTime();
  const freeAgain = start + (ctx.duration + ctx.gap) * 60000;
  if (ctx.busy.some((b) => b.artist_id === artist.id && b.starts_at.getTime() < freeAgain && b.busy_until.getTime() > start)) return 'busy';
  return null;
}
const RANK = ['artist_off', 'outside_hours', 'no_fit', 'not_offered', 'break', 'busy'];

// Checks one start time against every booking rule.
// Returns { ok: true, startsAt, artistIds } or { ok: false, reason }.
export function checkSlot(ctx, dateStr, m) {
  if (!ctx.service) return { ok: false, reason: 'no_service' };
  if (ctx.closed.has(`0|${dateStr}`)) return { ok: false, reason: 'closed' };
  const weekday = weekdayOf(dateStr);
  // No row for this weekday = the salon is closed (for example Sundays).
  const salonDay = ctx.hours.find((h) => h.artist_id === null && h.weekday === weekday);
  if (!salonDay) return { ok: false, reason: 'closed' };
  if (m < timeToMinutes(salonDay.opens) || m >= timeToMinutes(salonDay.closes)) return { ok: false, reason: 'outside_hours' };
  // A named makeup artist who does not offer this service.
  if (!ctx.artists.length) return { ok: false, reason: ctx.artistId ? 'artist_service' : 'artist_off' };
  const startsAt = zonedToUtc(dateStr, m, ctx.salon.timezone);
  const artistIds = [];
  let reason = RANK[0];
  for (const artist of ctx.artists) {
    const why = artistReason(ctx, artist, dateStr, weekday, salonDay, m);
    if (!why) artistIds.push(artist.id);
    else if (RANK.indexOf(why) > RANK.indexOf(reason)) reason = why;
  }
  // A time that has already passed (or is too soon) is never bookable.
  if (startsAt.getTime() < ctx.earliest) return { ok: false, reason: 'past' };
  return artistIds.length ? { ok: true, startsAt, artistIds } : { ok: false, reason };
}

// Free start times on one local date: [{ minutes, startsAt, artistIds }]
export function slotsForDay(ctx, dateStr) {
  if (!ctx.service || ctx.closed.has(`0|${dateStr}`)) return [];
  const salonDay = ctx.hours.find((h) => h.artist_id === null && h.weekday === weekdayOf(dateStr));
  if (!salonDay) return [];
  const out = [];
  // Every 5 minutes is looked at, so artists who start at different times all get their own start times.
  for (let m = timeToMinutes(salonDay.opens); m < timeToMinutes(salonDay.closes); m += 5) {
    const r = checkSlot(ctx, dateStr, m);
    if (r.ok) out.push({ minutes: m, startsAt: r.startsAt, artistIds: r.artistIds });
  }
  return out;
}

// The last local date clients may book (today + the salon's limit, 60 days by default).
export const lastBookableDate = (salon) =>
  addDays(localParts(clockNow(), salon.timezone).dateStr, salon.booking_days_ahead);

// The next free start times at or after a chosen moment, closest first.
export async function nextSlots(q, salon, { serviceId, artistId = null, excludeId = null, people = 1, noticeMinutes = null }, dateStr, minutes, count = 3) {
  const today = localParts(clockNow(), salon.timezone).dateStr;
  const last = lastBookableDate(salon);
  let from = dateStr, fromMinutes = minutes;
  if (from < today) { from = today; fromMinutes = 0; }
  if (from > last) return [];
  const ctx = await loadCtx(q, salon, { serviceId, artistId, fromDate: from, toDate: last, excludeId, people, noticeMinutes });
  const out = [];
  for (let d = from; d <= last && out.length < count; d = addDays(d, 1)) {
    for (const s of slotsForDay(ctx, d)) {
      if (d === from && s.minutes < fromMinutes) continue;
      out.push({ dateStr: d, minutes: s.minutes });
      if (out.length === count) break;
    }
  }
  return out;
}

// Checks one start time against every booking rule: { ok } or { ok: false, reason }.
export async function checkTime(q, salon, { serviceId, artistId = null, excludeId = null, people = 1, noticeMinutes = null }, dateStr, minutes) {
  const ctx = await loadCtx(q, salon, { serviceId, artistId, fromDate: dateStr, toDate: dateStr, excludeId, people, noticeMinutes });
  return checkSlot(ctx, dateStr, minutes);
}

export async function availableSlots(q, salon, { serviceId, artistId = null, dateStr, excludeId = null, noticeMinutes = null, people = 1 }) {
  const ctx = await loadCtx(q, salon, { serviceId, artistId, fromDate: dateStr, toDate: dateStr, excludeId, noticeMinutes, people });
  return slotsForDay(ctx, dateStr);
}

// Local dates, from today, that still have at least one free time.
export async function availableDates(q, salon, { serviceId, artistId = null, excludeId = null, people = 1 }) {
  const today = localParts(clockNow(), salon.timezone).dateStr;
  const last = lastBookableDate(salon);
  const ctx = await loadCtx(q, salon, { serviceId, artistId, fromDate: today, toDate: last, excludeId, people });
  const dates = [];
  for (let d = today; d <= last; d = addDays(d, 1)) {
    if (slotsForDay(ctx, d).length) dates.push(d);
  }
  return dates;
}

// The artist with the fewest appointments that day, so work is shared fairly.
export function pickArtist(ctx, artistIds, dateStr) {
  const from = zonedToUtc(dateStr, 0, ctx.salon.timezone).getTime();
  const to = from + 86400000;
  const load = (id) => ctx.busy.filter((b) => b.artist_id === id
    && b.starts_at.getTime() < to && b.ends_at.getTime() > from).length;
  return [...artistIds].sort((a, b) => load(a) - load(b) || a - b)[0];
}

// The biggest group one artist can take in one go for a "per person" service:
// the longest unbroken stretch of working time, divided by the time per person.
export async function maxPeople(q, salon, serviceId) {
  const ctx = await loadCtx(q, salon, { serviceId, fromDate: '2000-01-01', toDate: '2000-01-01' });
  if (!ctx.service?.per_person) return 1;
  let longest = 0;
  for (const artist of ctx.artists) {
    const owner = ctx.ownHours.has(artist.id) ? artist.id : null;
    for (const h of ctx.hours.filter((x) => (x.artist_id ?? null) === owner)) {
      const open = timeToMinutes(h.opens), close = timeToMinutes(h.closes);
      const parts = h.break_start
        ? [timeToMinutes(h.break_start) - open, close - timeToMinutes(h.break_end)] : [close - open];
      longest = Math.max(longest, ...parts);
    }
  }
  return Math.floor(longest / ctx.service.duration_minutes);
}
