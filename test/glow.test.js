// End-to-end tests. They run the real booking logic against a real (in-memory)
// Postgres, with WhatsApp in mock mode. Run with: npm test
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setNow, now } from '../src/clock.js';
import { db, initDb, closeDb, one, rows } from '../src/db.js';
import { createSalon, seedDemo, onboardSalon, OnboardingError } from '../src/salons.js';
import { config } from '../src/config.js';
import { seedFixture } from '../scripts/fixture-salon.js';
import { handleInbound } from '../src/bot.js';
import { mockOutbox, limitProblems } from '../src/whatsapp/client.js';
import { createAppointment, rescheduleAppointment, cancelAppointment, BookingError } from '../src/bookings.js';
import { availableDates, availableSlots, nextSlots } from '../src/availability.js';
import { tick } from '../src/scheduler.js';
import { eveningFacts, morningFacts } from '../src/reports.js';
import { TEMPLATE_DEFS } from '../src/copy.js';
import { parseWebhook, signatureOk } from '../src/whatsapp/webhook.js';
import { zonedToUtc, localParts, addDays, normalizePhone, parseTypedDate } from '../src/time.js';

const TZ = 'Africa/Nairobi';
const START = '2026-12-01T06:00:00Z'; // Tuesday 1 December 2026, 9:00 AM in Nairobi
const DAY = '2026-12-03';             // a Thursday
let salon, svc, artist, n = 0;

const tap = (from, replyId, s = salon) => handleInbound(s, { id: `t${++n}`, from, profileName: 'Mary Wambui', replyId });
const type = (from, text, s = salon) => handleInbound(s, { id: `t${++n}`, from, profileName: 'Mary Wambui', text });
const to = (waId) => mockOutbox.filter((m) => m.to === waId);
const last = (waId) => to(waId).at(-1);
const body = (m) => m.payload.text?.body || m.payload.interactive?.body?.text || '';
const ids = (m) => {
  const i = m.payload.interactive;
  return i.type === 'button' ? i.action.buttons.map((b) => b.reply.id) : i.action.sections.flatMap((s) => s.rows.map((r) => r.id));
};
const reload = async () => { salon = await one(db, 'SELECT * FROM salons WHERE id = $1', [salon.id]); };

// Walks a new client through a whole booking and returns the appointment.
async function book(from, { service = svc['Soft Glam'], art = `art:${artist.Achieng}`, day = DAY, minutes = 600 } = {}) {
  await tap(from, 'book');
  await tap(from, `svc:${service}`);
  await tap(from, art);
  await tap(from, `date:${day}`);
  await tap(from, `time:${minutes}`);
  if (/What name/.test(body(last(from)))) await tap(from, 'name_ok');
  await tap(from, 'confirm');
  return one(db, `SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id
                   WHERE c.wa_id = $1 ORDER BY a.id DESC LIMIT 1`, [from]);
}

before(async () => {
  setNow(START);
  // Set TEST_DATABASE_URL to run the same tests against a real PostgreSQL server.
  if (process.env.TEST_DATABASE_URL) {
    await initDb({ url: process.env.TEST_DATABASE_URL });
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await closeDb();
    await initDb({ url: process.env.TEST_DATABASE_URL });
  } else {
    await initDb({ memory: true });
  }
  ({ salon } = await seedFixture());
  svc = Object.fromEntries((await rows(db, 'SELECT id, name FROM services')).map((s) => [s.name, s.id]));
  artist = Object.fromEntries((await rows(db, 'SELECT id, name FROM artists')).map((a) => [a.name, a.id]));
});
after(closeDb);

test('time helpers handle East Africa Time and Kenyan phone numbers', () => {
  assert.equal(zonedToUtc('2026-12-03', 450, TZ).toISOString(), '2026-12-03T04:30:00.000Z'); // 7:30 AM EAT
  assert.deepEqual(localParts(new Date('2026-12-03T17:00:00Z'), TZ), { dateStr: '2026-12-03', minutes: 1200, weekday: 4 });
  assert.equal(normalizePhone('0712 345 678'), '254712345678');
  assert.equal(normalizePhone('+254 712-345-678'), '254712345678');
  assert.equal(normalizePhone('712345678'), '254712345678');
  assert.equal(normalizePhone('12'), null);
});

test('a client books with buttons and lists only, and gets a confirmation', async () => {
  const me = '254711000001';
  await type(me, 'Hi');
  assert.deepEqual(ids(last(me)), ['book', 'mine', 'help']);
  await tap(me, 'book');
  assert.equal(last(me).payload.interactive.type, 'list');
  assert.ok(ids(last(me)).includes(`svc:${svc['Bridal Makeup']}`));
  await tap(me, `svc:${svc['Soft Glam']}`);
  assert.ok(ids(last(me)).includes('art:any'));
  await tap(me, `art:${artist.Achieng}`);
  assert.ok(ids(last(me)).includes(`date:${DAY}`));
  await tap(me, `date:${DAY}`);
  assert.deepEqual(ids(last(me)), ['part:m', 'part:a', 'part:e'], 'a busy day is split into morning, afternoon, evening');
  await tap(me, 'part:m');
  assert.ok(ids(last(me)).includes('time:480'), 'first time of the day is 8:00 AM');
  await tap(me, 'time:600');
  assert.match(body(last(me)), /What name/);
  await tap(me, 'name_ok');
  assert.match(body(last(me)), /Please check your booking/);
  assert.equal(await one(db, 'SELECT 1 AS x FROM appointments LIMIT 1'), null, 'nothing is saved before Confirm');
  await tap(me, 'confirm');
  const confirmation = last(me);
  assert.equal(confirmation.kind, 'confirmation:booked');
  assert.match(body(confirmation), /Your appointment is confirmed/);
  assert.match(body(confirmation), /GB-1001\b/);
  assert.match(body(confirmation), /10:00 AM/);
  const appt = await one(db, 'SELECT * FROM appointments');
  assert.equal(appt.starts_at.toISOString(), '2026-12-03T07:00:00.000Z');
  assert.equal(appt.ends_at.toISOString(), '2026-12-03T08:00:00.000Z');
  assert.equal(appt.status, 'confirmed');
  const reminders = await rows(db, 'SELECT kind, due_at FROM reminders ORDER BY kind');
  assert.deepEqual(reminders.map((r) => [r.kind, r.due_at.toISOString()]),
    [['r1', '2026-12-02T07:00:00.000Z'], ['r2', '2026-12-03T05:00:00.000Z']]);
});

test('a second tap on Confirm, or a repeated WhatsApp delivery, does not book twice', async () => {
  const me = '254711000001';
  await tap(me, 'confirm');
  assert.match(body(last(me)), /start again/);
  const before = mockOutbox.length;
  await handleInbound(salon, { id: 't1', from: me, text: 'Hi' }); // same message id as the very first message
  assert.equal(mockOutbox.length, before, 'a repeated message id is ignored');
  assert.equal((await one(db, 'SELECT count(*)::int AS n FROM appointments')).n, 1);
});

test('a taken time is not offered, and two people can never get the same artist at the same time', async () => {
  const slots = await availableSlots(db, salon, { serviceId: svc['Soft Glam'], artistId: artist.Achieng, dateStr: DAY });
  const mins = slots.map((s) => s.minutes);
  assert.ok(!mins.includes(600) && !mins.includes(570) && !mins.includes(630), '9:30, 10:00 and 10:30 would overlap');
  assert.ok(mins.includes(540) && mins.includes(660), '9:00 and 11:00 are still free');

  // Two clients reach the summary for the same free time, then both confirm at once.
  const a = '254711000002', b = '254711000003';
  for (const who of [a, b]) {
    await tap(who, 'book'); await tap(who, `svc:${svc['Full Glam']}`); await tap(who, `art:${artist.Wanjiru}`);
    await tap(who, `date:${DAY}`); await tap(who, 'time:840'); await tap(who, 'name_ok');
  }
  await Promise.all([tap(a, 'confirm'), tap(b, 'confirm')]);
  const won = await rows(db, `SELECT c.wa_id FROM appointments x JOIN clients c ON c.id = x.client_id
                               WHERE x.artist_id = $1 AND x.status = 'confirmed'`, [artist.Wanjiru]);
  assert.equal(won.length, 1, 'only one booking was saved');
  const loser = won[0].wa_id === a ? b : a;
  assert.ok(to(loser).some((m) => /just been taken/.test(body(m))), 'the other client is told kindly');
  assert.ok(ids(last(loser)).length > 0 && ids(last(loser)).every((id) => id.startsWith('slot:')), 'and is offered the next closest times');

  // Even writing straight to the database cannot create an overlap.
  const c = await one(db, "INSERT INTO clients (salon_id, wa_id) VALUES ($1, '254700999999') RETURNING id", [salon.id]);
  await assert.rejects(
    db.query(`INSERT INTO appointments (salon_id, ref, client_id, service_id, artist_id, starts_at, ends_at)
              VALUES ($1, 'GB-TEST1', $2, $3, $4, '2026-12-03T07:30:00Z', '2026-12-03T08:30:00Z')`,
    [salon.id, c.id, svc['Soft Glam'], artist.Achieng]),
    (e) => e.code === '23P01');
  await assert.rejects(
    createAppointment(salon, { clientId: c.id, serviceId: svc['Soft Glam'], artistId: artist.Achieng, dateStr: DAY, minutes: 600 }),
    (e) => e instanceof BookingError && e.code === 'slot_taken');
});

test('"Any available artist" gives the time to an artist who is free', async () => {
  const appt = await book('254711000004', { art: 'art:any', minutes: 600 });
  assert.notEqual(appt.artist_id, artist.Achieng, 'Achieng is busy at 10:00, so another artist is chosen');
  assert.equal(appt.any_artist, true);
});

test('a client can reschedule, and the old time becomes free again', async () => {
  const me = '254711000001';
  await tap(me, 'mine');
  assert.match(body(last(me)), /Please type the WhatsApp number you used to make the booking/);
  assert.deepEqual(ids(last(me)), ['num_me', 'menu']);
  await type(me, '0711 000 001'); // her own number, typed the Kenyan way
  const appt = await one(db, "SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.wa_id = $1", [me]);
  assert.deepEqual(ids(last(me)), [`resched:${appt.id}`, `cancel:${appt.id}`, 'menu']);
  assert.deepEqual(last(me).payload.interactive.action.buttons.map((b) => b.reply.title), ['Reschedule', 'Cancel', 'Back to main menu']);
  await tap(me, `resched:${appt.id}`);
  await tap(me, 'date:2026-12-04');
  assert.deepEqual(ids(last(me)), ['part:m', 'part:a', 'part:e']);
  await tap(me, 'part:a');
  assert.ok(ids(last(me)).includes('time:900'));
  await tap(me, 'time:900');
  assert.match(body(last(me)), /Please check your new time/);
  await tap(me, 'confirm');
  assert.equal(last(me).kind, 'confirmation:moved');
  const old = await one(db, 'SELECT * FROM appointments WHERE id = $1', [appt.id]);
  assert.equal(old.status, 'rescheduled', 'the old booking is saved as Rescheduled');
  assert.equal(old.starts_at.toISOString(), appt.starts_at.toISOString(), 'and keeps its own date and time');
  const moved = await one(db, 'SELECT * FROM appointments WHERE rescheduled_from = $1', [appt.id]);
  assert.equal(moved.status, 'confirmed');
  assert.equal(moved.starts_at.toISOString(), '2026-12-04T12:00:00.000Z');
  assert.match(moved.ref, /^GB-\d{4}$/);
  assert.notEqual(moved.ref, appt.ref, 'the new appointment has a new booking reference');
  assert.deepEqual([moved.service_id, moved.artist_id, moved.client_id], [appt.service_id, appt.artist_id, appt.client_id]);
  assert.match(body(last(me)), new RegExp(`${moved.ref}[\\s\\S]*replaces your old booking ${appt.ref}`));
  assert.equal((await one(db, "SELECT count(*)::int AS n FROM reminders WHERE appointment_id = $1 AND status = 'pending'", [appt.id])).n, 0);
  const r = await rows(db, "SELECT kind, due_at FROM reminders WHERE appointment_id = $1 AND status = 'pending' ORDER BY kind", [moved.id]);
  assert.equal(r[0].due_at.toISOString(), '2026-12-03T12:00:00.000Z', 'reminders follow the new time');
  const slots = await availableSlots(db, salon, { serviceId: svc['Soft Glam'], artistId: artist.Achieng, dateStr: DAY });
  assert.ok(slots.some((s) => s.minutes === 600), '10:00 AM on the old day is open again');
});

test('a client can cancel, only her own bookings, and not at the last minute', async () => {
  const me = '254711000001', other = '254711000004';
  const mine = await one(db, "SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.wa_id = $1 AND a.status = 'confirmed'", [me]);
  await tap(other, `cancel_yes:${mine.id}`);
  assert.match(body(last(other)), /could not find that appointment/);
  assert.notEqual((await one(db, 'SELECT status FROM appointments WHERE id = $1', [mine.id])).status, 'cancelled');

  await tap(me, `cancel:${mine.id}`);
  assert.deepEqual(ids(last(me)), [`cancel_yes:${mine.id}`, 'keep']);
  assert.match(body(last(me)), /^Are you sure you want to cancel this appointment\?/);
  assert.deepEqual(last(me).payload.interactive.action.buttons.map((b) => b.reply.title), ['Yes', 'No']);
  await tap(me, `cancel_yes:${mine.id}`);
  assert.equal(last(me).kind, 'confirmation:cancelled');
  const done = await one(db, 'SELECT status, cancelled_by FROM appointments WHERE id = $1', [mine.id]);
  assert.deepEqual([done.status, done.cancelled_by], ['cancelled', 'client']);
  assert.equal((await one(db, "SELECT count(*)::int AS n FROM reminders WHERE appointment_id = $1 AND status = 'pending'", [mine.id])).n, 0);

  // Less than 2 hours before the appointment, changes go through the salon by phone.
  const late = await one(db, "SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.wa_id = $1", [other]);
  setNow(new Date(late.starts_at.getTime() - 60 * 60000));
  await tap(other, `cancel:${late.id}`);
  assert.match(body(last(other)), /^You can cancel or reschedule up to 2 hours before your appointment\. For late cancellations, please contact the salon directly\./);
  setNow(START);
});

