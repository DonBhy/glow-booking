// Salons, owner logins and the demo salon. All data is kept per salon, so many
// salons can share one installation without seeing each other's bookings.
import crypto from 'node:crypto';
import { db, one } from './db.js';
import { normalizePhone } from './time.js';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const test = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32);
  const real = Buffer.from(hash, 'hex');
  return test.length === real.length && crypto.timingSafeEqual(test, real);
}

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'salon';

// Opening hours used when none are given: Mon to Sat 8 AM to 7 PM, Sunday 10 AM to 4 PM.
const DEFAULT_HOURS = [0, 1, 2, 3, 4, 5, 6].map((weekday) => (
  { weekday, opens: weekday === 0 ? '10:00' : '08:00', closes: weekday === 0 ? '16:00' : '19:00' }));

// Saves working hours. artistId null = the salon's opening hours.
// A weekday that is left out is a closed day.
async function setHours(q, salonId, artistId, days) {
  for (const d of days) {
    await q.query(
      `INSERT INTO working_hours (salon_id, artist_id, weekday, opens, closes, break_start, break_end)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [salonId, artistId, d.weekday, d.opens, d.closes, d.breakStart || null, d.breakEnd || null]);
  }
}

// Creates a salon with its opening hours and one owner login for the dashboard.
export async function createSalon(input) {
  const email = String(input.email || '').trim().toLowerCase();
  if (!input.name || !email || String(input.password || '').length < 8) {
    throw new Error('A salon needs a name, an owner email and a password of 8 or more characters');
  }
  if (input.ownerWhatsapp && !normalizePhone(input.ownerWhatsapp)) {
    throw new Error('The owner WhatsApp number does not look right. Example: 0712 345 678');
  }
  return db.tx(async (q) => {
    const salon = await one(q,
      `INSERT INTO salons (name, slug, address, contact_phone, booking_whatsapp, owner_name, owner_whatsapp, wa_phone_number_id, wa_access_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [input.name, input.slug || slugify(input.name), input.address || '', input.contactPhone || '', normalizePhone(input.bookingWhatsapp) || '',
        input.ownerName || '', normalizePhone(input.ownerWhatsapp) || '', input.waPhoneNumberId || null, input.waAccessToken || null]);
    await setHours(q, salon.id, null, input.hours || DEFAULT_HOURS);
    await q.query('INSERT INTO admin_users (salon_id, email, password_hash) VALUES ($1, $2, $3)',
      [salon.id, email, hashPassword(input.password)]);
    return salon;
  });
}

// A mistake in what was typed on the onboarding form. The message is shown as it is.
export class OnboardingError extends Error {}
const fail = (message) => { throw new OnboardingError(message); };
const text = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v));
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const newPassword = () => crypto.randomBytes(9).toString('base64url');

