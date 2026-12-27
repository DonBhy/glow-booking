// Launch checklist: the 20 things that must work before a salon goes live.
// One story, told in order, on the real demo salon (Glow Beauty Studio) with a
// second salon beside it. Run it with: npm run test:launch
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setNow } from '../src/clock.js';
import { config } from '../src/config.js';
import { db, initDb, closeDb, one, rows } from '../src/db.js';
import { seedDemo, onboardSalon } from '../src/salons.js';
import { handleInbound } from '../src/bot.js';
import { mockOutbox, limitProblems } from '../src/whatsapp/client.js';
import { availableSlots } from '../src/availability.js';
import { tick } from '../src/scheduler.js';
import { eveningFacts, morningFacts } from '../src/reports.js';
import { createApp } from '../src/server.js';
import { zonedToUtc } from '../src/time.js';

const TZ = 'Africa/Nairobi';
const MON = '2026-12-07', WED = '2026-12-09', THU = '2026-12-10', FRI = '2026-12-11', SUN = '2026-12-13';
const OWNER = '254700111222', RIVAL_OWNER = '254700555666';
const PEOPLE = { 254711100001: 'Amina Hassan', 254711100002: 'Fatuma Ali', 254711100003: 'Wanjiru Kamau', 254711100004: 'Njeri Mwangi', 254711100005: 'Halima Yusuf', 254711100006: 'Zawadi Otieno', 254711100007: 'Mercy Test', 254711100009: 'Stranger' };
const [AMINA, FATUMA, WANJIRU, NJERI, HALIMA, ZAWADI, HENNA, STRANGER] = Object.keys(PEOPLE);
let glow, rival, gs, ga, rs, ra, server, api, n = 0;
const S = {}; // appointments made along the way

const at = (day, minutes, seconds = 0) => setNow(new Date(zonedToUtc(day, minutes, TZ).getTime() + seconds * 1000));
const send = (salon, from, extra) => handleInbound(salon, { id: `launch-${++n}`, from, profileName: PEOPLE[from] || 'Owner', ...extra });
const tap = (from, replyId, salon = glow) => send(salon, from, { replyId });
const type = (from, text, salon = glow) => send(salon, from, { text });
const to = (waId) => mockOutbox.filter((m) => m.to === waId);
const last = (waId) => to(waId).at(-1);
const body = (m) => m?.payload.text?.body || m?.payload.interactive?.body?.text || '';
const ids = (m) => {
  const i = m?.payload.interactive;
  if (!i) return [];
  return i.type === 'button' ? i.action.buttons.map((b) => b.reply.id) : i.action.sections.flatMap((s) => s.rows.map((r) => r.id));
};
const params = (m) => m.payload.template.components[0].parameters.map((p) => p.text);
const reminders = (waId, salonName = 'Glow Beauty Studio') => to(waId).filter((m) => m.kind.startsWith('reminder') && params(m)[1] === salonName);
const reports = (waId) => to(waId).filter((m) => m.kind.startsWith('report'));
const appt = (id) => one(db, 'SELECT * FROM appointments WHERE id = $1', [id]);
const latest = (from, salon = glow) => one(db,
  'SELECT a.* FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.wa_id = $1 AND a.salon_id = $2 ORDER BY a.id DESC LIMIT 1', [from, salon.id]);
const count = async () => (await one(db, 'SELECT count(*)::int AS n FROM appointments')).n;
const free = async (salon, serviceId, artistId, day) => (await availableSlots(db, salon, { serviceId, artistId, dateStr: day })).map((s) => s.minutes);
// Walks a client up to the "Please check your booking" screen.
async function choose(from, { service, artist, day, minutes, people, salon = glow }) {
  await tap(from, 'book', salon);
  await tap(from, `svc:${service}`, salon);
  if (people) await tap(from, `ppl:${people}`, salon);
  if (artist) await tap(from, `art:${artist}`, salon);
  await tap(from, `date:${day}`, salon);
  await tap(from, `slot:${day}:${minutes}`, salon);
  if (/What name/.test(body(last(from)))) await tap(from, 'name_ok', salon);
}
async function book(from, o) {
  await choose(from, o);
  await tap(from, 'confirm', o.salon || glow);
  return latest(from, o.salon || glow);
}