test('reminders go out 24 hours before and at 8:00 AM on the day, once each, always as the template', async () => {
  const me = '254711000005';
  const appt = await book(me, { art: `art:${artist.Zawadi}`, day: '2026-12-05', minutes: 720 }); // Sat 12:00 PM
  const start = appt.starts_at.getTime();
  const count = () => to(me).filter((m) => m.kind.startsWith('reminder')).length;
  assert.deepEqual((await rows(db, 'SELECT kind, due_at FROM reminders WHERE appointment_id = $1 ORDER BY kind', [appt.id])).map((r) => [r.kind, r.due_at.toISOString()]),
    [['r1', '2026-12-04T09:00:00.000Z'], ['r2', '2026-12-05T05:00:00.000Z']]); // Fri 12:00 PM and Sat 8:00 AM EAT

  setNow(new Date(start - 24 * 3600000 - 60000));
  await tick();
  assert.equal(count(), 0, 'nothing a minute early');

  setNow(new Date(start - 24 * 3600000 + 30000));
  await tick(); await tick();
  assert.equal(count(), 1, 'first reminder sent once, even if the scheduler runs twice');
  const r1 = last(me);
  assert.equal(r1.kind, 'reminder:template');
  assert.equal(r1.payload.template.name, 'glow_appointment_reminder');
  const comp = r1.payload.template.components;
  assert.deepEqual(comp[0].parameters.map((x) => x.text),
    ['Mary', 'Glow Studio Nairobi', 'Soft Glam', 'Saturday, 5 December 2026', '12:00 PM', 'Zawadi', appt.ref]);
  assert.deepEqual(comp.filter((x) => x.type === 'button').map((x) => x.parameters[0].payload),
    [`rem_ok:${appt.id}`, `resched:${appt.id}`, `cancel:${appt.id}`]);

  await tap(me, `rem_ok:${appt.id}`); // she taps CONFIRM
  assert.equal(body(last(me)), 'Thank you, Mary. Your appointment is confirmed.');
  const c1 = await one(db, 'SELECT status, client_confirmed_at FROM appointments WHERE id = $1', [appt.id]);
  assert.ok(c1.status === 'confirmed' && c1.client_confirmed_at);

  setNow(new Date(zonedToUtc('2026-12-05', 8 * 60, TZ).getTime() - 60000));
  await tick();
  assert.equal(count(), 1, 'nothing at 7:59 AM');
  setNow(new Date(zonedToUtc('2026-12-05', 8 * 60, TZ).getTime() + 20000));
  await tick(); await tick();
  assert.equal(count(), 2, 'the morning reminder goes out at 8:00 AM, once');
  // She wrote to us yesterday, inside WhatsApp's 24-hour window: it is still the approved template.
  assert.equal(last(me).kind, 'reminder:template');
  setNow(new Date(start - 60000)); await tick();
  assert.equal(count(), 2, 'and nothing more after that');
  assert.deepEqual((await rows(db, 'SELECT status FROM reminders WHERE appointment_id = $1', [appt.id])).map((r) => r.status), ['sent', 'sent']);

  // A cancelled appointment gets no reminder.
  setNow(START);
  const other = await book('254711000006', { art: `art:${artist.Zawadi}`, day: '2026-12-07', minutes: 720 });
  await tap('254711000006', `cancel_yes:${other.id}`);
  for (const t of [other.starts_at.getTime() - 24 * 3600000 + 30000, zonedToUtc('2026-12-07', 8 * 60, TZ).getTime() + 30000]) {
    setNow(new Date(t)); await tick();
  }
  assert.equal(to('254711000006').filter((m) => m.kind.startsWith('reminder')).length, 0);
  // Cancelled between the scheduler picking the reminder up and sending it: still not sent.
  setNow(START);
  const third = await book('254711000007', { art: `art:${artist.Zawadi}`, day: '2026-12-08', minutes: 720 });
  setNow(new Date(third.starts_at.getTime() - 24 * 3600000 + 30000));
  await db.query("UPDATE appointments SET status = 'cancelled' WHERE id = $1", [third.id]);
  await db.query("UPDATE reminders SET status = 'pending' WHERE appointment_id = $1", [third.id]);
  await tick();
  assert.equal(to('254711000007').filter((m) => m.kind.startsWith('reminder')).length, 0);
  assert.deepEqual((await rows(db, "SELECT DISTINCT status FROM reminders WHERE appointment_id = $1 AND due_at <= $2", [third.id, new Date(third.starts_at.getTime() - 24 * 3600000 + 30000)])).map((r) => r.status), ['skipped']);
  setNow(START);
});

test('the owner gets a report at 7:30 AM and 8:00 PM East Africa Time, once each', async () => {
  const owner = salon.owner_whatsapp;
  // Reports already sent on other days by the reminder test above are not counted.
  const before = to(owner).filter((m) => m.kind.startsWith('report')).length;
  const reports = () => to(owner).filter((m) => m.kind.startsWith('report')).slice(before);
  const at = (minutes) => setNow(zonedToUtc(DAY, minutes, TZ));

  at(7 * 60 + 29); await tick();
  assert.equal(reports().length, 0, 'nothing at 7:29 AM');
  at(7 * 60 + 30); await tick(); await tick();
  assert.equal(reports().length, 1, 'one morning report at 7:30 AM');
  // The owner has not written in the last 24 hours, so the report goes out as its approved template.
  const t = reports()[0];
  assert.equal(t.payload.template.name, 'glow_morning_report');
  const params = t.payload.template.components[0].parameters.map((p) => p.text);
  assert.deepEqual(params.slice(0, 3), ['GLOW STUDIO NAIROBI', 'Thursday, 3 December', '2']);
  assert.equal(params[7], '10:00 AM — Soft Glam — Mary — Makeup Artist: Zawadi');
  const payload = t.payload.template.components[1].parameters[0].payload;
  assert.equal(payload, `report:morning:${DAY}`);

  // She taps "View full report" and gets it as a normal message.
  await tap(owner, payload);
  const full = body(last(owner));
  assert.match(full, /^GOOD MORNING, GLOW STUDIO NAIROBI\n\nToday: Thursday, 3 December\n\nAppointments today: 2\n/);
  assert.match(full, /First appointment:\n10:00 AM — Soft Glam — Mary — Makeup Artist: Zawadi\n/);

  at(19 * 60 + 59); await tick();
  assert.equal(reports().length, 2, 'no evening report before 8:00 PM');
  at(20 * 60); await tick(); await tick();
  assert.equal(reports().length, 3);
  // She wrote today, so the evening report arrives as a normal message.
  const evening = body(last(owner));
  assert.match(evening, /^EVENING SUMMARY — GLOW STUDIO NAIROBI\n\nThursday, 3 December\n\nCompleted appointments: 2\nCancelled appointments: 0\nNo-shows: 0\n/);
  assert.match(evening, /\n\nTomorrow: \d+ appointments?\nExpected revenue: KES [\d,]+\n\nClients to follow up:\nNone\.$/);

  const runs = await rows(db, "SELECT kind, report_date::text AS d, status FROM report_runs WHERE report_date = $1::date ORDER BY kind", [DAY]);
  assert.deepEqual(runs.map((r) => [r.kind, r.d.slice(0, 10), r.status]), [['evening', DAY, 'sent'], ['morning', DAY, 'sent']]);
  setNow(START);
});

test('working hours, days off and notice periods are respected', async () => {
  const q = { serviceId: svc['Soft Glam'], artistId: artist.Achieng };
  const sunday = await availableSlots(db, salon, { ...q, dateStr: '2026-12-06' });
  assert.equal(sunday[0].minutes, 600, 'Sunday opens at 10:00 AM');
  assert.equal(sunday.at(-1).minutes, 900, 'last Sunday start is 3:00 PM for a 60 minute service (closes 4:00 PM)');

  // Achieng gets her own hours on Mondays, and a day off.
  await db.query("INSERT INTO working_hours (salon_id, artist_id, weekday, opens, closes) VALUES ($1, $2, 1, '12:00', '15:00')", [salon.id, artist.Achieng]);
  const monday = await availableSlots(db, salon, { ...q, dateStr: '2026-12-07' });
  assert.deepEqual(monday.map((s) => s.minutes), [720, 750, 780, 810, 840]);
  assert.equal((await availableSlots(db, salon, { ...q, dateStr: '2026-12-08' })).length, 0, 'no own hours on Tuesday means not working');
  await db.query('DELETE FROM working_hours WHERE artist_id = $1', [artist.Achieng]);

  await db.query("INSERT INTO closed_dates (salon_id, artist_id, day) VALUES ($1, NULL, '2026-12-12')", [salon.id]);
  assert.equal((await availableSlots(db, salon, { ...q, dateStr: '2026-12-12' })).length, 0, 'salon closed for the day');

  // Today at 9:00 AM with 60 minutes notice: the first bookable time is 10:00 AM.
  const today = await availableSlots(db, salon, { ...q, dateStr: '2026-12-01' });
  assert.equal(today[0].minutes, 600);
});

test('every message stays inside WhatsApp limits, and long menus are paged', async () => {
  for (let i = 1; i <= 14; i++) {
    await db.query('INSERT INTO services (salon_id, name, duration_minutes, sort_order) VALUES ($1, $2, 30, $3)',
      [salon.id, `Extra long service name number ${i}`, 100 + i]);
  }
  await db.query(`INSERT INTO artist_services (artist_id, service_id)
                  SELECT $1, id FROM services WHERE name LIKE 'Extra%'`, [artist.Zawadi]);
  const me = '254711000007';
  await tap(me, 'book');
  let page = last(me);
  assert.equal(ids(page).length, 10);
  assert.equal(ids(page).at(-1), 'svcs:9');
  await tap(me, 'svcs:9');
  page = last(me);
  assert.equal(ids(page).at(-1), 'svcs:18');
  await tap(me, `svc:${svc['Soft Glam']}`); await tap(me, 'art:any'); await tap(me, 'date:2026-12-09');
  await tap(me, 'part:a');
  const times = last(me);
  assert.equal(ids(times).length, 10);
  assert.deepEqual(ids(times).slice(-2), ['times:8', 'dates:0']);
  await tap(me, 'times:8');
  assert.deepEqual(ids(last(me)), ['time:960', 'time:990', 'dates:0']);
  await db.query("DELETE FROM services WHERE name LIKE 'Extra%'");
  for (const m of mockOutbox) assert.deepEqual(limitProblems(m.payload), [], JSON.stringify(m.payload));
});

test('typed messages never book by themselves; they lead back to buttons', async () => {
  const me = '254711000008';
  const count = async () => (await one(db, 'SELECT count(*)::int AS n FROM appointments')).n;
  const start = await count();
  await type(me, 'I want to book bridal makeup tomorrow at 10 with Achieng');
  assert.equal(last(me).payload.interactive.type, 'list', 'she is shown the service list to tap');
  await type(me, 'please cancel my appointment');
  assert.match(body(last(me)), /WhatsApp number you used/);
  await tap(me, 'num_me');
  assert.match(body(last(me)), /could not find any upcoming appointments for \+254711000008/);
  await type(me, 'asdf qwerty');
  assert.deepEqual(ids(last(me)), ['book', 'mine', 'help']);
  await tap(me, 'help');
  assert.match(body(last(me)), /Opening hours[\s\S]*Monday: 8:00 AM – 7:00 PM[\s\S]*Sunday: 10:00 AM – 4:00 PM/);
  assert.equal(await count(), start);
});

test('several salons share one system without seeing each other', async () => {
  const second = await createSalon({
    name: 'Second Salon', email: 'two@example.test', password: 'another-password',
    ownerWhatsapp: '0722000000', waPhoneNumberId: 'PHONE_TWO',
  });
  const s = await one(db, "INSERT INTO services (salon_id, name, duration_minutes) VALUES ($1, 'Glam Two', 60) RETURNING id", [second.id]);
  const a = await one(db, "INSERT INTO artists (salon_id, name) VALUES ($1, 'Njeri') RETURNING id", [second.id]);
  await db.query('INSERT INTO artist_services VALUES ($1, $2)', [a.id, s.id]);
  const me = '254711000001';
  await tap(me, 'book', second);
  assert.deepEqual(ids(last(me)), [`svc:${s.id}`], 'only the second salon\'s services are shown');
  await tap(me, `svc:${svc['Soft Glam']}`, second);
  assert.deepEqual(ids(last(me)), [`svc:${s.id}`], 'a service id from another salon is refused');
  await tap(me, 'mine', second);
  await tap(me, 'num_me', second);
  assert.match(body(last(me)), /could not find any upcoming appointments/);

  // The webhook reads which WhatsApp number received the message, to find the salon.
  const hook = { entry: [{ changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: 'PHONE_TWO' }, contacts: [{ wa_id: '254711000001', profile: { name: 'Mary' } }],
    messages: [
      { id: 'wamid.1', from: '254711000001', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'svc:1' } } },
      { id: 'wamid.2', from: '254711000001', type: 'button', button: { payload: 'rem_ok:5', text: 'I will be there' } },
      { id: 'wamid.3', from: '254711000001', type: 'text', text: { body: 'Hi' } },
    ] } }] }] };
  assert.deepEqual(parseWebhook(hook).map((m) => [m.phoneNumberId, m.replyId, m.text]),
    [['PHONE_TWO', 'svc:1', undefined], ['PHONE_TWO', 'rem_ok:5', undefined], ['PHONE_TWO', undefined, 'Hi']]);
  const raw = Buffer.from(JSON.stringify(hook));
  const sig = 'sha256=' + crypto.createHmac('sha256', 'secret').update(raw).digest('hex');
  assert.equal(signatureOk(raw, sig, 'secret'), true);
  assert.equal(signatureOk(raw, sig, 'wrong'), false);
  assert.equal(signatureOk(raw, undefined, 'secret'), false);
});

test('25 people booking the same time at the same moment: only as many succeed as there are artists', async () => {
  const people = [];
  for (let i = 0; i < 25; i++) {
    people.push((await one(db, 'INSERT INTO clients (salon_id, wa_id) VALUES ($1, $2) RETURNING id', [salon.id, `2547330000${10 + i}`])).id);
  }
  const rush = async (artistId, minutes) => {
    const results = await Promise.allSettled(people.map((clientId) =>
      createAppointment(salon, { clientId, serviceId: svc['Soft Glam'], artistId, dateStr: '2026-12-10', minutes })));
    for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'slot_taken');
    return results.filter((r) => r.status === 'fulfilled').length;
  };
  assert.equal(await rush(artist.Achieng, 600), 1, 'one artist, one booking');
  assert.equal(await rush(null, 840), 3, '"any artist" fills all three artists, and no more');
  const clash = await one(db,
    `SELECT count(*)::int AS n FROM appointments a JOIN appointments b
       ON a.artist_id = b.artist_id AND a.id < b.id AND a.status <> 'cancelled' AND b.status <> 'cancelled'
      AND a.starts_at < b.ends_at AND b.starts_at < a.ends_at`);
  assert.equal(clash.n, 0, 'no two live appointments overlap anywhere in the database');
});

// ---------------------------------------------------------------------------
// The demo salon: Glow Beauty Studio
// ---------------------------------------------------------------------------
const SUN = '2026-12-13', MON = '2026-12-14', TUE = '2026-12-15', SAT = '2026-12-19';
let glow, gs, ga;
const mins = (slots) => slots.map((s) => s.minutes);
const range = (from, to) => { const out = []; for (let m = from; m <= to; m += 30) out.push(m); return out; };
const refuses = (p) => assert.rejects(p, (e) => e instanceof BookingError && e.code === 'slot_taken');
const newClient = async (waId) => (await one(db, 'INSERT INTO clients (salon_id, wa_id, name) VALUES ($1, $2, $3) RETURNING id', [glow.id, waId, 'Test Client'])).id;