// Adds a complete new salon in one go: details, opening hours, services with
// prices, makeup artists and the owner's dashboard login. Either everything is
// saved or nothing is.
export async function onboardSalon(input = {}) {
  const name = text(input.name, 80) || fail('Please enter the salon name.');
  const ownerName = text(input.ownerName, 60) || fail('Please enter the owner’s name.');
  const ownerWhatsapp = normalizePhone(input.ownerWhatsapp) || fail('The owner’s WhatsApp number does not look right. Example: 0712 345 678');
  const location = text(input.location, 200) || fail('Please enter the salon’s location.');
  const bookingWhatsapp = normalizePhone(input.bookingWhatsapp) || fail('The WhatsApp Business number does not look right. Example: 0712 345 678');
  if (bookingWhatsapp === ownerWhatsapp) fail('The WhatsApp Business number must be different from the owner’s own WhatsApp number. Clients write to the business number; the reports go to the owner’s number.');
  const phoneNumberId = text(input.phoneNumberId, 40);
  if (phoneNumberId && !/^\d{5,25}$/.test(phoneNumberId)) fail('The Phone number ID from Meta is a number only, for example 123456789012345.');
  const email = text(input.email, 120).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Please enter the email the owner will use to log in.');
  const password = text(input.password, 100) || newPassword();
  if (password.length < 8) fail('The password needs 8 or more characters. Leave it empty to have one made for you.');

  const hours = (Array.isArray(input.hours) ? input.hours : []).map((d) => {
    const weekday = Number(d.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) fail('One of the opening days is not a day of the week.');
    if (!isTime(d.opens) || !isTime(d.closes)) fail(`Please give opening and closing times for ${DAY_NAMES[weekday]}, like 09:00 and 19:00.`);
    if (d.opens >= d.closes) fail(`On ${DAY_NAMES[weekday]} the closing time must be after the opening time.`);
    return { weekday, opens: d.opens, closes: d.closes };
  });
  if (!hours.length) fail('Please tick at least one day the salon is open.');
  if (new Set(hours.map((d) => d.weekday)).size !== hours.length) fail('A day appears twice in the opening hours.');

  const services = (Array.isArray(input.services) ? input.services : []).filter((s) => text(s?.name)).map((s) => {
    const sName = text(s.name, 60);
    const minutes = Number(s.minutes), price = Number(s.price);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 720) fail(`"${sName}": how long it takes must be 5 to 720 minutes.`);
    if (s.price === '' || s.price === null || s.price === undefined || !Number.isInteger(price) || price < 0 || price > 10000000) fail(`"${sName}": please enter the price in KES, as a whole number.`);
    // WhatsApp lists show 24 letters at most, so a long name also needs a short one.
    const shortName = text(s.shortName, 24) || (sName.length > 24 ? sName.slice(0, 24).trim() : '');
    return { name: sName, shortName, minutes, price, perPerson: s.perPerson === true };
  });
  if (!services.length) fail('Please add at least one service with its price.');
  const lower = (v) => v.toLowerCase();
  if (new Set(services.map((s) => lower(s.name))).size !== services.length) fail('Two services have the same name. Please give each service its own name.');

  const artists = (Array.isArray(input.artists) ? input.artists : []).filter((a) => text(a?.name)).map((a) => {
    const aName = text(a.name, 60);
    if (aName.length > 24) fail(`"${aName}": a makeup artist’s name can be 24 letters at most, so it fits the WhatsApp list.`);
    // No list of services = she does every service.
    const does = Array.isArray(a.services) && a.services.length ? a.services.map((n) => {
      const i = services.findIndex((s) => lower(s.name) === lower(text(n, 60)));
      if (i < 0) fail(`${aName}: "${text(n, 60)}" is not one of this salon’s services.`);
      return i;
    }) : services.map((_, i) => i);
    return { name: aName, role: text(a.role, 60), does: [...new Set(does)] };
  });
  if (!artists.length) fail('Please add at least one makeup artist.');
  if (new Set(artists.map((a) => lower(a.name))).size !== artists.length) fail('Two makeup artists have the same name. Please add a surname or initial to tell them apart.');

  return db.tx(async (q) => {
    if (await one(q, 'SELECT 1 AS x FROM admin_users WHERE email = $1', [email])) fail('That login email is already used by another salon. Please use a different email.');
    if (await one(q, 'SELECT 1 AS x FROM salons WHERE booking_whatsapp = $1', [bookingWhatsapp])) fail('That WhatsApp Business number already belongs to another salon. Every salon needs its own number.');
    if (phoneNumberId && await one(q, 'SELECT 1 AS x FROM salons WHERE wa_phone_number_id = $1', [phoneNumberId])) fail('That Phone number ID already belongs to another salon.');
    let slug = slugify(name);
    for (let n = 2; await one(q, 'SELECT 1 AS x FROM salons WHERE slug = $1', [slug]); n++) slug = `${slugify(name)}-${n}`;
    const salon = await one(q,
      `INSERT INTO salons (name, slug, address, contact_phone, booking_whatsapp, owner_name, owner_whatsapp, wa_phone_number_id, wa_access_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [name, slug, location, `+${bookingWhatsapp}`, bookingWhatsapp, ownerName, ownerWhatsapp, phoneNumberId || null, text(input.accessToken, 600) || null]);
    await setHours(q, salon.id, null, hours);
    const serviceIds = [];
    for (const [i, s] of services.entries()) {
      serviceIds.push((await one(q,
        `INSERT INTO services (salon_id, name, short_name, duration_minutes, price_kes, per_person, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [salon.id, s.name, s.shortName, s.minutes, s.price, s.perPerson, i])).id);
    }
    for (const [i, a] of artists.entries()) {
      const row = await one(q, 'INSERT INTO artists (salon_id, name, role, sort_order) VALUES ($1, $2, $3, $4) RETURNING id', [salon.id, a.name, a.role, i]);
      for (const idx of a.does) await q.query('INSERT INTO artist_services (artist_id, service_id) VALUES ($1, $2)', [row.id, serviceIds[idx]]);
    }
    await q.query('INSERT INTO admin_users (salon_id, email, password_hash) VALUES ($1, $2, $3)', [salon.id, email, hashPassword(password)]);
    return { salon, email, password };
  });
}