before(async () => {
  at(MON, 9 * 60); // Monday 7 December 2026, 9:00 AM in Nairobi
  await initDb({ memory: true });
  ({ salon: glow } = await seedDemo({ password: 'launch-password', ownerWhatsapp: '0700 111 222', bookingWhatsapp: '0700 333 444' }));
  ({ salon: rival } = await onboardSalon({
    name: 'Rival Beauty', ownerName: 'Rehema', ownerWhatsapp: '0700 555 666', location: 'Mombasa', bookingWhatsapp: '0700 777 888',
    phoneNumberId: '555555555555555', email: 'owner@rival.test', password: 'rival-password',
    hours: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' })),
    services: [{ name: 'Rival Glam', minutes: 60, price: 9000 }], artists: [{ name: 'Zuhura' }],
  }));
  const map = async (table, salon) => Object.fromEntries((await rows(db, `SELECT id, name FROM ${table} WHERE salon_id = $1`, [salon.id])).map((x) => [x.name, x.id]));
  gs = await map('services', glow); ga = await map('artists', glow); rs = await map('services', rival); ra = await map('artists', rival);
  server = createApp().listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@glowdemo.local', password: 'launch-password' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  api = async (method, path, data) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { Cookie: cookie, ...(data ? { 'Content-Type': 'application/json' } : {}) }, body: data ? JSON.stringify(data) : undefined });
    const json = await r.json().catch(() => null);
    assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(json)}`);
    return json;
  };
  api.base = base;
});
after(async () => { server.close(); server.closeAllConnections?.(); await closeDb(); });

test('1. A client can book an appointment', async () => {
  S.a1 = await book(AMINA, { service: gs['Full Glam Makeup'], artist: ga.Grace, day: THU, minutes: 600 });
  assert.deepEqual([S.a1.status, S.a1.artist_id, S.a1.service_id, S.a1.starts_at.toISOString(), S.a1.price_kes],
    ['confirmed', ga.Grace, gs['Full Glam Makeup'], '2026-12-10T07:00:00.000Z', 8000]); // 10:00 AM in Nairobi
  assert.match(S.a1.ref, /^GB-\d{4,}$/);
});

test('7. A client receives a booking confirmation', async () => {
  const m = last(AMINA);
  assert.match(body(m), /^Your appointment is confirmed/);
  for (const part of [S.a1.ref, 'Full Glam Makeup', 'Thursday, 10 December 2026', '10:00 AM', 'Grace', 'Nairobi, Kenya', 'Amina']) assert.ok(body(m).includes(part), `confirmation is missing "${part}"`);
  assert.deepEqual(limitProblems(m.payload), []);
});

test('2. A client cannot book an unavailable time', async () => {
  const start = await count();
  // Grace is busy from 10:00 AM to 12:00 noon, plus 15 minutes after.
  const offered = await free(glow, gs['Full Glam Makeup'], ga.Grace, THU);
  for (const m of [540, 570, 600, 630, 660, 690]) assert.ok(!offered.includes(m), `${m} must not be offered`);
  // Even if she taps an old button for that time, it is refused with a reason and three other times.
  await choose(FATUMA, { service: gs['Full Glam Makeup'], artist: ga.Grace, day: THU, minutes: 600 });
  assert.match(body(last(FATUMA)), /just been taken/);
  assert.match(body(last(FATUMA)), /next three closest available times/);
  assert.equal(ids(last(FATUMA)).length, 3);
  await tap(FATUMA, 'confirm');
  // Closed on Sunday, before opening, during the break, too late to finish before closing.
  for (const [day, minutes, why] of [[SUN, 600, /closed|not open|Sunday/i], [THU, 480, /outside our working hours/], [THU, 780, /on a break/], [THU, 1110, /closing time/]]) {
    await choose(FATUMA, { service: gs['Full Glam Makeup'], artist: ga.Grace, day, minutes });
    assert.match(body(last(FATUMA)), why, `${day} ${minutes}: ${body(last(FATUMA))}`);
    await tap(FATUMA, 'confirm');
  }
  // More than 60 days ahead.
  await tap(FATUMA, 'book'); await tap(FATUMA, `svc:${gs['Full Glam Makeup']}`); await tap(FATUMA, `art:${ga.Grace}`);
  await type(FATUMA, '20 March 2027');
  assert.equal(body(to(FATUMA).at(-2)), 'We currently accept bookings up to 60 days in advance.');
  assert.ok(ids(last(FATUMA)).length > 0, 'and she is shown the days she can choose');
  await tap(FATUMA, 'menu');
  assert.equal(await count(), start, 'nothing was booked');
});

test('3. Two clients cannot book the same makeup artist at the same time', async () => {
  const start = await count();
  const pick = { service: gs['Soft Glam Makeup'], artist: ga.Aisha, day: THU, minutes: 840 }; // 2:00 PM
  await choose(WANJIRU, pick);
  await choose(NJERI, pick);
  assert.match(body(last(WANJIRU)), /Please check your booking/);
  assert.match(body(last(NJERI)), /Please check your booking/);
  await Promise.all([tap(WANJIRU, 'confirm'), tap(NJERI, 'confirm')]); // both tap Confirm at the same moment
  assert.equal(await count(), start + 1, 'only one of them got it');
  const texts = [body(last(WANJIRU)), body(last(NJERI))];
  assert.equal(texts.filter((t) => /^Your appointment is confirmed/.test(t)).length, 1);
  assert.equal(texts.filter((t) => /just been taken/.test(t)).length, 1, 'the other is told, and offered other times');
  S.winner = /confirmed/.test(texts[0]) ? WANJIRU : NJERI;
  S.a2 = await latest(S.winner);
  // The database itself refuses a second appointment, whatever the software does.
  await assert.rejects(db.query(
    `INSERT INTO appointments (salon_id, ref, client_id, service_id, artist_id, starts_at, ends_at)
     VALUES ($1, 'GB-FORCED', $2, $3, $4, $5, $6)`, [glow.id, S.a1.client_id, S.a2.service_id, S.a2.artist_id, S.a2.starts_at, S.a2.ends_at]));
  await tap(S.winner === WANJIRU ? NJERI : WANJIRU, 'menu');
});

test('4. A client can reschedule an appointment', async () => {
  await tap(AMINA, 'mine'); await tap(AMINA, 'num_me');
  assert.ok(body(last(AMINA)).includes(S.a1.ref));
  assert.ok(ids(last(AMINA)).includes(`resched:${S.a1.id}`));
  await tap(AMINA, `resched:${S.a1.id}`);
  await tap(AMINA, `date:${THU}`);
  await tap(AMINA, `slot:${THU}:900`); // 3:00 PM
  if (!/Please check your new time/.test(body(last(AMINA)))) { for (const p of ids(last(AMINA)).filter((x) => x.startsWith('part:'))) { await tap(AMINA, p); if (ids(last(AMINA)).includes('time:900')) break; } await tap(AMINA, 'time:900'); }
  assert.match(body(last(AMINA)), /Please check your new time[\s\S]*3:00 PM/);
  await tap(AMINA, 'confirm');
  S.a1b = await latest(AMINA);
  const old = await appt(S.a1.id);
  assert.equal(old.status, 'rescheduled');
  assert.deepEqual([S.a1b.status, S.a1b.rescheduled_from, S.a1b.artist_id, S.a1b.service_id, S.a1b.starts_at.toISOString(), S.a1b.price_kes],
    ['confirmed', S.a1.id, ga.Grace, S.a1.service_id, '2026-12-10T12:00:00.000Z', 8000]);
  assert.match(body(last(AMINA)), /rescheduled[\s\S]*3:00 PM/);
  assert.ok(body(last(AMINA)).includes(S.a1b.ref));
  assert.ok((await free(glow, gs['Lash Extensions'], ga.Grace, THU)).includes(600), 'her old 10:00 AM is free again');
});

test('5. A client can cancel an appointment', async () => {
  S.a3 = await book(FATUMA, { service: gs['Lash Extensions'], artist: ga.Grace, day: THU, minutes: 600 });
  assert.equal(S.a3.status, 'confirmed');
  S.busyBefore = await free(glow, gs['Soft Glam Makeup'], ga.Grace, THU);
  await tap(FATUMA, 'mine'); await tap(FATUMA, 'num_me');
  await tap(FATUMA, `cancel:${S.a3.id}`);
  assert.match(body(last(FATUMA)), /Are you sure you want to cancel this appointment\?/);
  assert.equal((await appt(S.a3.id)).status, 'confirmed', 'not cancelled until she says Yes');
  await tap(FATUMA, `cancel_yes:${S.a3.id}`);
  assert.equal((await appt(S.a3.id)).status, 'cancelled');
  assert.match(body(last(FATUMA)), /Your appointment has been cancelled/);
});

test('6. A cancelled appointment releases the time slot', async () => {
  assert.ok(!S.busyBefore.includes(600), 'before the cancellation 10:00 AM was not offered');
  assert.ok((await free(glow, gs['Soft Glam Makeup'], ga.Grace, THU)).includes(600), 'after it, 10:00 AM is offered again');
  S.a4 = await book(HALIMA, { service: gs['Soft Glam Makeup'], artist: ga.Grace, day: THU, minutes: 600 });
  assert.deepEqual([S.a4.status, S.a4.artist_id, S.a4.starts_at.toISOString()], ['confirmed', ga.Grace, '2026-12-10T07:00:00.000Z']);
});

test('12. The owner can add a service and change a price', async () => {
  const made = await api('POST', '/services', { name: 'Bridal Henna', duration_minutes: 60, price_kes: 3000, active: true });
  S.henna = made.id;
  await api('PUT', `/services/${made.id}`, { name: 'Bridal Henna', duration_minutes: 60, price_kes: 3500, active: true });
  const soft = (await api('GET', '/services')).find((x) => x.name === 'Soft Glam Makeup');
  assert.deepEqual((await api('GET', '/services')).filter((x) => x.name === 'Bridal Henna').map((x) => [x.price_kes, x.duration_minutes]), [[3500, 60]]);
  assert.equal(soft.price_kes, 5000, 'other prices are untouched');
  assert.equal((await appt(S.a4.id)).price_kes, 5000, 'bookings already made keep the price they were booked at');
});

test('13. The owner can add a makeup artist and set working hours', async () => {
  const made = await api('POST', '/artists', { name: 'Mercy', role: 'Henna Artist', active: true, service_ids: [S.henna] });
  await api('PUT', '/hours', { artist_id: made.id, follow_salon: false, days: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '12:00', closes: '16:00' })) });
  // A client now sees the new service at the new price, with the new makeup artist, inside her hours only.
  await tap(HENNA, 'book');
  const row = last(HENNA).payload.interactive.action.sections.flatMap((s) => s.rows).find((r) => r.id === `svc:${S.henna}`);
  assert.ok(row, 'the new service is on the WhatsApp list');
  assert.match(row.description, /KES 3,500/);
  await tap(HENNA, `svc:${S.henna}`);
  // Mercy is the only one who does it, so the client goes straight to Mercy's days: weekdays only.
  assert.deepEqual(ids(last(HENNA)).filter((x) => x.startsWith('date:')).slice(0, 6), ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-14'].map((d) => `date:${d}`));
  assert.deepEqual(await free(glow, S.henna, made.id, THU), [720, 750, 780, 810, 840, 870, 900]); // 12:00 noon to a last start at 3:00 PM
  assert.deepEqual(await free(glow, S.henna, made.id, '2026-12-12'), [], 'she does not work on Saturday');
  await tap(HENNA, 'menu');
});

test('8. A client receives a reminder 24 hours before the appointment', async () => {
  S.a5 = await book(ZAWADI, { service: gs['Bridesmaids Makeup'], people: 3, day: FRI, minutes: 840 }); // tomorrow's booking, KES 12,000
  assert.deepEqual([S.a5.people, S.a5.price_kes], [3, 12000]);
  at(WED, 10 * 60, 30); await tick();
  assert.equal(reminders(HALIMA).length, 1, 'Halima (10:00 AM tomorrow) is reminded at 10:00 AM today');
  at(WED, 14 * 60 + 59); await tick();
  assert.equal(reminders(AMINA).length, 0, 'nothing at 2:59 PM the day before');
  at(WED, 15 * 60, 30); await tick(); await tick();
  assert.equal(reminders(AMINA).length, 1, 'one reminder at 3:00 PM the day before, even if the clock ticks twice');
  const m = reminders(AMINA)[0];
  assert.equal(m.payload.template.name, 'glow_appointment_reminder');
  assert.deepEqual(params(m), ['Amina', 'Glow Beauty Studio', 'Full Glam Makeup', 'Thursday, 10 December 2026', '3:00 PM', 'Grace', S.a1b.ref]);
  await tap(AMINA, `rem_ok:${S.a1b.id}`); // she taps CONFIRM
  assert.equal(body(last(AMINA)), 'Thank you, Amina. Your appointment is confirmed.');
});

test('10. The owner receives the morning report at 7:30 AM East Africa Time', async () => {
  // A client of the other salon, using the same phone as Amina, books there for the same day.
  S.r1 = await book(AMINA, { service: rs['Rival Glam'], artist: ra.Zuhura, day: THU, minutes: 600, salon: rival });
  assert.equal(S.r1.salon_id, rival.id);
  const sent = () => reports(OWNER).filter((m) => JSON.stringify(m.payload).includes('Thursday, 10 December'));
  at(THU, 7 * 60 + 29); await tick();
  assert.equal(sent().length, 0, 'nothing at 7:29 AM');
  at(THU, 7 * 60 + 30); await tick(); await tick();
  assert.equal(sent().length, 1, 'exactly one at 7:30 AM');
  S.morning = sent()[0];
  assert.equal(S.morning.payload.template.name, 'glow_morning_report');
  assert.equal(new Date(zonedToUtc(THU, 450, TZ)).toISOString(), '2026-12-10T04:30:00.000Z', '7:30 AM in Nairobi is 4:30 AM UTC');
});

test('9. A client receives a morning-of reminder', async () => {
  at(THU, 7 * 60 + 59); await tick();
  assert.equal(reminders(AMINA).length, 1, 'nothing more at 7:59 AM');
  at(THU, 8 * 60, 20); await tick(); await tick();
  assert.equal(reminders(AMINA).length, 2, 'the morning reminder at 8:00 AM, once');
  assert.equal(reminders(AMINA)[1].payload.template.name, 'glow_appointment_reminder');
  assert.equal(params(reminders(AMINA)[1])[4], '3:00 PM');
  assert.equal(reminders(HALIMA).length, 2, 'Halima got both of hers too');
  assert.equal(reminders(AMINA, 'Rival Beauty').length, 1, 'her booking at the other salon is reminded separately, in that salon\'s name');
  assert.equal(reminders(FATUMA).length, 0, 'a cancelled appointment gets no reminder');
  assert.ok(reminders(AMINA).every((m) => params(m)[6] !== S.a1.ref), 'and none for the old time she moved away from');
});

test('16. Reports show the correct number of appointments (morning)', async () => {
  // Thursday at Glow: Halima 10:00 (Grace), the 2:00 PM winner (Aisha), Amina 3:00 PM (Grace). Fatuma cancelled; Amina's old 10:00 was moved.
  const f = await morningFacts(glow, THU);
  assert.equal(f.total, 3);
  assert.equal(params(S.morning)[2], '3');
  await tap(OWNER, S.morning.payload.template.components[1].parameters[0].payload); // "View full report"
  S.morningText = body(last(OWNER));
  assert.match(S.morningText, /^GOOD MORNING, GLOW BEAUTY STUDIO\n\nToday: Thursday, 10 December\n\nAppointments today: 3\nExpected revenue: KES 18,000\nNew bookings since yesterday: 0\nCancellations: 0\nUnconfirmed appointments: 2\n/);
  assert.match(S.morningText, /First appointment:\n10:00 AM — Soft Glam Makeup — Halima — Makeup Artist: Grace\n/);
  assert.match(S.morningText, /Busiest makeup artist: Grace — 2 appointments/);
  assert.ok(S.morningText.includes('- Halima — 10:00 AM — Not confirmed'));
  assert.ok(!S.morningText.includes('- Amina'), 'Amina confirmed, so she is not on the follow-up list');
});

test('14. The owner can mark an appointment as completed or a no-show', async () => {
  at(THU, 17 * 60 + 30);
  await api('POST', `/appointments/${S.a4.id}/status`, { status: 'completed' });
  await api('POST', `/appointments/${S.a2.id}/status`, { status: 'no_show' });
  assert.equal((await appt(S.a4.id)).status, 'completed');
  assert.equal((await appt(S.a2.id)).status, 'no_show');
  const seen = Object.fromEntries((await api('GET', `/appointments?date=${THU}`)).map((x) => [x.ref, x.status]));
  assert.equal(seen[S.a4.ref], 'completed'); assert.equal(seen[S.a2.ref], 'no_show');
  // A slip can be put right.
  await api('POST', `/appointments/${S.a4.id}/status`, { status: 'no_show' });
  await api('POST', `/appointments/${S.a4.id}/status`, { status: 'completed' });
  assert.equal((await appt(S.a4.id)).status, 'completed');
  await db.query("UPDATE appointments SET status = 'completed' WHERE id = $1", [S.r1.id]); // the other salon's appointment took place too
});

test('11. The owner receives the evening report at 8:00 PM East Africa Time', async () => {
  const sent = () => reports(OWNER).filter((m) => /EVENING SUMMARY/.test(JSON.stringify(m.payload)) && JSON.stringify(m.payload).includes('Thursday, 10 December'));
  at(THU, 19 * 60 + 59); await tick();
  assert.equal(sent().length, 0, 'nothing at 7:59 PM');
  at(THU, 20 * 60); await tick(); await tick();
  assert.equal(sent().length, 1, 'exactly one at 8:00 PM');
  S.evening = body(sent()[0]) || params(sent()[0]).join('\n');
  assert.match(S.evening, /^EVENING SUMMARY — GLOW BEAUTY STUDIO/);
});

test('15. Reports calculate revenue correctly', async () => {
  // Completed: Halima Soft Glam 5,000 + Amina Full Glam 8,000 = 13,000. Not counted: the no-show (5,000) and the cancellation (3,500).
  const e = await eveningFacts(glow, THU);
  assert.equal(e.revenue, 'KES 13,000');
  assert.match(S.evening, /Revenue booked today: KES 13,000\n/);
  // Tomorrow: bridesmaids for 3 people at KES 4,000 each = 12,000.
  assert.equal(e.tomorrowRevenue, 'KES 12,000');
  assert.match(S.evening, /Tomorrow: 1 appointment\nExpected revenue: KES 12,000\n/);
  // This morning: 5,000 + 5,000 + 8,000 = 18,000 expected.
  assert.match(S.morningText, /Expected revenue: KES 18,000\n/);
  const sum = await one(db, "SELECT sum(price_kes)::int AS s FROM appointments WHERE salon_id = $1 AND status = 'completed' AND starts_at >= $2 AND starts_at < $3", [glow.id, zonedToUtc(THU, 0, TZ), zonedToUtc(FRI, 0, TZ)]);
  assert.equal(sum.s, 13000, 'the same total, counted straight from the database');
});

test('16. Reports show the correct number of appointments (evening)', async () => {
  assert.match(S.evening, /\n\nCompleted appointments: 2\nCancelled appointments: 1\nNo-shows: 1\n/);
  assert.equal((await appt(S.a1b.id)).status, 'completed', 'Amina\'s finished appointment was marked completed by itself');
  const loser = S.winner === WANJIRU ? 'Njeri' : 'Wanjiru', noShow = S.winner === WANJIRU ? 'Wanjiru' : 'Njeri';
  assert.ok(S.evening.includes(`- ${noShow} — Soft Glam Makeup — did not attend`));
  assert.ok(S.evening.includes('- Fatuma — Lash Extensions — cancelled'));
  assert.ok(!S.evening.includes(`- ${loser}`));
  const day = await api('GET', `/stats?period=day&date=${THU}`);
  assert.deepEqual([day.completed, day.cancelled, day.no_shows, day.value_completed_kes], [2, 1, 1, 13000], 'the dashboard statistics agree');
});

test('17. Data from one salon cannot appear in another salon’s reports', async () => {
  const glowAll = [S.morningText, S.evening, JSON.stringify(reports(OWNER).map((m) => m.payload))].join('\n');
  for (const word of ['Rival', 'Zuhura', 'Rehema', S.r1.ref, '9,000']) assert.ok(!glowAll.includes(word), `Glow's reports mention "${word}"`);
  const theirs = reports(RIVAL_OWNER);
  assert.ok(theirs.length >= 2, 'the other salon got its own reports, on its own owner number');
  const rivalAll = JSON.stringify(theirs.map((m) => m.payload));
  for (const word of ['GLOW BEAUTY', 'Grace', 'Aisha', 'Halima', 'Fatuma', 'Soft Glam', 'Full Glam', '13,000', '18,000', '12,000']) assert.ok(!rivalAll.includes(word), `the other salon's reports mention "${word}"`);
  assert.ok(rivalAll.includes('RIVAL BEAUTY'));
  const r = await eveningFacts(rival, THU), m = await morningFacts(rival, THU);
  assert.deepEqual([m.total, r.completed, r.cancelled, r.noShow, r.revenue], [1, 1, 0, 0, 'KES 9,000']);
  assert.equal((await eveningFacts(glow, THU)).revenue, 'KES 13,000', 'and Glow\'s numbers did not move');
  assert.equal(reports(OWNER).some((x) => JSON.stringify(x.payload).includes('RIVAL')), false);
  const other = await fetch(`${api.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@rival.test', password: 'rival-password' }) });
  const preview = await (await fetch(`${api.base}/api/reports/preview?kind=evening&date=${THU}`, { headers: { Cookie: other.headers.get('set-cookie').split(';')[0] } })).text();
  assert.ok(preview.includes('RIVAL BEAUTY') && !preview.includes('Halima') && !preview.includes('13,000'));
});

test('19. An unexpected message does not crash the system', async () => {
  at(FRI, 9 * 60);
  const start = await count();
  const odd = [
    { text: '' }, { text: '   ' }, { text: '🙂🙂🙂' }, { text: 'x'.repeat(5000) }, { text: "'; DROP TABLE appointments; --" }, { text: '<script>alert(1)</script>' },
    { text: 'نريد موعد' }, { text: 'Nataka kubook kesho saa nne' }, { text: '0712 345 678' }, { text: 'GB-9999' }, { text: 'CONFIRM' }, { text: 'cancel' }, { text: '31 February' },
    {}, { replyId: '' }, { replyId: 'nonsense' }, { replyId: 'svc:abc' }, { replyId: 'svc:999999' }, { replyId: 'art:-1' }, { replyId: 'date:not-a-date' }, { replyId: 'date:2020-01-01' },
    { replyId: 'time:99999' }, { replyId: `slot:${FRI}:-5` }, { replyId: 'ppl:1000' }, { replyId: 'confirm' }, { replyId: 'cancel_yes:999999' }, { replyId: `cancel_yes:${S.a5.id}` },
    { replyId: `resched:${S.a5.id}` }, { replyId: `rem_ok:${S.a5.id}` }, { replyId: 'report:evening:2026-12-10' }, { replyId: 'x'.repeat(3000) },
  ];
  for (const extra of odd) {
    const before = to(STRANGER).length;
    await assert.doesNotReject(send(glow, STRANGER, extra), JSON.stringify(extra).slice(0, 60));
    assert.ok(to(STRANGER).length > before, `no answer to ${JSON.stringify(extra).slice(0, 60)}`);
    assert.deepEqual(limitProblems(last(STRANGER).payload), []);
    assert.doesNotMatch(body(last(STRANGER)), /something went wrong|undefined|null|NaN|\[object/, JSON.stringify(extra).slice(0, 60));
  }
  assert.equal(await count(), start, 'none of it made a booking');
  assert.equal((await appt(S.a5.id)).status, 'confirmed', 'and nobody else\'s appointment was touched');
  assert.equal((await appt(S.a5.id)).client_confirmed_at, null);
  assert.ok(!JSON.stringify(to(STRANGER).map((m) => m.payload)).includes('13,000'), 'a client cannot ask for the owner\'s report');
  // The same message delivered twice by WhatsApp is answered once.
  const mark = to(STRANGER).length;
  await handleInbound(glow, { id: 'same-id', from: STRANGER, profileName: 'Stranger', text: 'Hi' });
  await handleInbound(glow, { id: 'same-id', from: STRANGER, profileName: 'Stranger', text: 'Hi' });
  assert.equal(to(STRANGER).length, mark + 1);

  // Straight at the web address WhatsApp calls: broken or unsigned data is turned away, and the server stays up.
  const old = config.waAppSecret; config.waAppSecret = 'launch-secret';
  try {
    const post = (raw, sign = true) => fetch(`${api.base}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(sign ? { 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', 'launch-secret').update(raw).digest('hex') } : {}) }, body: raw });
    assert.equal((await post(JSON.stringify({ entry: [] }), false)).status, 401, 'no signature');
    for (const raw of ['{}', '[]', '{"entry":"x"}', '{"entry":[{"changes":[{"field":"messages","value":{}}]}]}', '{"entry":[{"changes":[{"field":"messages","value":{"metadata":{"phone_number_id":"000"},"messages":[{"id":"w1","from":"254700000000","type":"image"}]}}]}]}',
      JSON.stringify({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'DEMO_PHONE_NUMBER_ID' }, messages: [{ id: 'w2', from: STRANGER, type: 'audio' }, { id: 'w3', from: STRANGER, type: 'location' }, { id: 'w4', from: STRANGER, type: 'interactive', interactive: {} }] } }] }] })]) {
      assert.equal((await post(raw)).status, 200, raw.slice(0, 50));
    }
    assert.ok((await post('{not json')).status >= 400);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await fetch(`${api.base}/healthz`)).status, 200, 'still running');
    assert.match(body(last(STRANGER)), /please tap one of the options below|How may we help/, 'a voice note or a location gets the menu');
  } finally { config.waAppSecret = old; }
  assert.equal(await count(), start);
});