test('demo salon: Glow Beauty Studio is created with the right details, services and artists', async () => {
  setNow(START);
  ({ salon: glow } = await seedDemo({ password: 'test-password' }));
  assert.equal(glow.name, 'Glow Beauty Studio');
  assert.equal(glow.address, 'Nairobi, Kenya');
  assert.equal(glow.timezone, 'Africa/Nairobi');
  assert.equal(glow.owner_whatsapp, '', 'owner number is left empty until it is entered');
  const services = await rows(db, 'SELECT * FROM services WHERE salon_id = $1 ORDER BY sort_order', [glow.id]);
  gs = Object.fromEntries(services.map((s) => [s.name, s.id]));
  assert.deepEqual(services.map((s) => [s.name, s.price_kes, s.duration_minutes, s.per_person]), [
    ['Soft Glam Makeup', 5000, 90, false],
    ['Full Glam Makeup', 8000, 120, false],
    ['Bridal Makeup Trial', 6000, 120, false],
    ['Bridal Makeup on Wedding Day', 25000, 240, false],
    ['Bridesmaids Makeup', 4000, 60, true],
    ['Photoshoot Makeup', 7000, 120, false],
    ['Eyebrow Shaping and Tinting', 1500, 45, false],
    ['Lash Extensions', 3500, 90, false],
  ]);
  const artists = await rows(db, 'SELECT * FROM artists WHERE salon_id = $1 ORDER BY sort_order', [glow.id]);
  ga = Object.fromEntries(artists.map((a) => [a.name, a.id]));
  assert.deepEqual(artists.map((a) => [a.name, a.role]), [['Grace', 'Senior Makeup Artist'], ['Aisha', 'Makeup Artist']]);
  const does = async (id) => (await rows(db,
    'SELECT s.name FROM artist_services x JOIN services s ON s.id = x.service_id WHERE x.artist_id = $1 ORDER BY s.sort_order', [id])).map((r) => r.name);
  assert.equal((await does(ga.Grace)).length, 8, 'Grace does all services');
  assert.deepEqual(await does(ga.Aisha),
    ['Soft Glam Makeup', 'Full Glam Makeup', 'Photoshoot Makeup', 'Eyebrow Shaping and Tinting', 'Lash Extensions']);
  const hours = async (artistId) => (await rows(db,
    `SELECT weekday, opens::text o, closes::text c, break_start::text bs, break_end::text be FROM working_hours
      WHERE salon_id = $1 AND COALESCE(artist_id, 0) = $2 ORDER BY weekday`, [glow.id, artistId]))
    .map((h) => [h.weekday, h.o.slice(0, 5), h.c.slice(0, 5), h.bs?.slice(0, 5) ?? null, h.be?.slice(0, 5) ?? null]);
  assert.deepEqual(await hours(0), [1, 2, 3, 4, 5, 6].map((d) => [d, '09:00', '19:00', null, null]), 'salon: Mon to Sat, 9 AM to 7 PM');
  assert.deepEqual(await hours(ga.Grace), [1, 2, 3, 4, 5, 6].map((d) => [d, '09:00', '19:00', '13:00', '14:00']));
  assert.deepEqual(await hours(ga.Aisha), [2, 3, 4, 5, 6].map((d) => [d, '10:00', '18:00', '13:00', '14:00']));
});

test('demo salon: the service list fits WhatsApp and shows prices in KES', async () => {
  const me = '254722000001';
  await tap(me, 'book', glow);
  const rowsShown = last(me).payload.interactive.action.sections[0].rows;
  assert.equal(rowsShown.length, 8);
  assert.deepEqual(limitProblems(last(me).payload), []);
  const byId = Object.fromEntries(rowsShown.map((r) => [r.id, r]));
  assert.equal(byId[`svc:${gs['Soft Glam Makeup']}`].description, '1 hr 30 min · KES 5,000');
  assert.equal(byId[`svc:${gs['Bridesmaids Makeup']}`].description, '1 hr per person · KES 4,000 per person');
  assert.equal(byId[`svc:${gs['Bridal Makeup on Wedding Day']}`].title, 'Bridal Makeup (Wedding)');
  assert.equal(byId[`svc:${gs['Bridal Makeup on Wedding Day']}`].description, 'Bridal Makeup on Wedding Day · 4 hrs · KES 25,000');
  assert.equal(byId[`svc:${gs['Eyebrow Shaping and Tinting']}`].description, 'Eyebrow Shaping and Tinting · 45 min · KES 1,500');
  // Soft Glam has two artists, shown with their roles.
  await tap(me, `svc:${gs['Soft Glam Makeup']}`, glow);
  const artistRows = last(me).payload.interactive.action.sections[0].rows;
  assert.deepEqual(artistRows.map((r) => r.title), ['Any available artist', 'Grace', 'Aisha']);
  assert.equal(artistRows[1].description, 'Senior Makeup Artist');
  // A bridal service only Grace does goes straight to the dates.
  await tap(me, `svc:${gs['Bridal Makeup Trial']}`, glow);
  assert.ok(ids(last(me)).every((id) => id.startsWith('date:') || id.startsWith('dates:')));
});

test('demo salon: no bookings on Sundays', async () => {
  for (const [name, artistId] of [['Soft Glam Makeup', null], ['Soft Glam Makeup', ga.Grace], ['Lash Extensions', ga.Aisha], ['Bridesmaids Makeup', null]]) {
    const dates = await availableDates(db, glow, { serviceId: gs[name], artistId });
    assert.ok(dates.length > 0);
    assert.ok(dates.every((d) => new Date(`${d}T00:00:00Z`).getUTCDay() !== 0), `${name}: no Sunday is offered`);
  }
  assert.deepEqual(await availableSlots(db, glow, { serviceId: gs['Soft Glam Makeup'], dateStr: SUN }), []);
  const cid = await newClient('254722000010');
  await refuses(createAppointment(glow, { clientId: cid, serviceId: gs['Soft Glam Makeup'], artistId: ga.Grace, dateStr: SUN, minutes: 600 }));
  await refuses(createAppointment(glow, { clientId: cid, serviceId: gs['Soft Glam Makeup'], dateStr: SUN, minutes: 600, byOwner: true, source: 'dashboard' }));
  // Even if an artist is later given Sunday hours by mistake, the salon is still closed.
  await db.query(`INSERT INTO working_hours (salon_id, artist_id, weekday, opens, closes) VALUES ($1, $2, 0, '09:00', '19:00')`, [glow.id, ga.Grace]);
  assert.deepEqual(await availableSlots(db, glow, { serviceId: gs['Soft Glam Makeup'], dateStr: SUN }), []);
  await db.query('DELETE FROM working_hours WHERE artist_id = $1 AND weekday = 0', [ga.Grace]);
  // On WhatsApp, a Sunday that is tapped anyway books nothing.
  const me = '254722000011';
  await tap(me, 'book', glow); await tap(me, `svc:${gs['Soft Glam Makeup']}`, glow); await tap(me, 'art:any', glow);
  await tap(me, `date:${SUN}`, glow);
  assert.match(body(to(me).at(-2)), /We are closed on Sunday, 13 December 2026/);
  assert.ok(!ids(last(me)).includes(`date:${SUN}`));
});

test('demo salon: only inside working hours, and never during a break', async () => {
  const soft = gs['Soft Glam Makeup']; // 90 minutes
  // Grace, Monday: 9:00 AM to 7:00 PM, break 1:00 to 2:00 PM.
  assert.deepEqual(mins(await availableSlots(db, glow, { serviceId: soft, artistId: ga.Grace, dateStr: MON })),
    [...range(540, 690), ...range(840, 1050)], '9:00 to 11:30 AM, then 2:00 to 5:30 PM');
  // Aisha does not work on Mondays.
  assert.deepEqual(await availableSlots(db, glow, { serviceId: soft, artistId: ga.Aisha, dateStr: MON }), []);
  // Aisha, Tuesday: 10:00 AM to 6:00 PM, break 1:00 to 2:00 PM.
  assert.deepEqual(mins(await availableSlots(db, glow, { serviceId: soft, artistId: ga.Aisha, dateStr: TUE })),
    [...range(600, 690), ...range(840, 990)], '10:00 to 11:30 AM, then 2:00 to 4:30 PM');
  // 45-minute brows: last start before the break is 12:00 (ends 12:45), last of the day 6:00 PM.
  const brows = mins(await availableSlots(db, glow, { serviceId: gs['Eyebrow Shaping and Tinting'], artistId: ga.Grace, dateStr: MON }));
  assert.deepEqual(brows, [...range(540, 720), ...range(840, 1080)]);
  // The 4-hour wedding day makeup fits before the break or after it, never across it.
  assert.deepEqual(mins(await availableSlots(db, glow, { serviceId: gs['Bridal Makeup on Wedding Day'], dateStr: MON })), [540, 840, 870, 900]);
  // Forcing a time straight into the booking step is refused too, for clients and for the dashboard.
  const cid = await newClient('254722000020');
  for (const byOwner of [false, true]) {
    for (const minutes of [510, 720, 750, 780, 810, 1080, 1140]) { // 8:30, 12:00, 12:30, 1:00, 1:30, 6:00 PM, 7:00 PM
      await refuses(createAppointment(glow, { clientId: cid, serviceId: soft, artistId: ga.Grace, dateStr: MON, minutes, byOwner }));
    }
    await refuses(createAppointment(glow, { clientId: cid, serviceId: soft, artistId: ga.Aisha, dateStr: MON, minutes: 600, byOwner }));
    await refuses(createAppointment(glow, { clientId: cid, serviceId: soft, artistId: ga.Aisha, dateStr: TUE, minutes: 540, byOwner }));
    await refuses(createAppointment(glow, { clientId: cid, serviceId: soft, artistId: ga.Aisha, dateStr: TUE, minutes: 1020, byOwner }));
    // Aisha does not do bridal makeup.
    await refuses(createAppointment(glow, { clientId: cid, serviceId: gs['Bridal Makeup Trial'], artistId: ga.Aisha, dateStr: TUE, minutes: 600, byOwner }));
  }
  assert.equal((await one(db, 'SELECT count(*)::int AS n FROM appointments WHERE salon_id = $1', [glow.id])).n, 0);
});

test('demo salon: a makeup artist who already has an appointment is not offered again', async () => {
  const soft = gs['Soft Glam Makeup'];
  const a = await newClient('254722000030'), b = await newClient('254722000031'), c = await newClient('254722000032');
  // Saturday 10:00 to 11:30 with Grace.
  const first = await createAppointment(glow, { clientId: a, serviceId: soft, artistId: ga.Grace, dateStr: SAT, minutes: 600 });
  assert.equal(first.artist_name, 'Grace');
  const grace = mins(await availableSlots(db, glow, { serviceId: soft, artistId: ga.Grace, dateStr: SAT }));
  for (const m of [540, 570, 600, 630, 660]) assert.ok(!grace.includes(m), `Grace is not offered at ${m}`);
  assert.ok(!grace.includes(690), '11:30 is kept for cleaning and preparation');
  assert.deepEqual(grace, range(840, 1050));
  await refuses(createAppointment(glow, { clientId: b, serviceId: soft, artistId: ga.Grace, dateStr: SAT, minutes: 630 }));
  // "Any available artist" at the same time goes to Aisha, and after that the time is full.
  const second = await createAppointment(glow, { clientId: b, serviceId: soft, dateStr: SAT, minutes: 600 });
  assert.equal(second.artist_name, 'Aisha');
  await refuses(createAppointment(glow, { clientId: c, serviceId: soft, dateStr: SAT, minutes: 600 }));
  assert.ok(!mins(await availableSlots(db, glow, { serviceId: soft, dateStr: SAT })).includes(600));
});

test('demo salon: bridesmaids are booked per person, 60 minutes each', async () => {
  const me = '254722000040';
  const maids = gs['Bridesmaids Makeup'];
  await tap(me, 'book', glow);
  await tap(me, `svc:${maids}`, glow);
  // Grace's longest stretch without a break is 2:00 to 7:00 PM, so 5 people at most.
  assert.deepEqual(ids(last(me)), ['ppl:1', 'ppl:2', 'ppl:3', 'ppl:4', 'ppl:5']);
  const three = last(me).payload.interactive.action.sections[0].rows[2];
  assert.deepEqual([three.title, three.description], ['3 people', '3 hrs · KES 12,000']);
  await tap(me, 'ppl:6', glow);
  assert.deepEqual(ids(last(me)), ['ppl:1', 'ppl:2', 'ppl:3', 'ppl:4', 'ppl:5'], 'a group that is too big is asked again');
  await tap(me, 'ppl:3', glow);
  await tap(me, `date:${MON}`, glow);
  // 3 hours: 9:00 to 10:00 AM starts, or 2:00 to 4:00 PM starts.
  assert.deepEqual(ids(last(me)).filter((id) => id.startsWith('time:')),
    [540, 570, 600, 840, 870, 900, 930, 960].map((m) => `time:${m}`));
  await tap(me, 'time:840', glow);
  if (/What name/.test(body(last(me)))) await tap(me, 'name_ok', glow);
  assert.match(body(last(me)), /Bridesmaids Makeup \(3 people\)/);
  await tap(me, 'confirm', glow);
  assert.match(body(last(me)), /confirmed/);
  assert.match(body(last(me)), /Bridesmaids Makeup \(3 people\)/);
  const appt = await one(db, `SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.wa_id = $1`, [me]);
  assert.equal(appt.people, 3);
  assert.equal(appt.artist_id, ga.Grace);
  assert.equal(appt.starts_at.toISOString(), '2026-12-14T11:00:00.000Z'); // 2:00 PM EAT
  assert.equal(appt.ends_at.toISOString(), '2026-12-14T14:00:00.000Z');   // 5:00 PM EAT
  // Grace is now busy 2:00 to 5:00 PM.
  assert.deepEqual(mins(await availableSlots(db, glow, { serviceId: gs['Soft Glam Makeup'], artistId: ga.Grace, dateStr: MON })),
    [...range(540, 690), 1050]);
  // Moving the booking keeps the 3 people and the 3 hours.
  await tap(me, `resched:${appt.id}`, glow);
  await tap(me, `date:${TUE}`, glow);
  assert.deepEqual(ids(last(me)).filter((id) => id.startsWith('time:')),
    [540, 570, 600, 840, 870, 900, 930, 960].map((m) => `time:${m}`));
  await tap(me, 'time:540', glow);
  await tap(me, 'confirm', glow);
  const moved = await one(db, 'SELECT * FROM appointments WHERE rescheduled_from = $1', [appt.id]);
  assert.equal(moved.people, 3);
  assert.equal((moved.ends_at - moved.starts_at) / 60000, 180);
});

// ---------------------------------------------------------------------------
// Booking rules
// ---------------------------------------------------------------------------
const FRI = '2026-12-18';
const record = (ref) => one(db, 'SELECT * FROM booking_records WHERE booking_reference = $1', [ref]);
const startBooking = async (me, service, artistTap, dateStr) => {
  await tap(me, 'book', glow); await tap(me, `svc:${gs[service]}`, glow);
  if (artistTap) await tap(me, artistTap, glow);
  await tap(me, `date:${dateStr}`, glow);
};

