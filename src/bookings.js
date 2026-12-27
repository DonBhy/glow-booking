// Creating, moving and cancelling appointments. Every change runs inside a
// database transaction, and the database constraint "no_double_booking" has
// the final say, so two people can never hold the same artist at the same time.
import { db, one } from './db.js';
import { now as clockNow } from './clock.js';
import { checkSlot, lastBookableDate, loadCtx, pickArtist } from './availability.js';
import { localParts, timeToMinutes, zonedToUtc } from './time.js';

// code 'slot_taken' = the time cannot be booked; reason says which rule stopped it:
// closed, outside_hours, artist_off, no_fit, break, busy, past, not_offered.
// code 'too_far' = further ahead than the salon accepts bookings.
export class BookingError extends Error {
  constructor(code, message, reason = null) { super(message || code); this.code = code; this.reason = reason; }
}

// Plain words for each rule (used by the dashboard).
export const REASON_TEXT = {
  closed: 'The salon is closed on that day.',
  outside_hours: 'That time is outside working hours.',
  artist_off: 'The makeup artist is not working on that day.',
  no_fit: 'The service would finish after closing time.',
  break: 'That time runs into the makeup artist\'s break.',
  busy: 'The makeup artist already has an appointment then (15 minutes are kept free after every appointment).',
  past: 'That time has already passed.',
  not_offered: 'That is not one of the salon\'s start times.',
  no_service: 'That service is not offered.',
  artist_service: 'That makeup artist does not offer this service.',
};

// An appointment that is still going to happen. A rescheduled booking is a
// closed record: the new appointment has its own row and its own reference.
export const isOpen = (appt) => appt.status === 'confirmed';

const OVERLAP = '23P01';   // exclusion constraint violated
const DUPLICATE = '23505'; // unique constraint violated (booking number clash)
// Booking references count up one by one: GB-1001, GB-1002, GB-1003 ...
// The number is taken inside the booking's own transaction, so a booking that
// fails does not use one up and no two bookings can ever share a number.
const newRef = async (q) =>
  `GB-${(await one(q, "UPDATE counters SET value = value + 1 WHERE name = 'booking_ref' RETURNING value")).value}`;

const APPT_SQL = `
  SELECT a.*, s.name AS service_name, s.duration_minutes, s.per_person, ar.name AS artist_name,
         c.name AS client_name, c.wa_id AS client_wa_id, c.last_inbound_at AS client_last_inbound_at
    FROM appointments a
    JOIN services s ON s.id = a.service_id
    JOIN artists ar ON ar.id = a.artist_id
    JOIN clients c ON c.id = a.client_id`;

export const getAppointment = (q, salonId, id) =>
  one(q, `${APPT_SQL} WHERE a.salon_id = $1 AND a.id = $2`, [salonId, id]);

export const listAppointments = async (q, salonId, from, to, { includeCancelled = true } = {}) =>
  (await q.query(`${APPT_SQL} WHERE a.salon_id = $1 AND a.starts_at >= $2 AND a.starts_at < $3
     ${includeCancelled ? '' : "AND a.status NOT IN ('cancelled', 'rescheduled')"} ORDER BY a.starts_at, a.id`, [salonId, from, to])).rows;

// Every appointment still to come, soonest first.
export const upcomingAppointments = async (q, salonId, now) =>
  (await q.query(`${APPT_SQL} WHERE a.salon_id = $1 AND a.ends_at > $2 AND a.status = 'confirmed'
     ORDER BY a.starts_at, a.id LIMIT 300`, [salonId, now])).rows;

// A client's appointments, found by part of her name or WhatsApp number.
// Coming appointments first (soonest at the top), then past ones (latest first).
export async function searchAppointments(q, salonId, term, now) {
  const text = String(term || '').trim().slice(0, 60);
  let digits = text.replace(/\D/g, '');
  if (digits.startsWith('254')) digits = digits.slice(3);
  digits = digits.replace(/^0+/, '');
  const safe = (v) => v.replace(/[\\%_]/g, (m) => `\\${m}`);
  const byPhone = digits.length >= 3 && !/[a-z]/i.test(text);
  if (!byPhone && text.length < 2) return [];
  return (await q.query(`${APPT_SQL} WHERE a.salon_id = $1 AND ${byPhone ? 'c.wa_id LIKE $2' : 'c.name ILIKE $2'}
     ORDER BY (a.ends_at > $3) DESC, CASE WHEN a.ends_at > $3 THEN a.starts_at END ASC, a.starts_at DESC, a.id LIMIT 100`,
    [salonId, `%${safe(byPhone ? digits : text)}%`, now])).rows;
}