const days = (from, to, hours) => Array.from({ length: to - from + 1 }, (_, i) => ({ weekday: from + i, ...hours }));

// The demo salon: Glow Beauty Studio, Nairobi.
// Open Monday to Saturday, 9:00 AM to 7:00 PM. Closed on Sundays.
// ownerWhatsapp = where the daily reports go. bookingWhatsapp = the salon's
// WhatsApp number that clients write to. Both can be filled in later in Settings.
export async function seedDemo({ email = 'owner@glowdemo.local', password, ownerWhatsapp = '', bookingWhatsapp = '' } = {}) {
  const pass = password || crypto.randomBytes(6).toString('base64url');
  const salon = await createSalon({
    name: 'Glow Beauty Studio', slug: 'glow-beauty-studio',
    address: 'Nairobi, Kenya', contactPhone: bookingWhatsapp, bookingWhatsapp, ownerName: '', ownerWhatsapp,
    waPhoneNumberId: 'DEMO_PHONE_NUMBER_ID', email, password: pass,
    hours: days(1, 6, { opens: '09:00', closes: '19:00' }),
  });
  // name, name for WhatsApp lists (24 letters at most), minutes, price in KES, per person
  const services = [
    ['Soft Glam Makeup', '', 90, 5000, false],
    ['Full Glam Makeup', '', 120, 8000, false],
    ['Bridal Makeup Trial', '', 120, 6000, false],
    ['Bridal Makeup on Wedding Day', 'Bridal Makeup (Wedding)', 240, 25000, false],
    ['Bridesmaids Makeup', '', 60, 4000, true],
    ['Photoshoot Makeup', '', 120, 7000, false],
    ['Eyebrow Shaping and Tinting', 'Eyebrow Shaping & Tint', 45, 1500, false],
    ['Lash Extensions', '', 90, 3500, false],
  ];
  const serviceIds = [];
  for (const [i, s] of services.entries()) {
    serviceIds.push((await one(db,
      `INSERT INTO services (salon_id, name, short_name, duration_minutes, price_kes, per_person, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [salon.id, s[0], s[1], s[2], s[3], s[4], i])).id);
  }
  const lunch = { breakStart: '13:00', breakEnd: '14:00' };
  const artists = [
    // Grace: Monday to Saturday, 9:00 AM to 7:00 PM, all services.
    { name: 'Grace', role: 'Senior Makeup Artist', does: [0, 1, 2, 3, 4, 5, 6, 7],
      hours: days(1, 6, { opens: '09:00', closes: '19:00', ...lunch }) },
    // Aisha: Tuesday to Saturday, 10:00 AM to 6:00 PM. Soft Glam, Full Glam,
    // Photoshoot Makeup, Eyebrow Shaping and Tinting, Lash Extensions.
    { name: 'Aisha', role: 'Makeup Artist', does: [0, 1, 5, 6, 7],
      hours: days(2, 6, { opens: '10:00', closes: '18:00', ...lunch }) },
  ];
  for (const [i, a] of artists.entries()) {
    const row = await one(db, 'INSERT INTO artists (salon_id, name, role, sort_order) VALUES ($1, $2, $3, $4) RETURNING id',
      [salon.id, a.name, a.role, i]);
    for (const idx of a.does) {
      await db.query('INSERT INTO artist_services (artist_id, service_id) VALUES ($1, $2)', [row.id, serviceIds[idx]]);
    }
    await setHours(db, salon.id, row.id, a.hours);
  }
  return { salon, email, password: pass };
}