test('rules: 15 minutes are kept free after every appointment', async () => {
  assert.equal(glow.gap_minutes, 15);
  const soft = gs['Soft Glam Makeup'], brows = gs['Eyebrow Shaping and Tinting'];
  const cid = await newClient('254755000001');
  // Grace: brows on Friday 10:00 to 10:45, so she is free again at 11:00.
  const appt = await createAppointment(glow, { clientId: cid, serviceId: brows, artistId: ga.Grace, dateStr: FRI, minutes: 600 });
  const row = await one(db, 'SELECT ends_at, busy_until FROM appointments WHERE id = $1', [appt.id]);
  assert.equal((row.busy_until - row.ends_at) / 60000, 15);
  // Another brows appointment: 9:00 fits (ends 9:45, then 15 minutes), 9:30, 10:00 and 10:30 do not.
  assert.deepEqual(mins(await availableSlots(db, glow, { serviceId: brows, artistId: ga.Grace, dateStr: FRI })).filter((m) => m < 720),
    [540, 660, 690, 720].filter((m) => m < 720));
  // A 90-minute soft glam cannot end at 10:00 sharp with no gap... it can: 8:30 is before opening, so the first is 11:00.
  assert.deepEqual(mins(await availableSlots(db, glow, { serviceId: soft, artistId: ga.Grace, dateStr: FRI })).slice(0, 3), [660, 690, 840]);
  const other = await newClient('254755000002');
  await refuses(createAppointment(glow, { clientId: other, serviceId: brows, artistId: ga.Grace, dateStr: FRI, minutes: 630 }));
  await refuses(createAppointment(glow, { clientId: other, serviceId: brows, artistId: ga.Grace, dateStr: FRI, minutes: 570, byOwner: true }));
  // Even writing straight to the database cannot use the cleaning time (10:45 to 11:00).
  await assert.rejects(db.query(
    `INSERT INTO appointments (salon_id, ref, client_id, service_id, artist_id, starts_at, ends_at)
     VALUES ($1, 'GB-GAP', $2, $3, $4, '2026-12-18T07:45:00Z', '2026-12-18T08:30:00Z')`, [glow.id, other, brows, ga.Grace]),
  (e) => e.code === '23P01');
});

test('rules: an unavailable time is explained, with the next three closest times', async () => {
  const me = '254755000010';
  await startBooking(me, 'Soft Glam Makeup', `art:${ga.Grace}`, FRI);
  const offered = async (minutes, why, expected) => {
    await tap(me, `time:${minutes}`, glow);
    assert.match(body(last(me)), why);
    assert.match(body(last(me)), /Here are the next three closest available times:/);
    assert.deepEqual(ids(last(me)), expected);
    assert.deepEqual(limitProblems(last(me).payload), []);
  };
  // Grace already has an appointment at 10:00.
  await offered(600, /just been taken/, [`slot:${FRI}:660`, `slot:${FRI}:690`, `slot:${FRI}:840`]);
  assert.deepEqual(last(me).payload.interactive.action.buttons.map((b) => b.reply.title),
    ['Fri 18 Dec, 11:00 AM', 'Fri 18 Dec, 11:30 AM', 'Fri 18 Dec, 2:00 PM']);
  // Before opening, into the break, too late to fit before closing.
  await offered(480, /outside our working hours/, [`slot:${FRI}:660`, `slot:${FRI}:690`, `slot:${FRI}:840`]);
  await offered(750, /on a break/, [`slot:${FRI}:840`, `slot:${FRI}:870`, `slot:${FRI}:900`]);
  await offered(1080, /too close to closing time/, [`slot:${SAT}:840`, `slot:${SAT}:870`, `slot:${SAT}:900`]);
  // Aisha does not work on Mondays.
  const her = '254755000011';
  await startBooking(her, 'Lash Extensions', `art:${ga.Aisha}`, TUE);
  await tap(her, `slot:${MON}:600`, glow);
  assert.match(body(last(her)), /not working on that day/);
  assert.deepEqual(ids(last(her)), [`slot:${TUE}:600`, `slot:${TUE}:630`, `slot:${TUE}:660`]);
  // Tapping one of the three goes straight on to the booking.
  await tap(me, `slot:${FRI}:660`, glow);
  if (/What name/.test(body(last(me)))) await tap(me, 'name_ok', glow);
  assert.match(body(last(me)), /Friday, 18 December 2026/);
  assert.match(body(last(me)), /11:00 AM/);
  // If the time goes while she is reading the summary, Confirm books nothing and offers three more.
  const quick = await newClient('254755000012');
  await createAppointment(glow, { clientId: quick, serviceId: gs['Soft Glam Makeup'], artistId: ga.Grace, dateStr: FRI, minutes: 660 });
  await tap(me, 'confirm', glow);
  assert.match(body(last(me)), /just been taken/);
  assert.deepEqual(ids(last(me)), [`slot:${FRI}:840`, `slot:${FRI}:870`, `slot:${FRI}:900`]);
  await tap(me, `slot:${FRI}:840`, glow);
  await tap(me, 'confirm', glow);
  assert.match(body(last(me)), /confirmed/);
  const mine = await one(db, 'SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.wa_id = $1', [me]);
  assert.equal(mine.starts_at.toISOString(), '2026-12-18T11:00:00.000Z');
});

test('rules: bookings are accepted up to 60 days in advance', async () => {
  const LIMIT = 'We currently accept bookings up to 60 days in advance.';
  assert.equal(glow.booking_days_ahead, 60);
  const dates = await availableDates(db, glow, { serviceId: gs['Soft Glam Makeup'] });
  assert.equal(dates.at(-1), '2027-01-30', 'the last day offered is 60 days from today');
  const me = '254755000020';
  await startBooking(me, 'Soft Glam Makeup', 'art:any', '2027-01-31');
  assert.equal(body(to(me).at(-2)), LIMIT);
  assert.ok(ids(last(me)).some((id) => id.startsWith('date:')), 'and the open days are shown again');
  await type(me, 'Can I come on 15 March 2027?', glow);
  assert.equal(body(to(me).at(-2)), LIMIT);
  await tap(me, 'slot:2027-03-15:600', glow);
  assert.equal(body(to(me).at(-2)), LIMIT);
  // A typed date inside the 60 days moves on to the times, which are still chosen by tapping.
  await type(me, '30 January', glow);
  assert.match(body(last(me)), /Saturday, 30 January 2027/);
  const cid = await newClient('254755000021');
  await assert.rejects(createAppointment(glow, { clientId: cid, serviceId: gs['Soft Glam Makeup'], dateStr: '2027-02-01', minutes: 600 }),
    (e) => e instanceof BookingError && e.code === 'too_far');
  assert.equal(parseTypedDate('15/03/2027', '2026-12-01'), '2027-03-15');
  assert.equal(parseTypedDate('March 5th', '2026-12-01'), '2027-03-05');
  assert.equal(parseTypedDate('I want soft glam', '2026-12-01'), null);
  assert.equal(parseTypedDate('31/02/2027', '2026-12-01'), null);
});

test('rules: for today, only times that are still ahead are shown', async () => {
  setNow(zonedToUtc(MON, 15 * 60 + 10, TZ)); // Monday 14 December, 3:10 PM
  const q = { serviceId: gs['Soft Glam Makeup'], artistId: ga.Grace };
  assert.deepEqual(mins(await availableSlots(db, glow, { ...q, dateStr: MON })), [990, 1020, 1050], '4:30, 5:00 and 5:30 PM');
  const me = '254755000030';
  await startBooking(me, 'Soft Glam Makeup', `art:${ga.Grace}`, MON);
  assert.deepEqual(ids(last(me)).filter((id) => id.startsWith('time:')), ['time:990', 'time:1020', 'time:1050']);
  await tap(me, 'time:540', glow); // 9:00 AM today has passed
  assert.match(body(last(me)), /already passed/);
  assert.deepEqual(ids(last(me)), [`slot:${MON}:990`, `slot:${MON}:1020`, `slot:${MON}:1050`]);
  const cid = await newClient('254755000031');
  await refuses(createAppointment(glow, { clientId: cid, serviceId: q.serviceId, artistId: ga.Grace, dateStr: MON, minutes: 840 }));
  await refuses(createAppointment(glow, { clientId: cid, serviceId: q.serviceId, artistId: ga.Grace, dateStr: '2026-12-12', minutes: 840 }));
  setNow(START);
});

test('rules: booking references count up one by one (GB-1001, GB-1002 ...)', async () => {
  const refs = (await rows(db, "SELECT ref FROM appointments WHERE ref NOT IN ('GB-TEST1') ORDER BY id")).map((r) => r.ref);
  assert.ok(refs.length > 10);
  assert.ok(refs.every((r) => /^GB-\d{4}$/.test(r)), refs.join(' '));
  assert.deepEqual(refs.map((r) => Number(r.slice(3))), refs.map((_, i) => 1001 + i), 'no number is skipped or used twice');
  const a = await newClient('254755000040'), b = await newClient('254755000041');
  const one1 = await createAppointment(glow, { clientId: a, serviceId: gs['Lash Extensions'], artistId: ga.Aisha, dateStr: '2026-12-22', minutes: 600 });
  await refuses(createAppointment(glow, { clientId: b, serviceId: gs['Lash Extensions'], artistId: ga.Aisha, dateStr: '2026-12-22', minutes: 600 }));
  const two = await createAppointment(glow, { clientId: b, serviceId: gs['Lash Extensions'], artistId: ga.Aisha, dateStr: '2026-12-22', minutes: 840 });
  assert.equal(Number(two.ref.slice(3)), Number(one1.ref.slice(3)) + 1, 'a refused booking does not use up a number');
});

test('rules: every booking is saved with all its details', async () => {
  const me = '254755000010';
  const appt = await one(db, 'SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.wa_id = $1', [me]);
  let r = await record(appt.ref);
  assert.deepEqual(
    [r.booking_reference, r.salon_id, r.client_whatsapp, r.client_name, r.service, r.makeup_artist, r.start_time, r.end_time, r.status, r.reminder_sent],
    [appt.ref, glow.id, me, 'Mary Wambui', 'Soft Glam Makeup', 'Grace', '14:00', '15:30', 'Confirmed', 'No']);
  assert.equal((await one(db, 'SELECT appointment_date::text AS d FROM booking_records WHERE booking_reference = $1', [appt.ref])).d, FRI);
  assert.ok(r.created_at instanceof Date && r.updated_at instanceof Date);
  // The reminder goes out one day before: Reminder sent becomes Yes.
  setNow(new Date(appt.starts_at.getTime() - 24 * 3600000 + 30000));
  await tick();
  assert.equal((await record(appt.ref)).reminder_sent, 'Yes');
  // Rescheduled: the old booking is kept as a record, the new one has a new reference.
  const fresh = await rescheduleAppointment(glow, appt.id, { dateStr: SAT, minutes: 960 });
  r = await record(appt.ref);
  assert.deepEqual([r.status, r.start_time, r.end_time, r.rescheduled_to], ['Rescheduled', '14:00', '15:30', fresh.ref]);
  assert.ok(r.updated_at > appt.updated_at);
  const n = await record(fresh.ref);
  assert.notEqual(fresh.ref, appt.ref);
  assert.deepEqual([n.status, n.reminder_sent, n.start_time, n.end_time, n.makeup_artist, n.client_whatsapp, n.rescheduled_from],
    ['Confirmed', 'No', '16:00', '17:30', 'Grace', me, appt.ref]);
  for (const [status, label] of [['completed', 'Completed'], ['no_show', 'No-show']]) {
    await db.query('UPDATE appointments SET status = $2 WHERE id = $1', [fresh.id, status]);
    assert.equal((await record(fresh.ref)).status, label);
  }
  await db.query("UPDATE appointments SET status = 'confirmed' WHERE id = $1", [fresh.id]);
  await cancelAppointment(glow, fresh.id, 'client');
  assert.equal((await record(fresh.ref)).status, 'Cancelled');
  await assert.rejects(db.query("UPDATE appointments SET status = 'pending' WHERE id = $1", [appt.id]), (e) => e.code === '23514');
  setNow(START);
});

// ---------------------------------------------------------------------------
// View my appointment, reschedule, cancel
// ---------------------------------------------------------------------------
const POLICY = 'You can cancel or reschedule up to 12 hours before your appointment. For late cancellations, please contact the salon directly.';
const titles = (m) => m.payload.interactive.action.buttons.map((b) => b.reply.title);
const apptsOf = (waId, status = 'confirmed') => rows(db,
  `SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id
    WHERE c.salon_id = $1 AND c.wa_id = $2 AND a.status = $3 ORDER BY a.starts_at`, [glow.id, waId, status]);
const bookFor = async (me, service, artistTap, dateStr, minutes) => {
  await startBooking(me, service, artistTap, dateStr);
  await tap(me, `slot:${dateStr}:${minutes}`, glow);
  if (/What name/.test(body(last(me)))) await tap(me, 'name_ok', glow);
  await tap(me, 'confirm', glow);
  assert.match(body(last(me)), /confirmed/);
  return (await apptsOf(me)).at(-1);
};
const W2 = { MON: '2026-12-21', TUE: '2026-12-22', WED: '2026-12-23', THU: '2026-12-24' };

test('view: asks for the WhatsApp number, then shows every upcoming appointment with its details', async () => {
  const me = '254766000001';
  const a1 = await bookFor(me, 'Soft Glam Makeup', `art:${ga.Grace}`, W2.WED, 600);
  const a2 = await bookFor(me, 'Lash Extensions', `art:${ga.Aisha}`, W2.THU, 660);
  await tap(me, 'menu', glow);
  assert.deepEqual(titles(last(me)), ['Book appointment', 'View my appointment', 'Help']);
  await tap(me, 'mine', glow);
  assert.match(body(last(me)), /^Please type the WhatsApp number you used to make the booking\./);
  await type(me, 'my number', glow);
  assert.match(body(last(me)), /does not look like a phone number/);
  const before = to(me).length;
  await type(me, '+254 766 000 001', glow);
  const sent = to(me).slice(before);
  assert.equal(sent.length, 3, 'a short line, then one message for each appointment');
  assert.match(body(sent[0]), /We found 2 upcoming appointments for \+254766000001/);
  assert.equal(body(sent[1]), [
    '*Your appointment*', '',
    `*Booking reference:* ${a1.ref}`, '*Service:* Soft Glam Makeup', '*Date:* Wednesday, 23 December 2026',
    '*Time:* 10:00 AM', '*Makeup artist:* Grace', '*Status:* Confirmed', '', POLICY].join('\n'));
  assert.match(body(sent[2]), new RegExp(`\\*Booking reference:\\* ${a2.ref}\\n\\*Service:\\* Lash Extensions\\n\\*Date:\\* Thursday, 24 December 2026\\n\\*Time:\\* 11:00 AM\\n\\*Makeup artist:\\* Aisha\\n\\*Status:\\* Confirmed`));
  for (const [m, a] of [[sent[1], a1], [sent[2], a2]]) {
    assert.deepEqual(ids(m), [`resched:${a.id}`, `cancel:${a.id}`, 'menu']);
    assert.deepEqual(titles(m), ['Reschedule', 'Cancel', 'Back to main menu']);
    assert.deepEqual(limitProblems(m.payload), []);
  }
  await tap(me, 'menu', glow);
  assert.deepEqual(ids(last(me)), ['book', 'mine', 'help']);
  // Past, cancelled and rescheduled bookings are not "upcoming".
  await tap(me, 'mine', glow); await tap(me, 'num_me', glow);
  assert.equal(to(me).length - before, 3 + 1 + 1 + 3);
});