// The appointment a typed CONFIRM, RESCHEDULE or CANCEL is about: the upcoming
// one she was reminded of most recently, or else her only upcoming appointment.
export async function remindedAppointment(q, salonId, clientId) {
  const upcoming = (await q.query(
    `${APPT_SQL} WHERE a.salon_id = $1 AND a.client_id = $2 AND a.status = 'confirmed' AND a.starts_at > $3
      ORDER BY (SELECT max(r.sent_at) FROM reminders r WHERE r.appointment_id = a.id AND r.status = 'sent') DESC NULLS LAST, a.starts_at
      LIMIT 2`, [salonId, clientId, clockNow()])).rows;
  if (!upcoming.length) return null;
  return upcoming[0].reminder_sent || upcoming.length === 1 ? upcoming[0] : null;
}

// Every upcoming appointment booked with one WhatsApp number.
export const upcomingForNumber = async (q, salonId, waId) =>
  (await q.query(`${APPT_SQL} WHERE a.salon_id = $1 AND c.wa_id = $2 AND a.status = 'confirmed'
     AND a.starts_at > $3 ORDER BY a.starts_at LIMIT 10`, [salonId, waId, clockNow()])).rows;

async function scheduleReminders(q, salon, appt) {
  const nowMs = clockNow().getTime();
  // r1: 24 hours before. r2: on the morning of the appointment (8:00 AM salon time).
  const day = localParts(appt.starts_at, salon.timezone).dateStr;
  const plan = [
    ['r1', salon.reminder1_minutes > 0 ? new Date(appt.starts_at.getTime() - salon.reminder1_minutes * 60000) : null],
    ['r2', salon.morning_reminder_time ? zonedToUtc(day, timeToMinutes(salon.morning_reminder_time), salon.timezone) : null],
  ];
  for (const [kind, due] of plan) {
    // A reminder whose moment has already passed is not sent (for example a
    // booking made three hours ahead gets no "one day before" reminder), and
    // the morning reminder is only sent if it comes before the appointment.
    if (due && due.getTime() > nowMs && due.getTime() < appt.starts_at.getTime()) {
      await q.query(
        `INSERT INTO reminders (appointment_id, kind, due_at) VALUES ($1, $2, $3)
         ON CONFLICT (appointment_id, kind) DO UPDATE
           SET due_at = EXCLUDED.due_at, status = 'pending', attempts = 0, last_error = NULL, sent_at = NULL`,
        [appt.id, kind, due]);
    } else {
      await q.query(
        `UPDATE reminders SET status = 'skipped' WHERE appointment_id = $1 AND kind = $2 AND status IN ('pending', 'failed')`,
        [appt.id, kind]);
    }
  }
}

// artistId null = any available artist. byOwner skips the minimum notice.
export async function createAppointment(salon, { clientId, serviceId, artistId = null, dateStr, minutes, people = 1, source = 'whatsapp', byOwner = false }) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const id = await db.tx(async (q) => {
        const ctx = await loadCtx(q, salon, {
          serviceId, artistId, fromDate: dateStr, toDate: dateStr, noticeMinutes: byOwner ? 0 : null, people,
        });
        if (!ctx.service) throw new BookingError('invalid', 'Service not found');
        if (!byOwner && dateStr > lastBookableDate(salon)) throw new BookingError('too_far');
        // Every rule is checked again at the moment of booking.
        const slot = checkSlot(ctx, dateStr, minutes);
        if (!slot.ok) throw new BookingError('slot_taken', null, slot.reason);
        const chosen = artistId ?? pickArtist(ctx, slot.artistIds, dateStr);
        const end = new Date(slot.startsAt.getTime() + ctx.duration * 60000);
        const appt = await one(q,
          `INSERT INTO appointments (salon_id, ref, client_id, service_id, artist_id, starts_at, ends_at, any_artist, source, people, price_kes, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                   (SELECT price_kes * CASE WHEN per_person THEN $10::int ELSE 1 END FROM services WHERE id = $4), $11, $11)
           RETURNING *`,
          [salon.id, await newRef(q), clientId, serviceId, chosen, slot.startsAt, end, artistId === null, source, ctx.people, clockNow()]);
        await scheduleReminders(q, salon, appt);
        return appt.id;
      });
      return getAppointment(db, salon.id, id);
    } catch (e) {
      if (e.code === DUPLICATE) continue;
      if (e.code === OVERLAP) { if (artistId === null) continue; throw new BookingError('slot_taken', null, 'busy'); }
      throw e;
    }
  }
  throw new BookingError('slot_taken', null, 'busy');
}

