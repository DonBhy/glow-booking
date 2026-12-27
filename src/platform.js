// The onboarding area at /platform: the Glow Booking team adds and connects
// salons here. Salon owners never see it; they use /admin for their own salon.
import crypto from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import { db, one, rows } from './db.js';
import { OnboardingError, hashPassword, newPassword, onboardSalon } from './salons.js';
import { normalizePhone } from './time.js';

const COOKIE = 'gb_platform';
const HOURS = 12;
class Bad extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const sameText = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}
const tries = new Map(); // simple guard against password guessing
function tooMany(ip) {
  const t = Date.now(), a = tries.get(ip);
  if (!a || a.until < t) { tries.set(ip, { n: 1, until: t + 15 * 60000 }); return false; }
  a.n += 1;
  return a.n > 10;
}

const LIST_SQL = `
  SELECT s.id, s.name, s.owner_name, s.owner_whatsapp, s.address, s.booking_whatsapp, s.wa_phone_number_id,
         (s.wa_access_token IS NOT NULL) AS own_token, s.active, s.created_at,
         (SELECT string_agg(u.email, ', ' ORDER BY u.id) FROM admin_users u WHERE u.salon_id = s.id) AS login_email,
         (SELECT count(*)::int FROM services x WHERE x.salon_id = s.id AND x.active) AS services,
         (SELECT count(*)::int FROM artists x WHERE x.salon_id = s.id AND x.active) AS artists
    FROM salons s`;
// Only what is needed to manage the salon. No clients and no appointments.
const view = (s) => ({
  id: s.id, name: s.name, owner_name: s.owner_name, owner_whatsapp: s.owner_whatsapp, location: s.address,
  booking_whatsapp: s.booking_whatsapp, phone_number_id: /^\d+$/.test(s.wa_phone_number_id || '') ? s.wa_phone_number_id : '',
  own_token: s.own_token, active: s.active, login_email: s.login_email || '', services: s.services, artists: s.artists,
  connected: /^\d+$/.test(s.wa_phone_number_id || '') && Boolean(s.booking_whatsapp),
});

export function platformRouter() {
  const r = express.Router();

  r.post('/login', async (req, res) => {
    if (tooMany(req.ip)) throw new Bad('Too many tries. Please wait 15 minutes.', 429);
    if (!config.platformPassword || !sameText(req.body?.password ?? '', config.platformPassword)) throw new Bad('Wrong password', 401);
    const token = crypto.randomBytes(32).toString('base64url');
    await db.query('DELETE FROM platform_sessions WHERE expires_at < $1', [new Date()]);
    await db.query('INSERT INTO platform_sessions (token, expires_at) VALUES ($1, $2)', [token, new Date(Date.now() + HOURS * 3600000)]);
    res.setHeader('Set-Cookie',
      `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${HOURS * 3600}${config.secureCookies ? '; Secure' : ''}`);
    res.json({ ok: true });
  });

  r.use(async (req, res, next) => {
    const token = readCookie(req, COOKIE);
    const row = token ? await one(db, 'SELECT token FROM platform_sessions WHERE token = $1 AND expires_at > $2', [token, new Date()]) : null;
    if (!row) return res.status(401).json({ error: 'Please log in' });
    req.token = token;
    next();
  });

  r.post('/logout', async (req, res) => {
    await db.query('DELETE FROM platform_sessions WHERE token = $1', [req.token]);
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    res.json({ ok: true });
  });

  r.get('/salons', async (req, res) => {
    res.json({ live: config.waMode === 'live', salons: (await rows(db, `${LIST_SQL} ORDER BY s.id`)).map(view) });
  });

  // Add a new salon with everything it needs.
  r.post('/salons', async (req, res) => {
    const b = req.body || {};
    const out = await onboardSalon({
      name: b.name, ownerName: b.owner_name, ownerWhatsapp: b.owner_whatsapp, location: b.location,
      bookingWhatsapp: b.booking_whatsapp, phoneNumberId: b.phone_number_id, accessToken: b.access_token,
      email: b.login_email, password: b.login_password, hours: b.hours,
      services: (Array.isArray(b.services) ? b.services : []).map((s) => ({ name: s?.name, shortName: s?.short_name, minutes: s?.minutes, price: s?.price, perPerson: s?.per_person === true })),
      artists: b.artists,
    });
    const salon = view(await one(db, `${LIST_SQL} WHERE s.id = $1`, [out.salon.id]));
    // The password is shown once, here, and is not kept in readable form.
    res.json({ salon, login_email: out.email, login_password: out.password });
  });

  // Connect the salon to its WhatsApp number, or switch the salon on or off.
  r.put('/salons/:id', async (req, res) => {
    const id = Number(req.params.id) || 0, b = req.body || {};
    const now = await one(db, 'SELECT * FROM salons WHERE id = $1', [id]);
    if (!now) throw new Bad('Salon not found', 404);
    const booking = normalizePhone(b.booking_whatsapp);
    if (!booking) throw new Bad('The WhatsApp Business number does not look right. Example: 0712 345 678');
    if (booking === now.owner_whatsapp) throw new Bad('The WhatsApp Business number must be different from the owner’s own WhatsApp number.');
    const phoneId = str(b.phone_number_id, 40);
    if (phoneId && !/^\d{5,25}$/.test(phoneId)) throw new Bad('The Phone number ID from Meta is a number only, for example 123456789012345.');
    if (await one(db, 'SELECT 1 AS x FROM salons WHERE booking_whatsapp = $1 AND id <> $2', [booking, id])) throw new Bad('That WhatsApp Business number already belongs to another salon. Every salon needs its own number.');
    if (phoneId && await one(db, 'SELECT 1 AS x FROM salons WHERE wa_phone_number_id = $1 AND id <> $2', [phoneId, id])) throw new Bad('That Phone number ID already belongs to another salon.');
    const token = str(b.access_token, 600);
    await db.query(
      `UPDATE salons SET booking_whatsapp = $2, contact_phone = CASE WHEN booking_whatsapp = $2 THEN contact_phone ELSE $3 END,
              wa_phone_number_id = $4, active = $5,
              wa_access_token = CASE WHEN $6 <> '' THEN $6 WHEN $7 THEN NULL ELSE wa_access_token END
        WHERE id = $1`,
      [id, booking, `+${booking}`, phoneId || null, b.active !== false, token, b.remove_access_token === true]);
    res.json({ salon: view(await one(db, `${LIST_SQL} WHERE s.id = $1`, [id])) });
  });

  // A new dashboard password for the owner. Her old one stops working and she is logged out.
  r.post('/salons/:id/password', async (req, res) => {
    const user = await one(db, 'SELECT id, email FROM admin_users WHERE salon_id = $1 ORDER BY id LIMIT 1', [Number(req.params.id) || 0]);
    if (!user) throw new Bad('Salon not found', 404);
    const password = newPassword();
    await db.query('UPDATE admin_users SET password_hash = $2 WHERE id = $1', [user.id, hashPassword(password)]);
    await db.query('DELETE FROM sessions WHERE admin_user_id = $1', [user.id]);
    res.json({ login_email: user.email, login_password: password });
  });

  r.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof OnboardingError) return res.status(400).json({ error: err.message });
    if (err instanceof Bad) return res.status(err.status).json({ error: err.message });
    console.error('[platform] error', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });
  return r;
}