test('view: a booking made with another number needs its booking reference', async () => {
  const me = '254766000001', stranger = '254766000002';
  const [a1] = await apptsOf(me);
  await tap(stranger, 'mine', glow);
  await type(stranger, '0766 000 001', glow);
  assert.match(body(last(stranger)), /\+254766000001 is a different number[\s\S]*booking reference/);
  assert.ok(!/Soft Glam|Grace|GB-\d/.test(body(last(stranger)).replace('GB-1001', '')), 'nothing about the booking is shown yet');
  // Tapping straight at someone else's booking does nothing.
  await tap(stranger, `cancel_yes:${a1.id}`, glow);
  assert.match(body(last(stranger)), /could not find that appointment/);
  await tap(stranger, 'mine', glow); await type(stranger, '0766 000 001', glow);
  for (const guess of ['GB-9999', 'gb 0000']) {
    await type(stranger, guess, glow);
    assert.match(body(last(stranger)), /could not match that booking reference/);
  }
  await type(stranger, 'GB-1234', glow);
  assert.match(body(last(stranger)), /Please contact the salon/, 'three wrong tries and the search stops');
  assert.equal((await apptsOf(me)).length, 2);
  // The real client, writing from her sister's phone, with her booking reference.
  const sister = '254766000003';
  await tap(sister, 'mine', glow); await type(sister, '0766000001', glow);
  await type(sister, a1.ref.toLowerCase().replace('-', ' '), glow);
  assert.match(body(to(sister).at(-3)), /We found 2 upcoming appointments/);
  assert.deepEqual(ids(last(sister)).slice(0, 2).map((id) => id.split(':')[0]), ['resched', 'cancel']);
  await tap(sister, `cancel:${a1.id}`, glow);
  await tap(sister, 'keep', glow);
  assert.match(body(last(sister)), /stays as it is/);
  assert.equal((await apptsOf(me)).length, 2);
});

test('reschedule: same service and artist, old booking saved as Rescheduled, new booking reference', async () => {
  const me = '254766000001';
  const [a1] = await apptsOf(me); // Soft Glam with Grace, Wed 23 Dec 10:00
  const refsBefore = Number((await one(db, "SELECT value FROM counters WHERE name = 'booking_ref'")).value);
  await tap(me, `resched:${a1.id}`, glow);
  assert.match(body(last(me)), /Which new day would you like/);
  assert.ok(ids(last(me)).includes('others'), 'other makeup artists can be chosen too');
  assert.deepEqual(limitProblems(last(me).payload), []);
  await tap(me, `date:${W2.WED}`, glow);
  if (ids(last(me)).includes('part:m')) await tap(me, 'part:m', glow);
  // Only Grace's times: her own 10:00 is free for this move, Aisha's extra times are not mixed in.
  assert.deepEqual(ids(last(me)).filter((id) => id.startsWith('time:')), [540, 570, 600, 630, 660, 690].map((m) => `time:${m}`));
  await tap(me, 'time:630', glow); // half an hour later: overlaps her own old booking, which is fine
  assert.match(body(last(me)), /Please check your new time[\s\S]*Soft Glam Makeup[\s\S]*Grace[\s\S]*10:30 AM/);
  await tap(me, 'confirm', glow);
  assert.equal(last(me).kind, 'confirmation:moved');
  const old = await one(db, 'SELECT * FROM appointments WHERE id = $1', [a1.id]);
  const fresh = await one(db, 'SELECT * FROM appointments WHERE rescheduled_from = $1', [a1.id]);
  assert.equal(old.status, 'rescheduled');
  assert.equal(old.starts_at.toISOString(), a1.starts_at.toISOString());
  assert.deepEqual([fresh.status, fresh.ref, fresh.service_id, fresh.artist_id, fresh.starts_at.toISOString()],
    ['confirmed', `GB-${refsBefore + 1}`, a1.service_id, ga.Grace, '2026-12-23T07:30:00.000Z']);
  assert.match(body(last(me)), new RegExp(`Your new appointment is confirmed:[\\s\\S]*\\*Booking reference:\\* ${fresh.ref}[\\s\\S]*replaces your old booking ${a1.ref}[\\s\\S]*${POLICY.slice(0, 40)}`));
  assert.deepEqual(limitProblems(last(me).payload), []);
  assert.equal((await one(db, "SELECT count(*)::int AS n FROM reminders WHERE appointment_id = $1 AND status = 'pending'", [a1.id])).n, 0);
  assert.equal((await one(db, "SELECT count(*)::int AS n FROM reminders WHERE appointment_id = $1 AND status = 'pending'", [fresh.id])).n, 2);
  // The old booking is closed: it cannot be moved or cancelled again, and is not listed.
  await tap(me, `cancel_yes:${a1.id}`, glow);
  assert.match(body(last(me)), /could not find that appointment/);
  await tap(me, 'confirm', glow);
  assert.equal((await rows(db, 'SELECT id FROM appointments WHERE rescheduled_from = $1', [a1.id])).length, 1, 'a second tap on Confirm changes nothing');
  await tap(me, 'mine', glow); await tap(me, 'num_me', glow);
  assert.ok(to(me).slice(-2).some((m) => body(m).includes(fresh.ref)) && !to(me).slice(-3).some((m) => body(m).includes(`* ${a1.ref}\n`)));
  // A new time that is taken: nothing changes, the old booking stays Confirmed.
  const cid = await newClient('254766000009');
  await createAppointment(glow, { clientId: cid, serviceId: gs['Soft Glam Makeup'], artistId: ga.Grace, dateStr: W2.MON, minutes: 600 });
  await tap(me, `resched:${fresh.id}`, glow); await tap(me, `date:${W2.MON}`, glow);
  await tap(me, `slot:${W2.MON}:600`, glow);
  assert.match(body(last(me)), /just been taken/);
  assert.equal((await one(db, 'SELECT status FROM appointments WHERE id = $1', [fresh.id])).status, 'confirmed');
  await tap(me, 'abort', glow);
  assert.match(body(last(me)), /stays as it was/);
});

test('reschedule: when the same makeup artist is unavailable, other makeup artists are offered', async () => {
  const me = '254766000001';
  const lash = (await apptsOf(me)).find((a) => a.artist_id === ga.Aisha); // Lash Extensions with Aisha, Thu 24 Dec 11:00
  // She can ask for another artist herself.
  await tap(me, `resched:${lash.id}`, glow);
  await tap(me, 'others', glow);
  assert.match(body(last(me)), /These makeup artists are also available/);
  assert.deepEqual(ids(last(me)), [`art:${ga.Grace}`]);
  await tap(me, 'abort', glow);
  // Aisha goes on leave: she has no free day at all, so Grace is offered straight away.
  await db.query('UPDATE artists SET active = false WHERE id = $1', [ga.Aisha]);
  await tap(me, `resched:${lash.id}`, glow);
  assert.match(body(last(me)), /Aisha has no free days for this service at the moment\.[\s\S]*also available/);
  assert.deepEqual(ids(last(me)), [`art:${ga.Grace}`]);
  await tap(me, `art:${ga.Grace}`, glow);
  await tap(me, `date:${W2.TUE}`, glow);
  await tap(me, `slot:${W2.TUE}:540`, glow);
  assert.match(body(last(me)), /Lash Extensions[\s\S]*Grace[\s\S]*9:00 AM/);
  await tap(me, 'confirm', glow);
  const fresh = await one(db, 'SELECT * FROM appointments WHERE rescheduled_from = $1', [lash.id]);
  assert.deepEqual([fresh.artist_id, fresh.service_id, fresh.starts_at.toISOString()], [ga.Grace, lash.service_id, '2026-12-22T06:00:00.000Z']);
  assert.equal((await one(db, 'SELECT status FROM appointments WHERE id = $1', [lash.id])).status, 'rescheduled');
  await db.query('UPDATE artists SET active = true WHERE id = $1', [ga.Aisha]);
});

test('cancel: asks Yes or No, marks Cancelled, confirms, and frees the time at once', async () => {
  const me = '254766000001';
  const appt = (await apptsOf(me)).find((a) => a.starts_at.toISOString() === '2026-12-23T07:30:00.000Z'); // Soft Glam, Grace, Wed 10:30
  const q = { serviceId: gs['Soft Glam Makeup'], artistId: ga.Grace, dateStr: W2.WED };
  assert.ok(!mins(await availableSlots(db, glow, q)).includes(630));
  await tap(me, `cancel:${appt.id}`, glow);
  assert.match(body(last(me)), /^Are you sure you want to cancel this appointment\?\n/);
  assert.deepEqual(titles(last(me)), ['Yes', 'No']);
  await tap(me, 'keep', glow);
  assert.equal((await one(db, 'SELECT status FROM appointments WHERE id = $1', [appt.id])).status, 'confirmed', 'No keeps the appointment');
  await tap(me, `cancel:${appt.id}`, glow);
  await tap(me, `cancel_yes:${appt.id}`, glow);
  assert.equal(last(me).kind, 'confirmation:cancelled');
  assert.match(body(last(me)), new RegExp(`^Your appointment has been cancelled\\.[\\s\\S]*${appt.ref}[\\s\\S]*\\*Status:\\* Cancelled`));
  assert.deepEqual(limitProblems(last(me).payload), []);
  const done = await one(db, 'SELECT status, cancelled_by FROM appointments WHERE id = $1', [appt.id]);
  assert.deepEqual([done.status, done.cancelled_by], ['cancelled', 'client']);
  assert.equal((await one(db, "SELECT count(*)::int AS n FROM reminders WHERE appointment_id = $1 AND status = 'pending'", [appt.id])).n, 0);
  // The time is free again straight away: another client takes it.
  assert.ok(mins(await availableSlots(db, glow, q)).includes(630));
  const cid = await newClient('254766000010');
  const taken = await createAppointment(glow, { clientId: cid, ...q, minutes: 630 });
  assert.equal(taken.artist_name, 'Grace');
  await tap(me, `cancel_yes:${appt.id}`, glow);
  assert.match(body(last(me)), /could not find that appointment/);
});

test('policy: cancel and reschedule are open until 12 hours before the appointment', async () => {
  assert.equal(glow.change_notice_minutes, 720);
  const me = '254766000020';
  const appt = await bookFor(me, 'Eyebrow Shaping and Tinting', `art:${ga.Grace}`, W2.THU, 900); // Thu 24 Dec, 3:00 PM
  setNow(new Date(appt.starts_at.getTime() - 12 * 3600000 - 60000)); // 12 hours and 1 minute before
  await tap(me, 'mine', glow); await tap(me, 'num_me', glow);
  assert.deepEqual(titles(last(me)), ['Reschedule', 'Cancel', 'Back to main menu']);
  assert.ok(body(last(me)).endsWith(POLICY));
  setNow(new Date(appt.starts_at.getTime() - 12 * 3600000 + 60000)); // 11 hours 59 minutes before
  await tap(me, 'mine', glow); await tap(me, 'num_me', glow);
  assert.deepEqual(titles(last(me)), ['Back to main menu']);
  assert.ok(body(last(me)).includes(POLICY));
  for (const id of [`cancel:${appt.id}`, `cancel_yes:${appt.id}`, `resched:${appt.id}`]) {
    await tap(me, id, glow);
    assert.ok(body(last(me)).startsWith(POLICY), id);
  }
  assert.equal((await one(db, 'SELECT status FROM appointments WHERE id = $1', [appt.id])).status, 'confirmed');
  // The salon can still cancel or move it for her from the dashboard.
  await cancelAppointment(glow, appt.id, 'salon');
  setNow(START);
});

// ---------------------------------------------------------------------------
// Reminders: replies CONFIRM, RESCHEDULE, CANCEL
// ---------------------------------------------------------------------------
test('reminder replies: typed CONFIRM, RESCHEDULE and CANCEL work like the buttons', async () => {
  const me = '254777000001';
  const appt = await bookFor(me, 'Soft Glam Makeup', `art:${ga.Grace}`, '2026-12-28', 840); // Mon 28 Dec, 2:00 PM
  assert.deepEqual((await rows(db, 'SELECT kind, due_at FROM reminders WHERE appointment_id = $1 ORDER BY kind', [appt.id])).map((r) => [r.kind, r.due_at.toISOString()]),
    [['r1', '2026-12-27T11:00:00.000Z'], ['r2', '2026-12-28T05:00:00.000Z']]); // Sun 2:00 PM and Mon 8:00 AM EAT
  setNow(new Date(appt.starts_at.getTime() - 24 * 3600000 + 30000));
  await tick();
  const rem = last(me);
  assert.equal(rem.kind, 'reminder:template');
  assert.deepEqual(rem.payload.template.components[0].parameters.map((x) => x.text),
    ['Mary', 'Glow Beauty Studio', 'Soft Glam Makeup', 'Monday, 28 December 2026', '2:00 PM', 'Grace', appt.ref]);
  assert.equal(TEMPLATE_DEFS.glow_appointment_reminder.body.replace('{{1}}', '[Client First Name]').replace('{{2}}', 'Glow Beauty Studio')
    .replace('{{3}}', '[Service]').replace('{{4}}', '[Date]').replace('{{5}}', '[Time]').replace('{{6}}', '[Makeup Artist]').replace('{{7}}', '[Booking Reference]'),
    'Hi [Client First Name], this is a reminder for your appointment at Glow Beauty Studio.\n\nService: [Service]\nDate: [Date]\nTime: [Time]\nMakeup Artist: [Makeup Artist]\nBooking reference: [Booking Reference]\n\nPlease reply CONFIRM to confirm your appointment, RESCHEDULE to change it, or CANCEL to cancel.');

  await type(me, 'Confirm', glow);
  assert.equal(body(last(me)), 'Thank you, Mary. Your appointment is confirmed.');
  const c1 = await one(db, 'SELECT status, client_confirmed_at FROM appointments WHERE id = $1', [appt.id]);
  assert.ok(c1.status === 'confirmed' && c1.client_confirmed_at);
  assert.equal((await record(appt.ref)).status, 'Confirmed');

  await type(me, ' RESCHEDULE. ', glow);
  assert.match(body(last(me)), /Which new day would you like/);
  await tap(me, 'abort', glow);

  await type(me, 'cancel', glow);
  assert.match(body(last(me)), /^Are you sure you want to cancel this appointment\?/);
  assert.deepEqual(titles(last(me)), ['Yes', 'No']);
  await tap(me, 'keep', glow);
  assert.equal((await one(db, 'SELECT status FROM appointments WHERE id = $1', [appt.id])).status, 'confirmed');

  // The morning reminder at 8:00 AM is inside the 12 hours: CONFIRM works, changes go to the salon.
  setNow(new Date(zonedToUtc('2026-12-28', 8 * 60, 'Africa/Nairobi').getTime() + 30000));
  await tick(); await tick();
  assert.equal(to(me).filter((m) => m.kind === 'reminder:template').length, 2);
  await type(me, 'CONFIRM', glow);
  assert.equal(body(last(me)), 'Thank you, Mary. Your appointment is confirmed.');
  await type(me, 'CANCEL', glow);
  assert.ok(body(last(me)).startsWith(POLICY));
  await tap(me, `cancel_yes:${appt.id}`, glow);
  assert.equal((await one(db, 'SELECT status FROM appointments WHERE id = $1', [appt.id])).status, 'confirmed');

  // With no appointment, the words lead nowhere harmful.
  setNow(START);
  const nobody = '254777000002';
  for (const w of ['CONFIRM', 'CANCEL', 'RESCHEDULE']) {
    await type(nobody, w, glow);
    assert.match(body(last(nobody)), /could not find any upcoming appointments/);
  }
  // Two appointments and no reminder yet: she is shown both to choose from.
  const two = '254777000003';
  await bookFor(two, 'Eyebrow Shaping and Tinting', `art:${ga.Grace}`, '2026-12-29', 600);
  await bookFor(two, 'Eyebrow Shaping and Tinting', `art:${ga.Grace}`, '2026-12-30', 600);
  await type(two, 'CANCEL', glow);
  assert.match(body(to(two).at(-3)), /We found 2 upcoming appointments/);
  assert.equal((await apptsOf(two)).length, 2);
});

