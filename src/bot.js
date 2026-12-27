// The WhatsApp conversation. Every important choice (service, artist, date,
// time, confirm, reschedule, cancel) is made with a button or a list row.
// Typed words are only used for greetings and for the client's name.
import { db, one, rows } from './db.js';
import { config } from './config.js';
import { now as clockNow } from './clock.js';
import * as wa from './whatsapp/client.js';
import * as copy from './copy.js';
import { availableDates, availableSlots, checkTime, lastBookableDate, maxPeople, nextSlots } from './availability.js';
import {
  BookingError, apptLocal, canClientChange, cancelAppointment, createAppointment,
  getAppointment, isOpen, remindedAppointment, rescheduleAppointment, upcomingForNumber,
} from './bookings.js';
import { sendReportText, sendUpdateBySalon } from './notify.js';
import { dayList } from './reports.js';
import { fmtMinutes, isDateStr, localParts, normalizePhone, parseTypedDate, timeToMinutes } from './time.js';

const STATE_MINUTES = 60;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const cleanName = (s) => String(s || '').replace(/[\n\r\t*_~`]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const validName = (s) => s.length >= 2 && /\p{L}/u.test(s);

// Messages from one person are handled one at a time, in order.
const queues = new Map();
export function handleInbound(salon, msg) {
  const key = `${salon.id}:${msg.from}`;
  const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(() => handle(salon, msg));
  queues.set(key, next);
  next.catch(() => {}).finally(() => { if (queues.get(key) === next) queues.delete(key); });
  return next;
}

async function handle(salon, msg) {
  // WhatsApp can deliver the same message twice. Only the first one counts.
  const fresh = await one(db,
    'INSERT INTO inbound_messages (wa_message_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING wa_message_id', [msg.id]);
  if (!fresh) return;
  const client = await one(db,
    `INSERT INTO clients (salon_id, wa_id, profile_name, last_inbound_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (salon_id, wa_id) DO UPDATE SET last_inbound_at = EXCLUDED.last_inbound_at,
       profile_name = CASE WHEN EXCLUDED.profile_name <> '' THEN EXCLUDED.profile_name ELSE clients.profile_name END
     RETURNING *`, [salon.id, msg.from, cleanName(msg.profileName), clockNow()]);
  const c = { salon, client, say: (payload, kind = 'chat') => wa.send(salon, client.wa_id, payload, kind) };
  try {
    if (salon.owner_whatsapp && msg.from === salon.owner_whatsapp) await ownerFlow(c, msg);
    else await route(c, msg);
  } catch (e) {
    console.error('[bot] error', e);
    await c.say(copy.oops(salon)).catch(() => {});
  }
}

// ---- conversation memory ----
async function getState(c) {
  const row = await one(db, 'SELECT data, updated_at FROM conversations WHERE salon_id = $1 AND wa_id = $2',
    [c.salon.id, c.client.wa_id]);
  if (!row || clockNow().getTime() - row.updated_at.getTime() > STATE_MINUTES * 60000) return {};
  return row.data || {};
}
const setState = (c, data) => db.query(
  `INSERT INTO conversations (salon_id, wa_id, data, updated_at) VALUES ($1, $2, $3::jsonb, $4)
   ON CONFLICT (salon_id, wa_id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
  [c.salon.id, c.client.wa_id, JSON.stringify(data), clockNow()]);
const clearState = (c) => db.query('DELETE FROM conversations WHERE salon_id = $1 AND wa_id = $2', [c.salon.id, c.client.wa_id]);
// Reads and removes the state in one step, so a double tap on "Confirm" books only once.
async function takeState(c) {
  const row = await one(db, 'DELETE FROM conversations WHERE salon_id = $1 AND wa_id = $2 RETURNING data, updated_at',
    [c.salon.id, c.client.wa_id]);
  if (!row || clockNow().getTime() - row.updated_at.getTime() > STATE_MINUTES * 60000) return {};
  return row.data || {};
}

const greetName = (c) => c.client.name || c.client.profile_name;

// ---- routing ----
async function route(c, msg) {
  const { salon } = c;
  if (!msg.replyId) return routeText(c, (msg.text || '').trim());
  const cut = msg.replyId.indexOf(':');
  const cmd = cut < 0 ? msg.replyId : msg.replyId.slice(0, cut);
  const arg = cut < 0 ? '' : msg.replyId.slice(cut + 1);
  const st = await getState(c);
  const num = Number(arg);

  switch (cmd) {
    case 'menu': await clearState(c); return c.say(copy.menu(salon, greetName(c)));
    case 'help': return showHelp(c);
    case 'book': await setState(c, { flow: 'book' }); return showServices(c, 0);
    case 'svcs': return showServices(c, Number.isInteger(num) ? num : 0);
    case 'svc': return onService(c, num);
    case 'ppl': return st.serviceId && Number.isInteger(num) ? onPeople(c, st, num) : c.say(copy.startAgain());
    case 'art': return st.serviceId ? onArtist(c, st, arg) : c.say(copy.startAgain());
    case 'dates': return st.serviceId ? showDates(c, st, Number.isInteger(num) ? num : 0) : c.say(copy.startAgain());
    case 'date': return st.serviceId && isDateStr(arg) ? onDate(c, st, arg) : c.say(copy.startAgain());
    case 'part':
      if (!st.serviceId || !st.date || !['m', 'a', 'e'].includes(arg)) return c.say(copy.startAgain());
      st.part = arg;
      return showTimes(c, st, 0);
    case 'times': return st.serviceId && st.date ? showTimes(c, st, Number.isInteger(num) ? num : 0) : c.say(copy.startAgain());
    case 'time': return st.serviceId && st.date && Number.isInteger(num) ? onTime(c, st, num) : c.say(copy.startAgain());
    case 'slot': { // one of the "next closest times" buttons: date and time together
      const [d, m] = arg.split(':');
      if (!st.serviceId || !isDateStr(d) || !/^\d{1,4}$/.test(m || '')) return c.say(copy.startAgain());
      st.date = d;
      return onTime(c, st, Number(m));
    }
    case 'name_ok': return st.awaitName && c.client.profile_name ? saveName(c, st, c.client.profile_name) : c.say(copy.startAgain());
    case 'confirm': return onConfirm(c);
    case 'change': return onChange(c, st);
    case 'abort': await clearState(c); return c.say(copy.aborted(salon, st.flow === 'move'));
    case 'mine': return askNumber(c);
    case 'num_me': return showMine(c, c.client.wa_id);
    case 'appt': return withAppt(c, st, num, (a) => c.say(copy.bookingDetail(salon, a, canClientChange(salon, a))));
    case 'resched': return withAppt(c, st, num, (a) => startMove(c, st, a), true);
    case 'others': return st.flow === 'move' && st.serviceId ? offerOthers(c, st, false) : c.say(copy.startAgain());
    case 'cancel': return withAppt(c, st, num, (a) => c.say(copy.confirmCancel(salon, a)), true);
    case 'cancel_yes': return withAppt(c, st, num, (a) => doCancel(c, st, a), true);
    case 'keep': return c.say(copy.kept());
    case 'rem_ok': return withAppt(c, st, num, (a) => confirmComing(c, a));
    default: return c.say(copy.menu(salon, greetName(c)));
  }
}

async function routeText(c, textIn) {
  const st = await getState(c);
  if (st.awaitName) {
    const name = cleanName(textIn);
    return validName(name) ? saveName(c, st, name) : c.say(copy.badName());
  }
  // A reply to a reminder: CONFIRM, RESCHEDULE or CANCEL, typed or tapped.
  const word = /^\W*(confirm|reschedule|cancel)\W*$/i.exec(textIn)?.[1].toLowerCase();
  if (word) {
    const appt = await remindedAppointment(db, c.salon.id, c.client.id);
    if (appt) {
      if (word === 'confirm') return confirmComing(c, appt);
      if (!canClientChange(c.salon, appt)) return c.say(copy.tooLate(c.salon));
      return word === 'reschedule' ? startMove(c, {}, appt) : c.say(copy.confirmCancel(c.salon, appt));
    }
    // Not clear which appointment she means: show her appointments to choose from.
    return showMine(c, c.client.wa_id);
  }
  if (st.flow === 'find') return onFindText(c, st, textIn);
  // In the middle of a booking, a typed date ("15 March") is read as the day she wants.
  if (st.serviceId && 'artistId' in st) {
    const typed = parseTypedDate(textIn, localParts(clockNow(), c.salon.timezone).dateStr);
    if (typed) return onDate(c, st, typed);
  }
  const t = textIn.toLowerCase();
  if (/\b(book|booking|appointment|makeup|make-up)\b/.test(t) && !/\b(cancel|resched|change|move|my)\b/.test(t)) {
    await setState(c, { flow: 'book' });
    return showServices(c, 0);
  }
  if (/\b(cancel|reschedule|resched|change|move|my booking|my bookings|my appointment)\b/.test(t)) return askNumber(c);
  if (/^(hi|hie|hey|hello|helo|hallo|menu|start|good (morning|afternoon|evening)|habari|sasa|mambo|niaje|hujambo|jambo)\b/.test(t) || !t) {
    return c.say(copy.menu(c.salon, greetName(c)));
  }
  return c.say(copy.pleaseTap(c.salon));
}

// ---- booking steps ----
async function bookableServices(c) {
  return rows(db,
    `SELECT s.* FROM services s WHERE s.salon_id = $1 AND s.active
        AND EXISTS (SELECT 1 FROM artist_services x JOIN artists a ON a.id = x.artist_id AND a.active WHERE x.service_id = s.id)
      ORDER BY s.sort_order, s.id`, [c.salon.id]);
}

async function showServices(c, offset) {
  const all = await bookableServices(c);
  if (!all.length) return c.say(copy.noServices(c.salon));
  const size = all.length - offset > 10 ? 9 : 10;
  const page = all.slice(offset, offset + size);
  if (!page.length) return showServices(c, 0);
  return c.say(copy.chooseService(page, all.length > offset + size ? offset + size : null));
}

async function onService(c, serviceId) {
  const service = (await bookableServices(c)).find((s) => s.id === serviceId);
  if (!service) return showServices(c, 0);
  const st = { flow: 'book', serviceId };
  if (service.per_person) {
    // Priced per person: ask how many people, with a list, before anything else.
    const max = await maxPeople(db, c.salon, serviceId);
    if (max < 1) return c.say(copy.noDates(c.salon));
    await setState(c, st);
    return c.say(copy.choosePeople(service, max));
  }
  return askArtist(c, st, service);
}

async function onPeople(c, st, people) {
  const service = (await bookableServices(c)).find((s) => s.id === st.serviceId);
  if (!service?.per_person) return c.say(copy.startAgain());
  const max = await maxPeople(db, c.salon, service.id);
  if (people < 1 || people > max) return c.say(copy.choosePeople(service, max));
  return askArtist(c, { flow: 'book', serviceId: service.id, people }, service);
}

async function askArtist(c, st, service) {
  const artists = await rows(db,
    `SELECT a.id, a.name, a.role FROM artists a JOIN artist_services x ON x.artist_id = a.id AND x.service_id = $2
      WHERE a.salon_id = $1 AND a.active ORDER BY a.sort_order, a.id LIMIT 9`, [c.salon.id, service.id]);
  if (artists.length === 1) return onArtist(c, st, String(artists[0].id));
  await setState(c, st);
  return c.say(copy.chooseArtist(service, artists));
}

async function onArtist(c, st, arg) {
  if (arg === 'any') st.artistId = null;
  else {
    const ok = await one(db,
      `SELECT a.id FROM artists a JOIN artist_services x ON x.artist_id = a.id AND x.service_id = $3
        WHERE a.id = $1 AND a.salon_id = $2 AND a.active`, [Number(arg) || 0, c.salon.id, st.serviceId]);
    if (!ok) return c.say(copy.startAgain());
    st.artistId = ok.id;
  }
  return showDates(c, st, 0);
}

const slotQuery = (st) => ({ serviceId: st.serviceId, artistId: st.artistId ?? null, excludeId: st.apptId ?? null, people: st.people ?? 1 });

async function showDates(c, st, offset) {
  const dates = await availableDates(db, c.salon, slotQuery(st));
  delete st.date; delete st.minutes; delete st.awaitName; delete st.part;
  await setState(c, st);
  // Rescheduling: when the same makeup artist has no free day, offer the others.
  const others = st.flow === 'move' ? await otherArtistsFor(c, st) : [];
  if (!dates.length && others.length && st.artistId === st.keepArtist) return offerOthers(c, st, true);
  if (!dates.length) return c.say(copy.noDates(c.salon));
  if (offset >= dates.length) offset = 0;
  // A WhatsApp list holds 10 rows: keep room for "More dates" and "Other makeup artists".
  const room = others.length ? 9 : 10;
  const size = dates.length - offset > room ? room - 1 : room;
  const today = localParts(clockNow(), c.salon.timezone).dateStr;
  const more = dates.length > offset + size ? offset + size : null;
  // On the last page, say how far ahead bookings are taken.
  return c.say(copy.chooseDate(dates.slice(offset, offset + size), more, today, st.flow === 'move',
    more === null && offset > 0 ? copy.tooFarText(c.salon) : '', others.length > 0));
}

async function onDate(c, st, dateStr) {
  if (dateStr > lastBookableDate(c.salon)) {
    await c.say(copy.tooFar(c.salon));
    return showDates(c, st, 0);
  }
  if (dateStr < localParts(clockNow(), c.salon.timezone).dateStr) {
    await c.say(copy.datePassed());
    return showDates(c, st, 0);
  }
  st.date = dateStr;
  delete st.part;
  return showTimes(c, st, 0);
}

const PART_OF = (minutes) => (minutes < 720 ? 'm' : minutes < 1020 ? 'a' : 'e');

async function showTimes(c, st, offset) {
  const all = await availableSlots(db, c.salon, { ...slotQuery(st), dateStr: st.date });
  delete st.minutes; delete st.awaitName;
  if (!all.length) {
    const why = await checkTime(db, c.salon, slotQuery(st), st.date, 720);
    await c.say(why.reason === 'closed' ? copy.closedThatDay(st.date) : copy.dayNowFull());
    return showDates(c, st, 0);
  }
  // A busy day has more times than one WhatsApp list can hold (10 rows), so
  // the client first taps Morning, Afternoon or Evening.
  let slots = all;
  if (all.length > 9) {
    const parts = [...new Set(all.map((s) => PART_OF(s.minutes)))];
    if (!parts.includes(st.part)) st.part = parts.length === 1 ? parts[0] : undefined;
    if (!st.part) {
      await setState(c, st);
      return c.say(copy.choosePart(st.date, parts));
    }
    slots = all.filter((s) => PART_OF(s.minutes) === st.part);
  } else {
    delete st.part;
  }
  await setState(c, st);
  if (offset >= slots.length) offset = 0;
  // 10 rows at most: one is kept for "Another date" and one for "More times".
  const size = slots.length - offset > 9 ? 8 : 9;
  return c.say(copy.chooseTime(st.date, slots.slice(offset, offset + size),
    slots.length > offset + size ? offset + size : null));
}

async function onTime(c, st, minutes) {
  const today = localParts(clockNow(), c.salon.timezone).dateStr;
  if (st.date > lastBookableDate(c.salon)) {
    await c.say(copy.tooFar(c.salon));
    return showDates(c, st, 0);
  }
  st.part = PART_OF(minutes);
  // Every booking rule is checked here, and again when she taps Confirm.
  const check = st.date < today ? { ok: false, reason: 'past' } : await checkTime(db, c.salon, slotQuery(st), st.date, minutes);
  if (!check.ok) return offerNext(c, st, check.reason, minutes);
  st.minutes = minutes;
  if (!c.client.name) {
    st.awaitName = true;
    await setState(c, st);
    return c.say(copy.askName(c.client.profile_name));
  }
  return showSummary(c, st);
}

// The chosen time cannot be booked: say why and offer the next three closest times.
async function offerNext(c, st, reason, minutes) {
  const next = await nextSlots(db, c.salon, slotQuery(st), st.date, minutes, 3);
  delete st.minutes; delete st.awaitName;
  await setState(c, st);
  if (!next.length) {
    await c.say(copy.timeUnavailable(reason, []));
    if (st.flow === 'move' && (await otherArtistsFor(c, st)).length) return offerOthers(c, st, true);
    return c.say(copy.noDates(c.salon));
  }
  return c.say(copy.timeUnavailable(reason, next));
}

async function saveName(c, st, name) {
  await db.query('UPDATE clients SET name = $2 WHERE id = $1', [c.client.id, name]);
  c.client.name = name;
  delete st.awaitName;
  return showSummary(c, st);
}

async function showSummary(c, st) {
  const service = await one(db, 'SELECT name, per_person FROM services WHERE id = $1 AND salon_id = $2', [st.serviceId, c.salon.id]);
  let artist = 'Any available artist';
  if (st.artistId) artist = (await one(db, 'SELECT name FROM artists WHERE id = $1', [st.artistId]))?.name || artist;
  await setState(c, st);
  return c.say(copy.summary({
    moving: st.flow === 'move', artist,
    service: service ? copy.serviceLabel({ service_name: service.name, per_person: service.per_person, people: st.people ?? 1 }) : '',
    dateStr: st.date, minutes: st.minutes, name: c.client.name,
  }));
}

async function onChange(c, st) {
  if (st.flow === 'move' && st.serviceId) return showDates(c, st, 0);
  await setState(c, { flow: 'book' });
  return showServices(c, 0);
}

async function onConfirm(c) {
  const st = await takeState(c);
  if (!st.serviceId || !st.date || !Number.isInteger(st.minutes) || st.awaitName) return c.say(copy.startAgain());
  try {
    if (st.flow === 'move') {
      const appt = await getAppointment(db, c.salon.id, st.apptId);
      if (!appt || !mayChange(c, st, appt) || !isOpen(appt)) return c.say(copy.notFound());
      if (!canClientChange(c.salon, appt)) return c.say(copy.tooLate(c.salon));
      // The old booking is saved as Rescheduled; the new one gets a new reference.
      const fresh = await rescheduleAppointment(c.salon, appt.id, { dateStr: st.date, minutes: st.minutes, artistId: st.artistId ?? null });
      await tellBookingNumber(c, fresh, 'moved');
      return c.say(copy.moved(c.salon, fresh), 'confirmation:moved');
    }
    const appt = await createAppointment(c.salon, {
      clientId: c.client.id, serviceId: st.serviceId, artistId: st.artistId ?? null,
      dateStr: st.date, minutes: st.minutes, people: st.people ?? 1,
    });
    return c.say(copy.confirmed(c.salon, appt), 'confirmation:booked');
  } catch (e) {
    if (!(e instanceof BookingError)) throw e;
    if (e.code === 'too_far') {
      await c.say(copy.tooFar(c.salon));
      return showDates(c, st, 0);
    }
    if (e.code !== 'slot_taken') return c.say(copy.startAgain());
    return offerNext(c, st, e.reason || 'busy', st.minutes);
  }
}

// The client says she is coming: the appointment is marked Confirmed and the
// moment she confirmed is saved (the salon sees a tick next to her name).
async function confirmComing(c, appt) {
  await db.query(`UPDATE appointments SET status = 'confirmed', client_confirmed_at = $2, updated_at = $2 WHERE id = $1 AND status = 'confirmed'`,
    [appt.id, clockNow()]);
  return c.say(copy.confirmedByClient(appt), 'confirmation:coming');
}

// ---- view my appointment, reschedule, cancel ----
// Step 1: ask for the WhatsApp number used to make the booking.
async function askNumber(c) {
  await setState(c, { flow: 'find' });
  return c.say(copy.askNumber());
}

// Typed words while we are looking for a booking: first the number, and for a
// number other than her own, the booking reference as a safety check.
async function onFindText(c, st, textIn) {
  if (!st.number) {
    const number = /^[+\d\s().-]{9,20}$/.test(textIn) ? normalizePhone(textIn) : null;
    if (!number) return c.say(copy.badNumber());
    if (number === c.client.wa_id) return showMine(c, number);
    await setState(c, { flow: 'find', number, tries: 0 });
    return c.say(copy.askRef(number));
  }
  const m = /\bGB[\s-]*(\d{3,9})\b/i.exec(textIn);
  const appts = m ? await upcomingForNumber(db, c.salon.id, st.number) : [];
  if (m && appts.some((a) => a.ref === `GB-${m[1]}`)) return showMine(c, st.number);
  if ((st.tries || 0) >= 2) { await clearState(c); return c.say(copy.refGiveUp(c.salon)); }
  await setState(c, { ...st, tries: (st.tries || 0) + 1 });
  return c.say(copy.refWrong());
}

// Step 2: every upcoming appointment for that number, each with its own
// Reschedule / Cancel / Back to main menu buttons.
async function showMine(c, number) {
  const appts = await upcomingForNumber(db, c.salon.id, number);
  // "lookup" remembers a number that passed the safety check, for the next taps.
  if (number === c.client.wa_id) await clearState(c); else await setState(c, { lookup: number });
  if (!appts.length) return c.say(copy.noBookings(number));
  if (appts.length > 1) await c.say(copy.bookingsIntro(appts.length, number));
  let last;
  for (const a of appts) last = await c.say(copy.bookingDetail(c.salon, a, canClientChange(c.salon, a)));
  return last;
}

// A client may change her own bookings, and those of a number she has proved is hers.
const mayChange = (c, st, appt) =>
  appt.client_id === c.client.id || (Boolean(st.lookup) && st.lookup === appt.client_wa_id);

async function withAppt(c, st, id, fn, mustBeChangeable = false) {
  const appt = Number.isInteger(id) ? await getAppointment(db, c.salon.id, id) : null;
  if (!appt || !mayChange(c, st, appt) || !isOpen(appt) || appt.starts_at <= clockNow()) {
    return c.say(copy.notFound());
  }
  if (mustBeChangeable && !canClientChange(c.salon, appt)) return c.say(copy.tooLate(c.salon));
  return fn(appt);
}

// When the change was made from another phone, the number on the booking is told too.
async function tellBookingNumber(c, appt, what) {
  if (appt.client_wa_id === c.client.wa_id) return;
  await sendUpdateBySalon(c.salon, appt, what).catch((e) => console.error('[bot] could not tell the booking number', e.message));
}

// Rescheduling keeps the same service and the same makeup artist.
async function startMove(c, st0, appt) {
  const st = { flow: 'move', apptId: appt.id, serviceId: appt.service_id, artistId: appt.artist_id, keepArtist: appt.artist_id, people: appt.people };
  if (st0.lookup) st.lookup = st0.lookup;
  return showDates(c, st, 0);
}

// The other makeup artists who do this service.
const otherArtistsFor = (c, st) => rows(db,
  `SELECT a.id, a.name, a.role FROM artists a JOIN artist_services x ON x.artist_id = a.id AND x.service_id = $2
    WHERE a.salon_id = $1 AND a.active AND a.id <> $3 ORDER BY a.sort_order, a.id LIMIT 9`,
  [c.salon.id, st.serviceId, st.keepArtist || 0]);

async function offerOthers(c, st, noFreeDays) {
  const others = await otherArtistsFor(c, st);
  if (!others.length) return c.say(copy.noDates(c.salon));
  const keep = await one(db, 'SELECT name FROM artists WHERE id = $1', [st.keepArtist || 0]);
  await setState(c, st);
  return c.say(copy.otherArtists(keep?.name || 'Your makeup artist', others, noFreeDays));
}

async function doCancel(c, st, appt) {
  if (st.lookup) await setState(c, { lookup: st.lookup }); else await clearState(c);
  const done = await cancelAppointment(c.salon, appt.id, 'client');
  await tellBookingNumber(c, done, 'cancelled');
  return c.say(copy.cancelled(c.salon, done), 'confirmation:cancelled');
}

async function showHelp(c) {
  const hours = await rows(db,
    'SELECT weekday, opens::text AS opens, closes::text AS closes FROM working_hours WHERE salon_id = $1 AND artist_id IS NULL', [c.salon.id]);
  const lines = [1, 2, 3, 4, 5, 6, 0].map((d) => {
    const h = hours.find((x) => x.weekday === d);
    return `${DAY_NAMES[d]}: ${h ? `${fmtMinutes(timeToMinutes(h.opens))} – ${fmtMinutes(timeToMinutes(h.closes))}` : 'Closed'}`;
  });
  return c.say(copy.help(c.salon, lines));
}

// ---- the owner's own number ----
async function ownerFlow(c, msg) {
  const { salon } = c;
  const m = /^report:(morning|evening)(?::(\d{4}-\d{2}-\d{2}))?$/.exec(msg.replyId || '');
  if (m) {
    const dateStr = m[2] && isDateStr(m[2]) ? m[2] : localParts(clockNow(), salon.timezone).dateStr;
    return sendReportText(salon, m[1], dateStr);
  }
  const day = /^daylist:(\d{4}-\d{2}-\d{2})$/.exec(msg.replyId || '');
  if (day && isDateStr(day[1])) return c.say(copy.textMessage(await dayList(salon, day[1])));
  if (msg.replyId === 'services') return c.say(copy.servicesHelp(config.publicUrl ? `${config.publicUrl}/admin` : ''));
  return c.say(copy.ownerMenu(salon, config.publicUrl ? `${config.publicUrl}/admin` : ''));
}

export { apptLocal };