// Moves an appointment to a new time. The old booking is kept as a record with
// the status Rescheduled and gives its time back; the new appointment is a new
// booking with a new reference. Both happen together or not at all.
// artistId: leave out to keep the same makeup artist rule as the old booking,
// null = any available artist, or the id of the artist the client chose.
// Returns the new appointment, with old_ref = the reference it replaces.
export async function rescheduleAppointment(salon, apptId, { dateStr, minutes, artistId, byOwner = false }) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const out = await db.tx(async (q) => {
        const old = await one(q, 'SELECT * FROM appointments WHERE id = $1 AND salon_id = $2 FOR UPDATE', [apptId, salon.id]);
        if (!old || !isOpen(old)) throw new BookingError('invalid', 'Appointment cannot be changed');
        const wanted = artistId === undefined ? (old.any_artist ? null : old.artist_id) : artistId;
        await q.query(`UPDATE appointments SET status = 'rescheduled', updated_at = $2 WHERE id = $1`, [old.id, clockNow()]);
        await q.query(`UPDATE reminders SET status = 'skipped' WHERE appointment_id = $1 AND status IN ('pending', 'failed')`, [old.id]);
        const ctx = await loadCtx(q, salon, {
          serviceId: old.service_id, artistId: wanted, fromDate: dateStr, toDate: dateStr,
          noticeMinutes: byOwner ? 0 : null, people: old.people,
        });
        if (!ctx.service) throw new BookingError('invalid', 'Service is no longer offered');
        if (!byOwner && dateStr > lastBookableDate(salon)) throw new BookingError('too_far');
        const slot = checkSlot(ctx, dateStr, minutes);
        if (!slot.ok) throw new BookingError('slot_taken', null, slot.reason);
        // The same makeup artist whenever she is free at the new time.
        const chosen = slot.artistIds.includes(old.artist_id) ? old.artist_id : pickArtist(ctx, slot.artistIds, dateStr);
        const end = new Date(slot.startsAt.getTime() + ctx.duration * 60000);
        const fresh = await one(q,
          `INSERT INTO appointments (salon_id, ref, client_id, service_id, artist_id, starts_at, ends_at, any_artist, source, people, rescheduled_from, price_kes, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13) RETURNING *`,
          [salon.id, await newRef(q), old.client_id, old.service_id, chosen, slot.startsAt, end, wanted === null, old.source, ctx.people, old.id, old.price_kes, clockNow()]);
        await scheduleReminders(q, salon, fresh);
        return { id: fresh.id, oldRef: old.ref };
      });
      const appt = await getAppointment(db, salon.id, out.id);
      appt.old_ref = out.oldRef;
      return appt;
    } catch (e) {
      if (e.code === OVERLAP) { if (artistId === null) continue; throw new BookingError('slot_taken', null, 'busy'); }
      throw e;
    }
  }
  throw new BookingError('slot_taken', null, 'busy');
}

export async function cancelAppointment(salon, apptId, by) {
  await db.tx(async (q) => {
    const appt = await one(q, 'SELECT * FROM appointments WHERE id = $1 AND salon_id = $2 FOR UPDATE', [apptId, salon.id]);
    if (!appt || !isOpen(appt)) throw new BookingError('invalid', 'Appointment cannot be cancelled');
    await q.query(
      `UPDATE appointments SET status = 'cancelled', cancelled_at = $2, cancelled_by = $3, updated_at = $2 WHERE id = $1`,
      [appt.id, clockNow(), by]);
    await q.query(`UPDATE reminders SET status = 'skipped' WHERE appointment_id = $1 AND status IN ('pending', 'failed')`, [appt.id]);
  });
  return getAppointment(db, salon.id, apptId);
}

// True when the appointment is still far enough away for the client to change it herself.
export const canClientChange = (salon, appt) =>
  isOpen(appt) && appt.starts_at.getTime() - clockNow().getTime() >= salon.change_notice_minutes * 60000;

export function apptLocal(salon, appt) {
  const lp = localParts(appt.starts_at, salon.timezone);
  return { dateStr: lp.dateStr, minutes: lp.minutes };
}

export const dayRange = (salon, dateStr) => [
  zonedToUtc(dateStr, 0, salon.timezone),
  new Date(zonedToUtc(dateStr, 0, salon.timezone).getTime() + 86400000),
];