test('reminders: a booking made after a reminder time does not get that reminder; a moved booking gets fresh ones', async () => {
  const me = '254777000004';
  setNow(zonedToUtc('2026-12-30', 9 * 60, 'Africa/Nairobi')); // Wed 9:00 AM, after the 8:00 AM reminder time
  const today = await bookFor(me, 'Eyebrow Shaping and Tinting', `art:${ga.Grace}`, '2026-12-30', 900);
  assert.equal((await one(db, 'SELECT count(*)::int AS n FROM reminders WHERE appointment_id = $1', [today.id])).n, 0);
  const tomorrow = await bookFor(me, 'Eyebrow Shaping and Tinting', `art:${ga.Grace}`, '2026-12-31', 600); // 25 hours ahead
  assert.deepEqual((await rows(db, 'SELECT kind FROM reminders WHERE appointment_id = $1 ORDER BY kind', [tomorrow.id])).map((r) => r.kind), ['r1', 'r2']);
  setNow(new Date(tomorrow.starts_at.getTime() - 24 * 3600000 + 30000)); await tick();
  const fresh = await rescheduleAppointment(glow, tomorrow.id, { dateStr: '2026-12-31', minutes: 900, byOwner: true });
  setNow(new Date(zonedToUtc('2026-12-31', 8 * 60, 'Africa/Nairobi').getTime() + 30000)); await tick(); await tick();
  const sent = to(me).filter((m) => m.kind === 'reminder:template').map((m) => m.payload.template.components[0].parameters.at(-1).text);
  assert.deepEqual(sent, [tomorrow.ref, fresh.ref], 'the old booking gets no morning reminder; the new one does');
  setNow(START);
});

// ---------------------------------------------------------------------------
// The owner's morning report
// ---------------------------------------------------------------------------
test('morning report: 7:30 AM, every number right, in the owner\'s format', async () => {
  const OWNER = '254700999000', NBO = 'Africa/Nairobi', FRI8 = '2027-01-08', SAT9 = '2027-01-09';
  await db.query('UPDATE salons SET owner_whatsapp = $2 WHERE id = $1', [glow.id, OWNER]);
  const g = { ...glow, owner_whatsapp: OWNER };
  const at = (day, minutes) => setNow(zonedToUtc(day, minutes, NBO));
  const client = async (name, n) => (await one(db, 'INSERT INTO clients (salon_id, wa_id, name) VALUES ($1, $2, $3) RETURNING id', [glow.id, `2547880000${n}`, name])).id;
  const bookIt = async (name, n, service, artistName, minutes) =>
    createAppointment(glow, { clientId: await client(name, n), serviceId: gs[service], artistId: ga[artistName], dateStr: FRI8, minutes });
  const mine = () => to(OWNER).filter((m) => m.kind.startsWith('report:morning'));

  // Thursday, before the evening report: one booking, and one booked and cancelled.
  at('2027-01-07', 19 * 60);
  const fatuma = await bookIt('Fatuma Ali', 11, 'Full Glam Makeup', 'Grace', 600);
  await cancelAppointment(glow, (await bookIt('Early Bird', 12, 'Lash Extensions', 'Aisha', 840)).id, 'client');
  // Thursday night, after 8:00 PM: four new bookings, one of them cancelled again.
  at('2027-01-07', 21 * 60);
  const amina = await bookIt('Amina Yusuf', 13, 'Soft Glam Makeup', 'Grace', 900);
  const wanjiku = await bookIt('Wanjiku', 14, 'Lash Extensions', 'Aisha', 660);
  const njeri = await bookIt('Njeri Kamau', 15, 'Eyebrow Shaping and Tinting', 'Grace', 840);
  const zuri = await bookIt('Zuri', 16, 'Soft Glam Makeup', 'Aisha', 900);
  at('2027-01-07', 22 * 60);
  await cancelAppointment(glow, zuri.id, 'client');
  for (const a of [wanjiku, njeri]) await db.query('UPDATE appointments SET client_confirmed_at = $2 WHERE id = $1', [a.id, new Date()]);
  // A price change after booking does not change what was agreed.
  await db.query('UPDATE services SET price_kes = 9999 WHERE id = $1', [gs['Full Glam Makeup']]);

  at(FRI8, 7 * 60 + 29); await tick();
  assert.equal(mine().length, 0, 'nothing at 7:29 AM');
  at(FRI8, 7 * 60 + 30); await tick(); await tick();
  assert.equal(mine().length, 1, 'one report at 7:30 AM, even if the scheduler runs twice');
  const t = mine()[0];
  assert.equal(t.kind, 'report:morning:template');
  assert.equal(t.payload.template.name, 'glow_morning_report');
  assert.deepEqual(t.payload.template.components[0].parameters.map((x) => x.text), [
    'GLOW BEAUTY STUDIO', 'Friday, 8 January', '4', 'KES 18,000', '4', '1', '2',
    '10:00 AM — Full Glam Makeup — Fatuma — Makeup Artist: Grace', 'Grace — 3 appointments',
    'Fatuma — 10:00 AM — Not confirmed; Amina — 3:00 PM — Not confirmed']);
  // The template wording, filled in, reads exactly like the report.
  const EXPECTED = [
    'GOOD MORNING, GLOW BEAUTY STUDIO', '', 'Today: Friday, 8 January', '',
    'Appointments today: 4', 'Expected revenue: KES 18,000', 'New bookings since yesterday: 4', 'Cancellations: 1', 'Unconfirmed appointments: 2', '',
    'First appointment:', '10:00 AM — Full Glam Makeup — Fatuma — Makeup Artist: Grace', '',
    'Busiest makeup artist: Grace — 3 appointments', '',
    'Clients to follow up:', '- Fatuma — 10:00 AM — Not confirmed', '- Amina — 3:00 PM — Not confirmed'].join('\n');
  // One tap brings it as a normal message, with the follow-up list on separate lines.
  await tap(OWNER, `report:morning:${FRI8}`, g);
  assert.equal(body(last(OWNER)), EXPECTED);

  // Every client has confirmed; two artists equally busy.
  await type('254788000011', 'CONFIRM', glow);
  await db.query('UPDATE appointments SET client_confirmed_at = $2 WHERE id = $1', [amina.id, new Date()]);
  await cancelAppointment(glow, njeri.id, 'salon');
  let f = await morningFacts(glow, FRI8);
  assert.deepEqual([f.total, f.revenue, f.unconfirmed, f.followUp.length, f.busiest, f.cancelled],
    [3, 'KES 16,500', 0, 0, 'Grace — 2 appointments', 2]);
  await cancelAppointment(glow, amina.id, 'salon');
  f = await morningFacts(glow, FRI8);
  assert.equal(f.busiest, 'Grace and Aisha — 1 appointment each');
  await tap(OWNER, `report:morning:${FRI8}`, g);
  assert.match(body(last(OWNER)), /Clients to follow up:\nNone\. Every client has confirmed\.$/);
  assert.ok(fatuma.id);

  // Saturday: nothing booked. More than 24 hours since she last wrote, so the template is used.
  at(SAT9, 7 * 60 + 31); await tick(); await tick();
  assert.equal(mine().length, 4);
  const e = last(OWNER);
  assert.equal(e.payload.template.name, 'glow_morning_report_empty');
  assert.deepEqual(e.payload.template.components[0].parameters.map((x) => x.text), ['GLOW BEAUTY STUDIO', 'Saturday, 9 January']);
  assert.deepEqual(e.payload.template.components.filter((x) => x.type === 'button').map((x) => x.parameters[0].payload), ['daylist:2027-01-10', 'services']);
  assert.equal(TEMPLATE_DEFS.glow_morning_report_empty.body.replace('{{1}}', 'GLOW BEAUTY STUDIO').replace('{{2}}', 'Friday, 27 November'),
    'GOOD MORNING, GLOW BEAUTY STUDIO\n\nToday: Friday, 27 November\n\nYou have no appointments booked for today.\n\nWould you like to view tomorrow’s bookings or update your services?');
  // Inside the 24 hours it is a normal message with the same words and two buttons.
  await tap(OWNER, `report:morning:${SAT9}`, g);
  assert.equal(body(last(OWNER)), 'GOOD MORNING, GLOW BEAUTY STUDIO\n\nToday: Saturday, 9 January\n\nYou have no appointments booked for today.\n\nWould you like to view tomorrow’s bookings or update your services?');
  assert.deepEqual(titles(last(OWNER)), ['Tomorrow’s bookings', 'Update services']);
  assert.deepEqual(limitProblems(last(OWNER).payload), []);
  await tap(OWNER, 'daylist:2027-01-10', g);
  assert.equal(body(last(OWNER)), 'Bookings for Sunday, 10 January\n\nThere are no bookings for this day yet.');
  await tap(OWNER, `daylist:${FRI8}`, g);
  assert.match(body(last(OWNER)), /^Bookings for Friday, 8 January\n\nAppointments: 2\n\n- 10:00 AM — Full Glam Makeup — Fatuma — Makeup Artist: Grace\n- 11:00 AM — Lash Extensions — Wanjiku — Makeup Artist: Aisha$/);
  await tap(OWNER, 'services', g);
  assert.match(body(last(OWNER)), /dashboard, under Services/);

  // A long follow-up list still fits in the template.
  const many = { facts: { ...f, total: 12, followUp: Array.from({ length: 12 }, (_, i) => `Client${i} — 10:00 AM — Not confirmed`) }, empty: false };
  const { morningTemplate } = await import('../src/copy.js');
  const longOne = morningTemplate(glow, many, FRI8).template.components[0].parameters.at(-1).text;
  assert.ok(longOne.length <= 300 && /; and \d+ more$/.test(longOne), longOne);

  await db.query("UPDATE services SET price_kes = 8000 WHERE id = $1", [gs['Full Glam Makeup']]);
  await db.query("UPDATE salons SET owner_whatsapp = '' WHERE id = $1", [glow.id]);
  setNow(START);
});

// ---------------------------------------------------------------------------
// The owner's evening report
// ---------------------------------------------------------------------------
test('evening report: 8:00 PM, every number right, in the owner\'s format', async () => {
  const OWNER = '254700999000', NBO = 'Africa/Nairobi', TUE = '2027-01-12', WED = '2027-01-13', THU = '2027-01-14';
  await db.query('UPDATE salons SET owner_whatsapp = $2 WHERE id = $1', [glow.id, OWNER]);
  const g = { ...glow, owner_whatsapp: OWNER };
  const at = (day, minutes) => setNow(zonedToUtc(day, minutes, NBO));
  const bookIt = async (name, n, service, artistName, dateStr, minutes, people) => {
    const c = await one(db, 'INSERT INTO clients (salon_id, wa_id, name) VALUES ($1, $2, $3) RETURNING id', [glow.id, `2547890000${n}`, name]);
    return createAppointment(glow, { clientId: c.id, serviceId: gs[service], artistId: ga[artistName], dateStr, minutes, people });
  };
  const mine = () => to(OWNER).filter((m) => m.kind.startsWith('report:evening'));
  const status = async (a) => (await one(db, 'SELECT status FROM appointments WHERE id = $1', [a.id])).status;

  at('2027-01-11', 9 * 60);
  // Tuesday: Grace has three, Aisha has three.
  const g1 = await bookIt('Wanjiru', 11, 'Full Glam Makeup', 'Grace', TUE, 540);          // 8,000 completed
  const g2 = await bookIt('Fatuma Ali', 12, 'Full Glam Makeup', 'Grace', TUE, 840);       // no-show
  const g3 = await bookIt('Njeri', 13, 'Eyebrow Shaping and Tinting', 'Grace', TUE, 1020); // 1,500 not marked: counts as completed
  const a1 = await bookIt('Achieng', 14, 'Full Glam Makeup', 'Aisha', TUE, 600);          // 8,000 completed
  const a2 = await bookIt('Amina Yusuf', 15, 'Soft Glam Makeup', 'Aisha', TUE, 840);      // cancelled
  const a3 = await bookIt('Moved Client', 16, 'Lash Extensions', 'Aisha', TUE, 960);      // rescheduled to Thursday: not in today's numbers
  // Wednesday: two bookings, one of them for 2 bridesmaids.
  await bookIt('Bride Party', 17, 'Bridesmaids Makeup', 'Grace', WED, 600, 2);            // 8,000
  await bookIt('Zawadi', 18, 'Soft Glam Makeup', 'Aisha', WED, 600);                      // 5,000
  await cancelAppointment(glow, (await bookIt('Gone', 19, 'Soft Glam Makeup', 'Aisha', WED, 900)).id, 'client');
  await cancelAppointment(glow, a2.id, 'client');
  await rescheduleAppointment(glow, a3.id, { dateStr: THU, minutes: 600, byOwner: true });
  at(TUE, 19 * 60 + 30);
  for (const [a, s] of [[g1, 'completed'], [a1, 'completed'], [g2, 'no_show']]) await db.query('UPDATE appointments SET status = $2 WHERE id = $1', [a.id, s]);

  at(TUE, 19 * 60 + 59); await tick();
  assert.equal(mine().length, 0, 'nothing at 7:59 PM');
  assert.equal(await status(g3), 'confirmed');
  at(TUE, 20 * 60); await tick(); await tick();
  assert.equal(mine().length, 1, 'one report at 8:00 PM, even if the scheduler runs twice');
  assert.equal(await status(g3), 'completed', 'an ended appointment that was not marked becomes Completed');
  const t = mine()[0];
  assert.equal(t.kind, 'report:evening:template');
  assert.equal(t.payload.template.name, 'glow_evening_summary');
  assert.deepEqual(t.payload.template.components[0].parameters.map((x) => x.text), [
    'GLOW BEAUTY STUDIO', 'Tuesday, 12 January', '3', '1', '1', 'KES 17,500',
    'Full Glam Makeup — 2 bookings', 'Grace — 2 appointments', '2 appointments', 'KES 13,000',
    'Fatuma — Full Glam Makeup — did not attend; Amina — Soft Glam Makeup — cancelled']);
  await tap(OWNER, `report:evening:${TUE}`, g);
  assert.equal(body(last(OWNER)), [
    'EVENING SUMMARY — GLOW BEAUTY STUDIO', '', 'Tuesday, 12 January', '',
    'Completed appointments: 3', 'Cancelled appointments: 1', 'No-shows: 1', 'Revenue booked today: KES 17,500', '',
    'Top service: Full Glam Makeup — 2 bookings', 'Best-performing makeup artist: Grace — 2 appointments', '',
    'Tomorrow: 2 appointments', 'Expected revenue: KES 13,000', '',
    'Clients to follow up:', '- Fatuma — Full Glam Makeup — did not attend', '- Amina — Soft Glam Makeup — cancelled'].join('\n'));
  assert.equal(TEMPLATE_DEFS.glow_evening_summary.body.split('\n\nTap the button')[0]
    .replace(/\{\{(\d+)\}\}/g, (m, i) => ['GLOW BEAUTY STUDIO', 'Tuesday, 12 January', 3, 1, 1, 'KES 17,500', 'Full Glam Makeup — 2 bookings', 'Grace — 2 appointments', '2 appointments', 'KES 13,000', 'X'][i - 1]),
    body(last(OWNER)).split('\n- ')[0] + '\nX');

  // The salon corrects one to No-show afterwards: the numbers follow.
  await db.query("UPDATE appointments SET status = 'no_show' WHERE id = $1", [g3.id]);
  let f = await eveningFacts(glow, TUE);
  assert.deepEqual([f.completed, f.noShow, f.revenue, f.bestArtist, f.followUp.length], [2, 2, 'KES 16,000', 'Grace and Aisha — 1 appointment each', 3]);

  // Thursday has one booking (the rescheduled one). Friday has none.
  at(THU, 20 * 60); await tick();
  f = await eveningFacts(glow, THU);
  assert.deepEqual([f.completed, f.cancelled, f.noShow, f.revenue, f.topService, f.tomorrow, f.tomorrowRevenue],
    [1, 0, 0, 'KES 3,500', 'Lash Extensions — 1 booking', '0 appointments', 'KES 0']);
  await tap(OWNER, `report:evening:${THU}`, g);
  assert.match(body(last(OWNER)), /Clients to follow up:\nNone\.$/);

  // A day with no appointments at all.
  const FRI = '2027-01-15';
  await bookIt('Saturday Client', 20, 'Soft Glam Makeup', 'Grace', '2027-01-16', 600);
  at(FRI, 23 * 60);
  await tap(OWNER, `report:evening:${FRI}`, g);
  const EMPTY = 'EVENING SUMMARY — GLOW BEAUTY STUDIO\n\nFriday, 15 January\n\nNo appointments were completed today.\n\nTomorrow: 1 appointment\nExpected revenue: KES 5,000';
  assert.equal(body(last(OWNER)), EMPTY);
  // More than 24 hours later with no message from her, it would go as the template.
  const { eveningTemplate } = await import('../src/copy.js');
  const { buildReport } = await import('../src/reports.js');
  const tpl = eveningTemplate(g, await buildReport(g, 'evening', FRI), FRI).template;
  assert.equal(tpl.name, 'glow_evening_summary_empty');
  assert.deepEqual(tpl.components[0].parameters.map((x) => x.text), ['GLOW BEAUTY STUDIO', 'Friday, 15 January', '1 appointment', 'KES 5,000']);
  assert.deepEqual(tpl.components[1].parameters[0].payload, 'daylist:2027-01-16');
  assert.ok(TEMPLATE_DEFS.glow_evening_summary_empty.body.replace('{{1}}', 'GLOW BEAUTY STUDIO').replace('{{2}}', 'Friday, 15 January')
    .replace('{{3}}', '1 appointment').replace('{{4}}', 'KES 5,000').startsWith(EMPTY + '\n\n'));

  await db.query("UPDATE salons SET owner_whatsapp = '' WHERE id = $1", [glow.id]);
  setNow(START);
});

