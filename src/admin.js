// The owner's dashboard API. Every route works only on the logged-in owner's salon.
import crypto from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import { db, one, rows } from './db.js';
import { now as clockNow } from './clock.js';
import { availableSlots } from './availability.js';
import {
  BookingError, REASON_TEXT, apptLocal, cancelAppointment, createAppointment, dayRange, isOpen,
  getAppointment, listAppointments, rescheduleAppointment, searchAppointments, upcomingAppointments } from './bookings.js';
import { sendUpdateBySalon } from './notify.js';
import { buildReport } from './reports.js';
import { verifyPassword } from './salons.js';
import { handleInbound } from './bot.js';
import { mockOutbox } from './whatsapp/client.js';
import { renderTemplate, serviceLabel } from './copy.js';
import { tick } from './scheduler.js';
import { addDays, fmtMinutes, isDateStr, localParts, minutesToTime, normalizePhone, timeToMinutes } from './time.js';

const COOKIE = 'gb_session';
const SESSION_DAYS = 14;

class Bad extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const int = (v, name, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Bad(`${name} must be a whole number from ${min} to ${max}`);
  return n;
};
const hhmm = (v, name) => {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) throw new Bad(`${name} must be a time like 08:30`);
  return String(v);
};
const dateOf = (v) => { if (!isDateStr(v)) throw new Bad('Date must look like 2026-12-31'); return v; };

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

const attempts = new Map(); // simple guard against password guessing
function tooManyLogins(ip) {
  const t = Date.now();
  const a = attempts.get(ip);
  if (!a || a.until < t) { attempts.set(ip, { n: 1, until: t + 15 * 60000 }); return false; }
  a.n += 1;
  return a.n > 10;
}

const publicSalon = (s) => ({
  id: s.id, name: s.name, address: s.address, contact_phone: s.contact_phone, owner_name: s.owner_name,
  owner_whatsapp: s.owner_whatsapp, timezone: s.timezone, slot_minutes: s.slot_minutes,
  booking_days_ahead: s.booking_days_ahead, gap_minutes: s.gap_minutes, min_notice_minutes: s.min_notice_minutes,
  change_notice_minutes: s.change_notice_minutes, reminder1_minutes: s.reminder1_minutes,
  morning_reminder_time: s.morning_reminder_time ? minutesToTime(timeToMinutes(s.morning_reminder_time)) : '',
  morning_report_time: minutesToTime(timeToMinutes(s.morning_report_time)),
  evening_report_time: minutesToTime(timeToMinutes(s.evening_report_time)),
  whatsapp_connected: /^\d+$/.test(s.wa_phone_number_id || '') && config.waMode === 'live',
});

function apptJson(salon, a) {
  const { dateStr, minutes } = apptLocal(salon, a);
  const end = localParts(a.ends_at, salon.timezone).minutes;
  return {
    id: a.id, ref: a.ref, status: a.status, date: dateStr, minutes, time: fmtMinutes(minutes), ends: fmtMinutes(end),
    service_id: a.service_id, service: serviceLabel(a), people: a.people, artist_id: a.artist_id, artist: a.artist_name,
    client: a.client_name || 'Client', phone: a.client_wa_id, client_confirmed: Boolean(a.client_confirmed_at),
    source: a.source, past: a.starts_at <= clockNow(), reminder_sent: Boolean(a.reminder_sent), open: isOpen(a),
  };
}