test('20. A clear fallback when the system does not understand', async () => {
  await type(STRANGER, 'do you also sell wigs??');
  const m = last(STRANGER);
  assert.equal(body(m), 'Thank you for your message 🤍\n\nTo help you quickly, please tap one of the options below.');
  assert.deepEqual(m.payload.interactive.action.buttons.map((b) => b.reply.title), ['Book appointment', 'View my appointment', 'Help']);
  // In the middle of a booking, a message it cannot use does not lose her place or book anything.
  await tap(STRANGER, 'book'); await tap(STRANGER, `svc:${gs['Soft Glam Makeup']}`);
  await type(STRANGER, 'umm what');
  assert.ok(ids(last(STRANGER)).length > 0, 'she is always given something to tap');
  // Help gives the opening hours and a way to reach the salon.
  await tap(STRANGER, 'help');
  assert.match(body(last(STRANGER)), /Opening hours[\s\S]*Monday: 9:00 AM – 7:00 PM[\s\S]*Sunday: Closed/);
  assert.ok(body(last(STRANGER)).includes('0700 333 444') || body(last(STRANGER)).includes('254700333444'), 'with the salon\'s number to call');
  // A booking left half done for over an hour starts again cleanly instead of confirming something stale.
  await choose(STRANGER, { service: gs['Soft Glam Makeup'], artist: ga.Grace, day: '2026-12-14', minutes: 600 });
  at(FRI, 11 * 60);
  const start = await count();
  await tap(STRANGER, 'confirm');
  assert.equal(await count(), start);
  assert.ok(ids(last(STRANGER)).length > 0);
});

test('18. Works on a mobile phone (what can be checked without a phone)', async () => {
  // WhatsApp side: every message sent in this whole run fits WhatsApp's limits (3 buttons, 20-letter buttons, 10-row lists, 24-letter rows).
  assert.ok(mockOutbox.length > 80);
  for (const m of mockOutbox) assert.deepEqual(limitProblems(m.payload), [], JSON.stringify(m.payload).slice(0, 200));
  // Every important step is a button or a list, not typing.
  const client = mockOutbox.filter((m) => PEOPLE[m.to] && !m.kind.startsWith('reminder'));
  const plain = client.filter((m) => !m.payload.interactive);
  assert.ok(plain.length / client.length < 0.15, `${plain.length} of ${client.length} client messages had nothing to tap`);
  // Dashboard and onboarding pages: set up for a phone screen.
  for (const page of ['admin', 'platform']) {
    const html = await (await fetch(`${api.base}/${page}/`)).text();
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  }
  const css = fs.readFileSync(new URL('../public/admin/app.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(max-width: 600px\)/);
  assert.doesNotMatch(css.replace(/max-width:\s*\d+px\)/g, ''), /(^|[\s;{])width:\s*(?:[6-9]\d\d|\d{4,})px/, 'no fixed width wider than a phone');
});