// ---------------------------------------------------------------------------
// The owner's admin area (the dashboard), used the way the browser uses it
// ---------------------------------------------------------------------------
test('admin area: the 17 owner tasks work, and one salon never sees another', async () => {
  const { createApp } = await import('../src/server.js');
  const server = createApp().listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = async (email, password) => {
    const res = await fetch(`${base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return async (method, path, body) => {
      const r = await fetch(base + path, { method, headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, json: await r.json().catch(() => null) };
    };
  };
  try {
    setNow(START); // Tuesday 1 December 2026, 9:00 AM
    const TODAY = '2026-12-01', TOMORROW = '2026-12-02', FRI = '2026-12-04', NEXT = '2026-12-15';
    await createSalon({ name: 'Admin Test Salon', email: 'admin@example.test', password: 'admin-password', hours: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' })) });
    const me = await login('admin@example.test', 'admin-password');
    const ok = async (method, path, body) => { const r = await me(method, path, body); assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(r.json)}`); return r.json; };
    assert.equal((await fetch(`${base}/appointments?date=${TODAY}`)).status, 401, 'nothing without a login');

    // 10, 11, 12: add a service, change its price and how long it takes, remove one.
    const glam = await ok('POST', '/services', { name: 'Glam', duration_minutes: 60, price_kes: 5000, active: true });
    const extra = await ok('POST', '/services', { name: 'Extra', duration_minutes: 30, price_kes: 1000, active: true });
    await ok('PUT', `/services/${glam.id}`, { name: 'Glam', duration_minutes: 90, price_kes: 6000, active: true });
    await ok('DELETE', `/services/${extra.id}`);
    assert.deepEqual((await ok('GET', '/services')).map((x) => [x.name, x.duration_minutes, x.price_kes]), [['Glam', 90, 6000]]);
    // 13, 14: add two makeup artists, remove one, set working hours for the other.
    const rose = await ok('POST', '/artists', { name: 'Rose', role: 'Makeup Artist', active: true, service_ids: [glam.id] });
    const temp = await ok('POST', '/artists', { name: 'Temp', active: true, service_ids: [glam.id] });
    await ok('DELETE', `/artists/${temp.id}`);
    assert.deepEqual((await ok('GET', '/artists')).map((x) => x.name), ['Rose']);
    await ok('PUT', '/hours', { artist_id: rose.id, follow_salon: false, days: [2, 3, 4, 5].map((weekday) => ({ weekday, opens: '10:00', closes: '17:00', break_start: '13:00', break_end: '14:00' })) });
    // 15: salon opening hours.
    await ok('PUT', '/hours', { artist_id: 'salon', days: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opens: '09:00', closes: '19:00' })) });
    const slots = (date) => ok('GET', `/slots?date=${date}&service_id=${glam.id}&artist_id=${rose.id}&people=1`);
    assert.equal((await slots(TOMORROW))[0].label, '10:00 AM', 'her own hours are used');
    // 16: block a date (public holiday for the salon, leave for one artist).
    assert.ok((await slots(FRI)).length > 0);
    const holiday = await ok('POST', '/closed-dates', { day: FRI, artist_id: 'salon', reason: 'Public holiday' });
    assert.equal((await slots(FRI)).length, 0, 'a blocked date offers no times');
    await ok('DELETE', `/closed-dates/${holiday.id}`);
    await ok('POST', '/closed-dates', { day: FRI, artist_id: rose.id, reason: 'Leave' });
    assert.equal((await slots(FRI)).length, 0, 'an artist on leave offers no times');

    // 5: add appointments by hand.
    const add = async (name, phone, date, minutes) => (await ok('POST', '/appointments', { client_name: name, client_phone: phone, service_id: glam.id, artist_id: rose.id, date, minutes, notify: false })).appointment;
    const amina = await add('Amina Yusuf', '0712 555 001', TODAY, 660);
    const fatuma = await add('Fatuma Ali', '0712 555 002', TODAY, 900);
    const wanja = await add('Wanja', '0712 555 003', TOMORROW, 600);
    const later = await add('Amina Yusuf', '0712 555 001', NEXT, 600);
    assert.match(amina.ref, /^GB-\d+$/);
    assert.equal((await me('POST', '/appointments', { client_name: 'X', client_phone: '0712 555 009', service_id: glam.id, artist_id: rose.id, date: TODAY, minutes: 690, notify: false })).status, 409, 'no double booking from the dashboard either');
    // 1, 2, 3: today, tomorrow, all upcoming.
    const names = (list) => list.map((x) => x.client);
    assert.deepEqual(names(await ok('GET', `/appointments?date=${TODAY}`)), ['Amina Yusuf', 'Fatuma Ali']);
    assert.deepEqual(names(await ok('GET', `/appointments?date=${TOMORROW}`)), ['Wanja']);
    assert.deepEqual(names(await ok('GET', '/appointments?view=upcoming')), ['Amina Yusuf', 'Fatuma Ali', 'Wanja', 'Amina Yusuf']);
    // 4: find a client by name or by WhatsApp number, typed any way.
    const found = async (q) => (await ok('GET', `/appointments?search=${encodeURIComponent(q)}`)).map((x) => `${x.client} ${x.date}`);
    assert.deepEqual(await found('amina'), [`Amina Yusuf ${TODAY}`, `Amina Yusuf ${NEXT}`]);
    for (const q of ['0712 555 002', '+254 712 555002', '555002', '254712555002']) assert.deepEqual(await found(q), [`Fatuma Ali ${TODAY}`], q);
    assert.deepEqual(await found('nobody'), []);
    assert.deepEqual(await found('%'), [], 'a % sign is just a letter');

    // 6, 7: cancel and reschedule.
    await ok('POST', `/appointments/${later.id}/cancel`, { notify: false });
    const moved = (await ok('POST', `/appointments/${wanja.id}/reschedule`, { date: TOMORROW, minutes: 840, notify: false })).appointment;
    assert.equal(moved.time, '2:00 PM');
    assert.notEqual(moved.ref, wanja.ref);
    // 8, 9: completed and no-show.
    setNow(zonedToUtc(TODAY, 17 * 60, 'Africa/Nairobi'));
    await ok('POST', `/appointments/${amina.id}/status`, { status: 'completed' });
    await ok('POST', `/appointments/${fatuma.id}/status`, { status: 'no_show' });
    assert.deepEqual((await ok('GET', `/appointments?date=${TODAY}`)).map((x) => x.status), ['completed', 'no_show']);
    assert.deepEqual(names(await ok('GET', '/appointments?view=upcoming')), ['Wanja']);

    // 17: statistics for the day, the week and the month.
    const pick = (x) => [x.first, x.last, x.appointments, x.completed, x.coming, x.cancelled, x.no_shows, x.value_completed_kes, x.value_coming_kes, x.clients, x.bookings_made];
    assert.deepEqual(pick(await ok('GET', `/stats?period=day&date=${TODAY}`)), [TODAY, TODAY, 1, 1, 0, 0, 1, 6000, 0, 1, 4]);
    const week = await ok('GET', `/stats?period=week&date=${FRI}`);
    assert.deepEqual(pick(week), ['2026-11-30', '2026-12-06', 2, 1, 1, 0, 1, 6000, 6000, 2, 4]);
    assert.deepEqual(week.services, [{ name: 'Glam', appointments: 2, value_kes: 12000 }]);
    assert.deepEqual(week.artists, [{ name: 'Rose', appointments: 2, value_kes: 12000 }]);
    assert.deepEqual(pick(await ok('GET', `/stats?period=month&date=${TODAY}`)), ['2026-12-01', '2026-12-31', 2, 1, 1, 1, 1, 6000, 6000, 2, 4]);
    assert.deepEqual(pick(await ok('GET', '/stats?period=month&date=2027-02-10')).slice(0, 3), ['2027-02-01', '2027-02-28', 0]);

    // Another salon's owner sees none of this and cannot touch it.
    const other = await login('two@example.test', 'another-password');
    for (const path of [`/appointments?date=${TODAY}`, '/appointments?view=upcoming', '/appointments?search=amina', '/appointments?search=555', '/closed-dates']) {
      assert.deepEqual((await other('GET', path)).json, [], path);
    }
    assert.ok(!(await other('GET', '/services')).json.some((x) => x.name === 'Glam'));
    assert.ok(!(await other('GET', '/artists')).json.some((x) => x.name === 'Rose'));
    assert.equal((await other('GET', `/stats?period=month&date=${TODAY}`)).json.appointments, 0);
    assert.notEqual((await other('POST', `/appointments/${moved.id}/cancel`, { notify: false })).status, 200);
    assert.notEqual((await other('POST', `/appointments/${moved.id}/reschedule`, { date: TOMORROW, minutes: 600, notify: false })).status, 200);
    await other('POST', `/appointments/${moved.id}/status`, { status: 'no_show' });
    await other('PUT', `/services/${glam.id}`, { name: 'Hacked', duration_minutes: 5, price_kes: 1, active: true });
    await other('DELETE', `/artists/${rose.id}`);
    assert.notEqual((await other('POST', '/appointments', { client_name: 'X', client_phone: '0712 555 010', service_id: glam.id, artist_id: rose.id, date: NEXT, minutes: 600, notify: false })).status, 200);
    assert.deepEqual((await ok('GET', '/services')).map((x) => [x.name, x.price_kes]), [['Glam', 6000]]);
    assert.deepEqual((await ok('GET', '/artists')).map((x) => x.name), ['Rose']);
    assert.deepEqual((await ok('GET', '/appointments?view=upcoming')).map((x) => [x.client, x.status]), [['Wanja', 'confirmed']]);
    const csv = await (await fetch(`${base}/bookings.csv`, { headers: { Cookie: 'x=1' } })).status;
    assert.equal(csv, 401);
  } finally {
    server.close(); server.closeAllConnections?.();
    setNow(START);
  }
});

// ---------------------------------------------------------------------------
// Many salons: onboarding, and a wall between one salon and the next
// ---------------------------------------------------------------------------
const week = (from, to, opens, closes) => Array.from({ length: to - from + 1 }, (_, i) => ({ weekday: from + i, opens, closes }));
const salonForm = (over = {}) => ({
  name: 'Salon A', ownerName: 'Akinyi', ownerWhatsapp: '0733 100 001', location: 'Westlands, Nairobi',
  bookingWhatsapp: '0733 200 001', phoneNumberId: '111111111111111', email: 'a@onboard.test',
  hours: week(1, 6, '09:00', '18:00'),
  services: [{ name: 'Soft Glam', minutes: 60, price: 4000 }, { name: 'Bridal Party', minutes: 60, price: 3000, perPerson: true }],
  artists: [{ name: 'Atieno', role: 'Senior Makeup Artist' }, { name: 'Adhiambo', services: ['Soft Glam'] }],
  ...over,
});