export function adminRouter() {
  const r = express.Router();

  r.post('/login', async (req, res) => {
    if (tooManyLogins(req.ip)) throw new Bad('Too many tries. Please wait 15 minutes.', 429);
    const user = await one(db, 'SELECT * FROM admin_users WHERE email = $1', [str(req.body?.email).toLowerCase()]);
    if (!user || !verifyPassword(req.body?.password, user.password_hash)) throw new Bad('Wrong email or password', 401);
    const token = crypto.randomBytes(32).toString('base64url');
    await db.query('INSERT INTO sessions (token, admin_user_id, expires_at) VALUES ($1, $2, $3)',
      [token, user.id, new Date(Date.now() + SESSION_DAYS * 86400000)]);
    res.setHeader('Set-Cookie',
      `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${config.secureCookies ? '; Secure' : ''}`);
    res.json({ ok: true });
  });

  // Everything below needs a login.
  r.use(async (req, res, next) => {
    const token = readCookie(req, COOKIE);
    const row = token ? await one(db,
      `SELECT s.* FROM sessions x JOIN admin_users u ON u.id = x.admin_user_id JOIN salons s ON s.id = u.salon_id
        WHERE x.token = $1 AND x.expires_at > $2`, [token, new Date()]) : null;
    if (!row) return res.status(401).json({ error: 'Please log in' });
    req.salon = row;
    req.token = token;
    next();
  });

  r.post('/logout', async (req, res) => {
    await db.query('DELETE FROM sessions WHERE token = $1', [req.token]);
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ ok: true });
  });

  r.get('/me', (req, res) => {
    res.json({
      salon: publicSalon(req.salon), mock: config.waMode !== 'live',
      today: localParts(clockNow(), req.salon.timezone).dateStr,
    });
  });

  // 'HH:MM', or empty to switch the morning reminder off.
  const morningTime = (v) => {
    const s = str(v);
    if (!s) return null;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new Bad('Morning reminder time does not look right. Example: 08:00');
    return s;
  };

  r.put('/salon', async (req, res) => {
    const b = req.body || {};
    const owner = b.owner_whatsapp ? normalizePhone(b.owner_whatsapp) : '';
    if (b.owner_whatsapp && !owner) throw new Bad('Owner WhatsApp number does not look right. Example: 0712 345 678');
    if (!str(b.name)) throw new Bad('Salon name is needed');
    const s = await one(db,
      `UPDATE salons SET name = $2, address = $3, contact_phone = $4, owner_name = $5, owner_whatsapp = $6,
              slot_minutes = $7, booking_days_ahead = $8, min_notice_minutes = $9, change_notice_minutes = $10,
              reminder1_minutes = $11, morning_reminder_time = $12::time, gap_minutes = $13
        WHERE id = $1 RETURNING *`,
      [req.salon.id, str(b.name, 80), str(b.address, 200), str(b.contact_phone, 30), str(b.owner_name, 60), owner,
        int(b.slot_minutes, 'Time step', 5, 240), int(b.booking_days_ahead, 'Days ahead', 1, 180),
        int(b.min_notice_minutes, 'Booking notice', 0, 10080), int(b.change_notice_minutes, 'Change notice', 0, 10080),
        int(b.reminder1_minutes, 'First reminder', 0, 10080), morningTime(b.morning_reminder_time),
        int(b.gap_minutes ?? req.salon.gap_minutes, 'Cleaning and preparation time', 0, 120)]);
    res.json({ salon: publicSalon(s) });
  });

  // ---- services ----
  r.get('/services', async (req, res) => {
    res.json(await rows(db, 'SELECT id, name, short_name, per_person, description, duration_minutes, price_kes, active FROM services WHERE salon_id = $1 ORDER BY sort_order, id', [req.salon.id]));
  });
  const serviceBody = (b) => {
    if (!str(b.name)) throw new Bad('Service name is needed');
    if (str(b.name).length > 24 && !str(b.short_name)) throw new Bad('This name is longer than 24 letters. Please also give a short name for the WhatsApp list.');
    if (str(b.short_name).length > 24) throw new Bad('The short name can be 24 letters at most');
    return [str(b.name, 60), str(b.description, 200), int(b.duration_minutes, 'Duration', 5, 720),
      b.price_kes === null || b.price_kes === '' || b.price_kes === undefined ? null : int(b.price_kes, 'Price', 0, 10000000),
      b.active !== false, str(b.short_name, 24), b.per_person === true];
  };
  r.post('/services', async (req, res) => {
    res.json(await one(db,
      `INSERT INTO services (salon_id, name, description, duration_minutes, price_kes, active, short_name, per_person, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM services WHERE salon_id = $1)) RETURNING id`,
      [req.salon.id, ...serviceBody(req.body || {})]));
  });
  r.put('/services/:id', async (req, res) => {
    const row = await one(db,
      `UPDATE services SET name = $3, description = $4, duration_minutes = $5, price_kes = $6, active = $7, short_name = $8, per_person = $9
        WHERE id = $1 AND salon_id = $2 RETURNING id`, [Number(req.params.id) || 0, req.salon.id, ...serviceBody(req.body || {})]);
    if (!row) throw new Bad('Service not found', 404);
    res.json(row);
  });
  r.delete('/services/:id', async (req, res) => {
    const id = Number(req.params.id) || 0;
    const used = await one(db, 'SELECT 1 AS x FROM appointments WHERE service_id = $1 AND salon_id = $2 LIMIT 1', [id, req.salon.id]);
    // A service with bookings is switched off, not deleted, so old bookings keep their details.
    if (used) await db.query('UPDATE services SET active = false WHERE id = $1 AND salon_id = $2', [id, req.salon.id]);
    else await db.query('DELETE FROM services WHERE id = $1 AND salon_id = $2', [id, req.salon.id]);
    res.json({ ok: true, switched_off: Boolean(used) });
  });

  // ---- makeup artists ----
  r.get('/artists', async (req, res) => {
    const list = await rows(db, 'SELECT id, name, role, active FROM artists WHERE salon_id = $1 ORDER BY sort_order, id', [req.salon.id]);
    const links = await rows(db,
      'SELECT x.artist_id, x.service_id FROM artist_services x JOIN artists a ON a.id = x.artist_id WHERE a.salon_id = $1', [req.salon.id]);
    const own = await rows(db, 'SELECT DISTINCT artist_id FROM working_hours WHERE salon_id = $1 AND artist_id IS NOT NULL', [req.salon.id]);
    res.json(list.map((a) => ({
      ...a, service_ids: links.filter((l) => l.artist_id === a.id).map((l) => l.service_id),
      own_hours: own.some((o) => o.artist_id === a.id),
    })));
  });
  async function saveArtist(req, id) {
    const b = req.body || {};
    if (!str(b.name)) throw new Bad('Name is needed');
    const ids = Array.isArray(b.service_ids) ? b.service_ids.map(Number).filter(Number.isInteger) : [];
    return db.tx(async (q) => {
      const row = id
        ? await one(q, 'UPDATE artists SET name = $3, active = $4, role = $5 WHERE id = $1 AND salon_id = $2 RETURNING id',
          [id, req.salon.id, str(b.name, 40), b.active !== false, str(b.role, 60)])
        : await one(q,
          `INSERT INTO artists (salon_id, name, active, role, sort_order)
           VALUES ($1, $2, $3, $4, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM artists WHERE salon_id = $1)) RETURNING id`,
          [req.salon.id, str(b.name, 40), b.active !== false, str(b.role, 60)]);
      if (!row) throw new Bad('Makeup artist not found', 404);
      await q.query('DELETE FROM artist_services WHERE artist_id = $1', [row.id]);
      for (const sid of ids) {
        await q.query(
          `INSERT INTO artist_services (artist_id, service_id)
           SELECT $1, id FROM services WHERE id = $2 AND salon_id = $3 ON CONFLICT DO NOTHING`, [row.id, sid, req.salon.id]);
      }
      return row;
    });
  }
  r.post('/artists', async (req, res) => res.json(await saveArtist(req, null)));
  r.put('/artists/:id', async (req, res) => res.json(await saveArtist(req, Number(req.params.id) || 0)));
  r.delete('/artists/:id', async (req, res) => {
    const id = Number(req.params.id) || 0;
    const used = await one(db, 'SELECT 1 AS x FROM appointments WHERE artist_id = $1 AND salon_id = $2 LIMIT 1', [id, req.salon.id]);
    if (used) await db.query('UPDATE artists SET active = false WHERE id = $1 AND salon_id = $2', [id, req.salon.id]);
    else await db.query('DELETE FROM artists WHERE id = $1 AND salon_id = $2', [id, req.salon.id]);
    res.json({ ok: true, switched_off: Boolean(used) });
  });

  // ---- working hours (artist_id empty = the salon's opening hours) ----
  const artistParam = async (req, v) => {
    if (v === undefined || v === null || v === '' || v === 'salon') return null;
    const a = await one(db, 'SELECT id FROM artists WHERE id = $1 AND salon_id = $2', [Number(v) || 0, req.salon.id]);
    if (!a) throw new Bad('Makeup artist not found', 404);
    return a.id;
  };
  r.get('/hours', async (req, res) => {
    const artistId = await artistParam(req, req.query.artist_id);
    const list = await rows(db,
      `SELECT weekday, opens::text AS opens, closes::text AS closes,
              break_start::text AS break_start, break_end::text AS break_end FROM working_hours
        WHERE salon_id = $1 AND COALESCE(artist_id, 0) = $2`, [req.salon.id, artistId ?? 0]);
    res.json({
      artist_id: artistId, follows_salon: artistId !== null && !list.length,
      days: list.map((h) => ({
        weekday: h.weekday, opens: h.opens.slice(0, 5), closes: h.closes.slice(0, 5),
        break_start: h.break_start ? h.break_start.slice(0, 5) : '', break_end: h.break_end ? h.break_end.slice(0, 5) : '',
      })),
    });
  });
  r.put('/hours', async (req, res) => {
    const b = req.body || {};
    const artistId = await artistParam(req, b.artist_id);
    const days = b.follow_salon ? [] : (Array.isArray(b.days) ? b.days : []).map((d) => {
      const day = { weekday: int(d.weekday, 'Day', 0, 6), opens: hhmm(d.opens, 'Opening time'), closes: hhmm(d.closes, 'Closing time') };
      if (day.closes <= day.opens) throw new Bad('Closing time must be after opening time');
      day.break_start = null; day.break_end = null;
      if (d.break_start || d.break_end) {
        day.break_start = hhmm(d.break_start, 'Break start');
        day.break_end = hhmm(d.break_end, 'Break end');
        if (day.break_end <= day.break_start) throw new Bad('The break must end after it starts');
        if (day.break_start < day.opens || day.break_end > day.closes) throw new Bad('The break must be inside the working hours');
      }
      return day;
    });
    if (artistId !== null && !b.follow_salon && !days.length) throw new Bad('Choose at least one working day, or use the salon hours');
    await db.tx(async (q) => {
      await q.query('DELETE FROM working_hours WHERE salon_id = $1 AND COALESCE(artist_id, 0) = $2', [req.salon.id, artistId ?? 0]);
      for (const d of days) {
        await q.query('INSERT INTO working_hours (salon_id, artist_id, weekday, opens, closes, break_start, break_end) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [req.salon.id, artistId, d.weekday, d.opens, d.closes, d.break_start, d.break_end]);
      }
    });
    res.json({ ok: true });
  });

  // ---- days off ----
  r.get('/closed-dates', async (req, res) => {
    res.json(await rows(db,
      `SELECT c.id, c.day::text AS day, c.reason, c.artist_id, a.name AS artist FROM closed_dates c
         LEFT JOIN artists a ON a.id = c.artist_id
        WHERE c.salon_id = $1 AND c.day >= $2::date ORDER BY c.day`,
      [req.salon.id, localParts(clockNow(), req.salon.timezone).dateStr]));
  });
  r.post('/closed-dates', async (req, res) => {
    const b = req.body || {};
    res.json(await one(db, 'INSERT INTO closed_dates (salon_id, artist_id, day, reason) VALUES ($1, $2, $3::date, $4) RETURNING id',
      [req.salon.id, await artistParam(req, b.artist_id), dateOf(b.day), str(b.reason, 100)]));
  });
  r.delete('/closed-dates/:id', async (req, res) => {
    await db.query('DELETE FROM closed_dates WHERE id = $1 AND salon_id = $2', [Number(req.params.id) || 0, req.salon.id]);
    res.json({ ok: true });
  });

  // ---- appointments ----
  r.get('/appointments', async (req, res) => {
    let list;
    if (req.query.search !== undefined) list = await searchAppointments(db, req.salon.id, req.query.search, clockNow());
    else if (req.query.view === 'upcoming') list = await upcomingAppointments(db, req.salon.id, clockNow());
    else {
      const [from, to] = dayRange(req.salon, dateOf(req.query.date));
      list = await listAppointments(db, req.salon.id, from, to);
    }
    res.json(list.map((a) => apptJson(req.salon, a)));
  });

  // ---- statistics: one day, one week (Monday to Sunday) or one calendar month ----
  r.get('/stats', async (req, res) => {
    const today = localParts(clockNow(), req.salon.timezone).dateStr;
    const date = req.query.date ? dateOf(req.query.date) : today;
    const period = ['day', 'week', 'month'].includes(req.query.period) ? req.query.period : 'day';
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    let first = date, last = date;
    if (period === 'week') { first = addDays(date, -((weekday + 6) % 7)); last = addDays(first, 6); }
    if (period === 'month') {
      first = `${date.slice(0, 7)}-01`;
      const [y, m] = date.split('-').map(Number);
      last = `${date.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
    }
    const from = dayRange(req.salon, first)[0], to = dayRange(req.salon, last)[1], now = clockNow();
    const list = (await listAppointments(db, req.salon.id, from, to)).filter((a) => a.status !== 'rescheduled');
    const is = {
      completed: (a) => a.status === 'completed' || (a.status === 'confirmed' && a.ends_at <= now),
      coming: (a) => a.status === 'confirmed' && a.ends_at > now,
      cancelled: (a) => a.status === 'cancelled',
      no_show: (a) => a.status === 'no_show',
    };
    const kept = list.filter((a) => is.completed(a) || is.coming(a));
    const sum = (xs) => xs.reduce((n, a) => n + (a.price_kes || 0), 0);
    const tally = (key) => {
      const m = new Map();
      for (const a of kept) {
        const row = m.get(a[key]) || { name: a[key], appointments: 0, value_kes: 0 };
        row.appointments++; row.value_kes += a.price_kes || 0; m.set(a[key], row);
      }
      return [...m.values()].sort((x, y) => y.appointments - x.appointments || y.value_kes - x.value_kes || x.name.localeCompare(y.name));
    };
    const perDay = new Map();
    for (const a of kept) { const d = apptLocal(req.salon, a).dateStr; perDay.set(d, (perDay.get(d) || 0) + 1); }
    const busiest = [...perDay].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
    const made = await one(db,
      `SELECT count(*)::int AS n FROM appointments
        WHERE salon_id = $1 AND created_at >= $2 AND created_at < $3 AND rescheduled_from IS NULL`, [req.salon.id, from, to]);
    res.json({
      period, first, last, today,
      appointments: kept.length,
      completed: list.filter(is.completed).length,
      coming: list.filter(is.coming).length,
      cancelled: list.filter(is.cancelled).length,
      no_shows: list.filter(is.no_show).length,
      value_completed_kes: sum(list.filter(is.completed)),
      value_coming_kes: sum(list.filter(is.coming)),
      clients: new Set(kept.map((a) => a.client_id)).size,
      bookings_made: made.n,
      busiest_day: busiest ? { date: busiest[0], appointments: busiest[1] } : null,
      services: tally('service_name'), artists: tally('artist_name'),
    });
  });

  // Every saved booking as a spreadsheet file (opens in Excel or Google Sheets).
  r.get('/bookings.csv', async (req, res) => {
    const cols = ['booking_reference', 'salon_id', 'client_whatsapp', 'client_name', 'service', 'makeup_artist',
      'appointment_date', 'start_time', 'end_time', 'status', 'reminder_sent', 'created_at', 'updated_at',
      'rescheduled_from', 'rescheduled_to'];
    const list = await rows(db,
      `SELECT booking_reference, salon_id, client_whatsapp, client_name, service, makeup_artist,
              appointment_date::text AS appointment_date, start_time, end_time, status, reminder_sent,
              to_char(created_at AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI') AS created_at,
              to_char(updated_at AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI') AS updated_at,
              rescheduled_from, rescheduled_to
         FROM booking_records WHERE salon_id = $1 ORDER BY appointment_id`, [req.salon.id, req.salon.timezone]);
    // Quoted, and never starting with a formula sign, so a spreadsheet shows it as plain text.
    const cell = (v) => { const s = String(v ?? ''); return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`; };
    const titles = ['Booking reference', 'Salon ID', 'Client WhatsApp number', 'Client name', 'Service', 'Makeup artist',
      'Appointment date', 'Start time', 'End time', 'Status', 'Reminder sent', 'Created at', 'Updated at',
      'Rescheduled from', 'Rescheduled to'];
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="glow-bookings.csv"')
      .send([titles.map(cell).join(','), ...list.map((r) => cols.map((k) => cell(r[k])).join(','))].join('\r\n') + '\r\n');
  });

  r.get('/slots', async (req, res) => {
    const q = req.query;
    let serviceId = Number(q.service_id) || 0;
    let artistId = q.artist_id && q.artist_id !== 'any' ? Number(q.artist_id) || 0 : null;
    let excludeId = null;
    let people = int(q.people || 1, 'Number of people', 1, 20);
    if (q.appointment_id) { // moving an appointment: same service, same artist rule
      const a = await getAppointment(db, req.salon.id, Number(q.appointment_id) || 0);
      if (!a) throw new Bad('Appointment not found', 404);
      serviceId = a.service_id; artistId = a.any_artist ? null : a.artist_id; excludeId = a.id; people = a.people;
    }
    const slots = await availableSlots(db, req.salon, { serviceId, artistId, dateStr: dateOf(q.date), excludeId, noticeMinutes: 0, people });
    res.json(slots.map((s) => ({ minutes: s.minutes, label: fmtMinutes(s.minutes) })));
  });

  const notify = async (salon, appt, what, wanted) => {
    if (wanted === false) return { sent: false };
    const out = await sendUpdateBySalon(salon, appt, what).catch((e) => ({ ok: false, error: e.message }));
    return { sent: Boolean(out.ok), error: out.ok ? undefined : out.error };
  };

  r.post('/appointments', async (req, res) => {
    const b = req.body || {};
    const phone = normalizePhone(b.client_phone);
    if (!phone) throw new Bad('Client phone number does not look right. Example: 0712 345 678');
    if (!str(b.client_name)) throw new Bad('Client name is needed');
    const client = await one(db,
      `INSERT INTO clients (salon_id, wa_id, name) VALUES ($1, $2, $3)
       ON CONFLICT (salon_id, wa_id) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [req.salon.id, phone, str(b.client_name, 60)]);
    const appt = await createAppointment(req.salon, {
      clientId: client.id, serviceId: Number(b.service_id) || 0,
      artistId: b.artist_id && b.artist_id !== 'any' ? Number(b.artist_id) || 0 : null,
      dateStr: dateOf(b.date), minutes: int(b.minutes, 'Time', 0, 1439), source: 'dashboard', byOwner: true,
      people: int(b.people || 1, 'Number of people', 1, 20),
    });
    res.json({ appointment: apptJson(req.salon, appt), whatsapp: await notify(req.salon, appt, 'confirmed', b.notify) });
  });

  r.post('/appointments/:id/reschedule', async (req, res) => {
    const b = req.body || {};
    const appt = await rescheduleAppointment(req.salon, Number(req.params.id) || 0,
      { dateStr: dateOf(b.date), minutes: int(b.minutes, 'Time', 0, 1439), byOwner: true });
    res.json({ appointment: apptJson(req.salon, appt), whatsapp: await notify(req.salon, appt, 'moved', b.notify) });
  });

  r.post('/appointments/:id/cancel', async (req, res) => {
    const appt = await cancelAppointment(req.salon, Number(req.params.id) || 0, 'salon');
    res.json({ appointment: apptJson(req.salon, appt), whatsapp: await notify(req.salon, appt, 'cancelled', req.body?.notify) });
  });

  r.post('/appointments/:id/status', async (req, res) => {
    const status = str(req.body?.status);
    if (!['confirmed', 'completed', 'no_show'].includes(status)) throw new Bad('Unknown status');
    const row = await one(db,
      `UPDATE appointments SET status = $3, updated_at = $4
        WHERE id = $1 AND salon_id = $2 AND status NOT IN ('cancelled', 'rescheduled') RETURNING id`,
      [Number(req.params.id) || 0, req.salon.id, status, clockNow()]);
    if (!row) throw new Bad('Appointment not found', 404);
    if (status !== 'confirmed') {
      await db.query(`UPDATE reminders SET status = 'skipped' WHERE appointment_id = $1 AND status IN ('pending', 'failed')`, [row.id]);
    }
    res.json({ appointment: apptJson(req.salon, await getAppointment(db, req.salon.id, row.id)) });
  });

  r.get('/reports/preview', async (req, res) => {
    const kind = req.query.kind === 'evening' ? 'evening' : 'morning';
    const dateStr = req.query.date ? dateOf(req.query.date) : localParts(clockNow(), req.salon.timezone).dateStr;
    res.json(await buildReport(req.salon, kind, dateStr));
  });

  // ---- WhatsApp simulator (only when WHATSAPP_MODE is not 'live') ----
  if (config.waMode !== 'live') {
    r.post('/sim/send', async (req, res) => {
      const b = req.body || {};
      if (b.as === 'owner' && !req.salon.owner_whatsapp) throw new Bad('Add the owner WhatsApp number in Settings first');
      const from = b.as === 'owner' ? req.salon.owner_whatsapp : normalizePhone(b.from);
      if (!from) throw new Bad('Phone number does not look right');
      await handleInbound(req.salon, {
        id: `sim.${crypto.randomUUID()}`, from, profileName: str(b.name, 60),
        text: b.reply_id ? undefined : str(b.text, 1000), replyId: b.reply_id ? str(b.reply_id, 256) : undefined,
      });
      res.json({ ok: true, wa_id: from });
    });
    r.get('/sim/messages', (req, res) => {
      const waId = req.query.as === 'owner' ? req.salon.owner_whatsapp : normalizePhone(req.query.from);
      res.json(mockOutbox.filter((m) => m.salonId === req.salon.id && m.to === waId)
        .map((m) => (m.payload.type === 'template' ? { ...m, preview: renderTemplate(m.payload) } : m)));
    });
    r.post('/sim/run-scheduler', async (req, res) => res.json(await tick()));
  }

  r.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof BookingError) {
      return res.status(409).json({
        error: err.code === 'slot_taken'
          ? `That time cannot be booked. ${REASON_TEXT[err.reason] || ''} Please choose another.`.replace(/\s+/g, ' ')
          : err.message,
      });
    }
    if (err instanceof Bad) return res.status(err.status).json({ error: err.message });
    console.error('[admin] error', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });
  return r;
}