test('onboarding: a new salon is saved complete, and a mistake saves nothing', async () => {
  setNow(START);
  const before = (await one(db, 'SELECT count(*)::int AS n FROM salons')).n;
  const bad = (over, re) => assert.rejects(onboardSalon(salonForm(over)), (e) => e instanceof OnboardingError && re.test(e.message));
  await bad({ name: ' ' }, /salon name/);
  await bad({ ownerName: '' }, /owner’s name/);
  await bad({ ownerWhatsapp: '12' }, /owner’s WhatsApp number/);
  await bad({ location: '' }, /location/);
  await bad({ bookingWhatsapp: 'abc' }, /WhatsApp Business number/);
  await bad({ bookingWhatsapp: '+254 733 100 001' }, /must be different/);
  await bad({ hours: [] }, /at least one day/);
  await bad({ hours: [{ weekday: 1, opens: '18:00', closes: '09:00' }] }, /Monday the closing time/);
  await bad({ services: [] }, /at least one service/);
  await bad({ services: [{ name: 'Glam', minutes: 60 }] }, /price in KES/);
  await bad({ services: [{ name: 'Glam', minutes: 60, price: 1 }, { name: 'glam', minutes: 30, price: 1 }] }, /same name/);
  await bad({ artists: [] }, /at least one makeup artist/);
  await bad({ artists: [{ name: 'Atieno', services: ['Nails'] }] }, /not one of this salon’s services/);
  await bad({ email: 'two@example.test' }, /already used by another salon/);
  await bad({ phoneNumberId: 'PHONE' }, /number only/);
  assert.equal((await one(db, 'SELECT count(*)::int AS n FROM salons')).n, before, 'nothing was saved by a refused form');

  const a = await onboardSalon(salonForm());
  assert.equal(a.password.length >= 8, true, 'a password is made when none is given');
  const s = await one(db, 'SELECT * FROM salons WHERE id = $1', [a.salon.id]);
  assert.deepEqual([s.name, s.owner_name, s.owner_whatsapp, s.address, s.booking_whatsapp, s.contact_phone, s.wa_phone_number_id, s.timezone],
    ['Salon A', 'Akinyi', '254733100001', 'Westlands, Nairobi', '254733200001', '+254733200001', '111111111111111', 'Africa/Nairobi']);
  assert.deepEqual((await rows(db, 'SELECT name, duration_minutes, price_kes, per_person FROM services WHERE salon_id = $1 ORDER BY sort_order', [s.id]))
    .map((x) => [x.name, x.duration_minutes, x.price_kes, x.per_person]), [['Soft Glam', 60, 4000, false], ['Bridal Party', 60, 3000, true]]);
  assert.deepEqual((await rows(db,
    `SELECT a.name, a.role, (SELECT string_agg(sv.name, ',' ORDER BY sv.sort_order) FROM artist_services x JOIN services sv ON sv.id = x.service_id WHERE x.artist_id = a.id) AS does
       FROM artists a WHERE a.salon_id = $1 ORDER BY a.sort_order`, [s.id])).map((x) => [x.name, x.role, x.does]),
  [['Atieno', 'Senior Makeup Artist', 'Soft Glam,Bridal Party'], ['Adhiambo', '', 'Soft Glam']]);
  assert.deepEqual((await rows(db, 'SELECT weekday FROM working_hours WHERE salon_id = $1 AND artist_id IS NULL ORDER BY weekday', [s.id])).map((x) => x.weekday), [1, 2, 3, 4, 5, 6]);

  // No two salons can share a WhatsApp number.
  await bad({ email: 'b@onboard.test', phoneNumberId: '222222222222222' }, /already belongs to another salon/);
  await bad({ email: 'b@onboard.test', bookingWhatsapp: '0733 200 002' }, /Phone number ID already belongs/);
  await assert.rejects(db.query('UPDATE salons SET booking_whatsapp = $1 WHERE id = $2', ['254733200001', salon.id]), 'the database refuses it too');
});

test('many salons: a client of Salon A never sees Salon B, even with the same phone and forged taps', async () => {
  setNow(START);
  const A = await one(db, "SELECT * FROM salons WHERE name = 'Salon A'");
  const B = (await onboardSalon(salonForm({
    name: 'Salon B', ownerName: 'Brenda', ownerWhatsapp: '0733 100 002', location: 'Karen, Nairobi', bookingWhatsapp: '0733 200 002',
    phoneNumberId: '222222222222222', email: 'b@onboard.test', hours: week(1, 6, '10:00', '16:00'),
    services: [{ name: 'Bridal Glam', minutes: 120, price: 20000 }], artists: [{ name: 'Beatrice' }],
  }))).salon;
  const idOf = async (table, sal, name) => (await one(db, `SELECT id FROM ${table} WHERE salon_id = $1 AND name = $2`, [sal.id, name])).id;
  const aSvc = await idOf('services', A, 'Soft Glam'), aArt = await idOf('artists', A, 'Atieno');
  const bSvc = await idOf('services', B, 'Bridal Glam'), bArt = await idOf('artists', B, 'Beatrice');
  const me = '254744000001';
  const said = (from) => mockOutbox.length;
  const since = (mark) => mockOutbox.slice(mark).filter((m) => m.to === me);
  const allText = (list) => JSON.stringify(list.map((m) => m.payload));

  // She books at Salon A.
  await tap(me, 'book', A);
  assert.deepEqual(ids(last(me)).filter((x) => x.startsWith('svc:')), [`svc:${aSvc}`, `svc:${await idOf('services', A, 'Bridal Party')}`]);
  await tap(me, `svc:${aSvc}`, A);
  assert.ok(ids(last(me)).includes(`art:${aArt}`) && !ids(last(me)).includes(`art:${bArt}`), 'only Salon A staff');
  await tap(me, `art:${aArt}`, A);
  await tap(me, `date:${DAY}`, A);
  await tap(me, 'time:600', A);
  if (/What name/.test(body(last(me)))) await tap(me, 'name_ok', A);
  await tap(me, 'confirm', A);
  const appt = await one(db, 'SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.wa_id = $1 AND a.salon_id = $2', [me, A.id]);
  assert.ok(appt, 'booked at Salon A');

  // The same phone now writes to Salon B: a fresh start, with nothing of Salon A.
  const mark = said();
  await type(me, 'Hi', B);
  await tap(me, 'book', B);
  assert.deepEqual(ids(last(me)).filter((x) => x.startsWith('svc:')), [`svc:${bSvc}`]);
  await tap(me, `svc:${aSvc}`, B);                       // forged: Salon A's service
  assert.deepEqual(ids(last(me)).filter((x) => x.startsWith('svc:')), [`svc:${bSvc}`]);
  await tap(me, `svc:${bSvc}`, B);
  await tap(me, `art:${aArt}`, B);                       // forged: Salon A's makeup artist
  assert.ok(!ids(last(me)).some((x) => x.startsWith('date:')), 'a forged makeup artist does not move the booking on');
  await tap(me, 'mine', B);
  await tap(me, 'num_me', B);
  assert.match(body(last(me)), /could not find any upcoming appointments/);
  await tap(me, 'mine', B);
  await type(me, '0733 999 888', B);                     // another number, then Salon A's booking reference
  await type(me, appt.ref, B);
  assert.doesNotMatch(body(last(me)), /Soft Glam|Atieno/);
  for (const forged of [`appt:${appt.id}`, `cancel:${appt.id}`, `cancel_yes:${appt.id}`, `resched:${appt.id}`, `rem_ok:${appt.id}`]) await tap(me, forged, B);
  const seen = allText(since(mark));
  for (const word of ['Soft Glam', 'Bridal Party', 'Atieno', 'Adhiambo', 'Salon A', 'Westlands', appt.ref, '254733200001']) assert.ok(!seen.includes(word), `Salon B showed "${word}"`);
  const still = await one(db, 'SELECT status, starts_at, client_confirmed_at FROM appointments WHERE id = $1', [appt.id]);
  assert.deepEqual([still.status, still.starts_at.toISOString(), still.client_confirmed_at], ['confirmed', appt.starts_at.toISOString(), null], 'Salon A\'s appointment is untouched');

  // Clients are kept per salon: one phone number, two separate client cards.
  const cards = await rows(db, 'SELECT salon_id FROM clients WHERE wa_id = $1 ORDER BY salon_id', [me]);
  assert.deepEqual(cards.map((c) => c.salon_id), [A.id, B.id]);
  // Availability: Salon A's booking does not take time away from Salon B, and the hours are each salon's own.
  const bSlots = mins(await availableSlots(db, B, { serviceId: bSvc, dateStr: DAY, artistId: null }));
  assert.equal(bSlots[0], 600);
  assert.ok(bSlots.every((m) => m >= 600 && m + 120 <= 960));
  assert.ok(!mins(await availableSlots(db, A, { serviceId: aSvc, dateStr: DAY, artistId: aArt })).includes(600));
  assert.deepEqual(await availableSlots(db, B, { serviceId: aSvc, dateStr: DAY, artistId: null }), [], 'Salon B cannot offer Salon A\'s service');
  // Reports are each salon's own.
  assert.equal((await morningFacts(A, DAY)).total ?? (await morningFacts(A, DAY)).appointments, 1);
  assert.equal((await morningFacts(B, DAY)).total ?? (await morningFacts(B, DAY)).appointments, 0);
  // The database itself refuses to mix salons.
  const bClient = (await one(db, 'SELECT id FROM clients WHERE wa_id = $1 AND salon_id = $2', [me, B.id])).id;
  const at = zonedToUtc(DAY, 840, TZ), end = zonedToUtc(DAY, 900, TZ);
  const ins = (salonId, clientId, serviceId, artistId) => db.query(
    `INSERT INTO appointments (salon_id, ref, client_id, service_id, artist_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [salonId, `GB-X${++n}`, clientId, serviceId, artistId, at, end]);
  await assert.rejects(ins(B.id, bClient, aSvc, bArt));
  await assert.rejects(ins(B.id, bClient, bSvc, aArt));
  await assert.rejects(ins(B.id, appt.client_id, bSvc, bArt));
  await assert.rejects(db.query('INSERT INTO artist_services (artist_id, service_id) VALUES ($1, $2)', [bArt, aSvc]));

  // Each WhatsApp number leads to its own salon, and to no salon when it is not known or switched off.
  const find = (pid) => one(db, 'SELECT name FROM salons WHERE wa_phone_number_id = $1 AND active', [pid]);
  assert.equal((await find('111111111111111')).name, 'Salon A');
  assert.equal((await find('222222222222222')).name, 'Salon B');
  assert.equal(await find('999'), null);
});

test('onboarding page: needs its own password, adds and connects a salon, and shows no client data', async () => {
  const { createApp } = await import('../src/server.js');
  const server = createApp().listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (cookie, method, path, body) => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  const old = config.platformPassword;
  try {
    config.platformPassword = '';
    assert.equal((await call('', 'POST', '/platform/login', { password: '' })).status, 401, 'no password set = nobody gets in');
    config.platformPassword = 'platform-test-password';
    assert.equal((await call('', 'GET', '/platform/salons')).status, 401);
    assert.equal((await call('', 'POST', '/platform/salons', { name: 'X' })).status, 401);
    assert.equal((await call('', 'POST', '/platform/login', { password: 'wrong' })).status, 401);
    // A salon owner's login does not open the onboarding page.
    const owner = await call('', 'POST', '/login', { email: 'a@onboard.test', password: 'x' });
    assert.equal(owner.status, 401);
    const ownerOk = await call('', 'POST', '/login', { email: 'two@example.test', password: 'another-password' });
    assert.equal((await call(ownerOk.cookie, 'GET', '/platform/salons')).status, 401);
    const me = (await call('', 'POST', '/platform/login', { password: 'platform-test-password' })).cookie;
    assert.ok(me.startsWith('gb_platform='));
    assert.equal((await call(me, 'GET', '/appointments?view=upcoming')).status, 401, 'the onboarding login does not open a salon dashboard');

    const form = {
      name: 'Salon C', owner_name: 'Carol', owner_whatsapp: '0733 100 003', location: 'Lavington, Nairobi', booking_whatsapp: '0733 200 003',
      login_email: 'c@onboard.test', hours: week(2, 6, '09:00', '17:00'),
      services: [{ name: 'Glam C', minutes: 45, price: 2500 }], artists: [{ name: 'Cynthia', role: 'Makeup Artist', services: [] }],
    };
    const dup = await call(me, 'POST', '/platform/salons', { ...form, booking_whatsapp: '0733 200 001' });
    assert.equal(dup.status, 400); assert.match(dup.json.error, /already belongs to another salon/);
    const made = await call(me, 'POST', '/platform/salons', form);
    assert.equal(made.status, 200, JSON.stringify(made.json));
    assert.deepEqual([made.json.salon.name, made.json.salon.services, made.json.salon.artists, made.json.salon.connected, made.json.login_email],
      ['Salon C', 1, 1, false, 'c@onboard.test']);
    // The owner can log in at once and sees only her own salon.
    const c = await call('', 'POST', '/login', { email: 'c@onboard.test', password: made.json.login_password });
    assert.equal(c.status, 200);
    assert.deepEqual((await call(c.cookie, 'GET', '/services')).json.map((x) => [x.name, x.price_kes]), [['Glam C', 2500]]);
    assert.deepEqual((await call(c.cookie, 'GET', '/artists')).json.map((x) => x.name), ['Cynthia']);
    assert.deepEqual((await call(c.cookie, 'GET', '/appointments?view=upcoming')).json, []);
    assert.deepEqual((await call(c.cookie, 'GET', '/appointments?search=Mary')).json, []);

    // Connect the WhatsApp number later.
    const id = made.json.salon.id;
    assert.match((await call(me, 'PUT', `/platform/salons/${id}`, { booking_whatsapp: '0733 200 003', phone_number_id: '111111111111111' })).json.error, /already belongs/);
    const linked = await call(me, 'PUT', `/platform/salons/${id}`, { booking_whatsapp: '0733 200 003', phone_number_id: '333333333333333', active: true });
    assert.equal(linked.json.salon.connected, true);
    assert.equal((await one(db, 'SELECT name FROM salons WHERE wa_phone_number_id = $1 AND active', ['333333333333333'])).name, 'Salon C');
    // A new password replaces the old one.
    const fresh = await call(me, 'POST', `/platform/salons/${id}/password`);
    assert.equal((await call('', 'POST', '/login', { email: 'c@onboard.test', password: made.json.login_password })).status, 401);
    assert.equal((await call('', 'POST', '/login', { email: 'c@onboard.test', password: fresh.json.login_password })).status, 200);
    assert.equal((await call(c.cookie, 'GET', '/services')).status, 401, 'her old login is closed');

    // The list shows salons only: no clients, no appointments, no passwords, no tokens.
    const list = await call(me, 'GET', '/platform/salons');
    assert.ok(list.json.salons.length >= 4);
    const dump = JSON.stringify(list.json);
    for (const word of ['Mary', 'GB-1', 'scrypt', 'password_hash', 'wa_access_token', '254744000001']) assert.ok(!dump.includes(word), word);
    await call(me, 'POST', '/platform/logout');
    assert.equal((await call(me, 'GET', '/platform/salons')).status, 401);
  } finally {
    config.platformPassword = old;
    server.close(); server.closeAllConnections?.();
  }
});

test('demo salon: every message sent stays inside WhatsApp limits', () => {
  const sent = mockOutbox.filter((m) => m.salonId === glow.id);
  assert.ok(sent.length > 15);
  for (const m of sent) assert.deepEqual(limitProblems(m.payload), []);
});
