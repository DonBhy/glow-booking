// A small made-up salon used by the older tests: three artists, six services,
// open every day (Mon to Sat 8 AM to 7 PM, Sunday 10 AM to 4 PM), no breaks.
import { db, one } from '../src/db.js';
import { createSalon } from '../src/salons.js';

export async function seedFixture() {
  const salon = await createSalon({
    name: 'Glow Studio Nairobi', slug: 'glow-studio-test',
    address: 'Demo address: 2nd Floor, Example Plaza, Westlands, Nairobi',
    contactPhone: '0700 000 000', ownerName: 'Demo Owner', ownerWhatsapp: '254700000001',
    waPhoneNumberId: 'TEST_PHONE_NUMBER_ID', email: 'owner@glowtest.local', password: 'test-password',
  });
  // The older tests were written before the cleaning gap and the 60-day limit.
  await db.query('UPDATE salons SET gap_minutes = 0, booking_days_ahead = 30, change_notice_minutes = 120 WHERE id = $1', [salon.id]);
  salon.gap_minutes = 0; salon.booking_days_ahead = 30; salon.change_notice_minutes = 120;
  const services = [
    ['Soft Glam', 60, 3500], ['Full Glam', 90, 5000], ['Bridal Makeup', 120, 15000],
    ['Bridal Trial', 90, 6000], ['Photoshoot Makeup', 90, 6500], ['Graduation Glam', 60, 4000],
  ];
  const serviceIds = [];
  for (const [i, s] of services.entries()) {
    serviceIds.push((await one(db,
      'INSERT INTO services (salon_id, name, duration_minutes, price_kes, sort_order) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [salon.id, s[0], s[1], s[2], i])).id);
  }
  const artists = [['Achieng', [0, 1, 2, 3, 4, 5]], ['Wanjiru', [0, 1, 4, 5]], ['Zawadi', [0, 1, 4]]];
  for (const [i, [name, does]] of artists.entries()) {
    const a = await one(db, 'INSERT INTO artists (salon_id, name, sort_order) VALUES ($1, $2, $3) RETURNING id', [salon.id, name, i]);
    for (const idx of does) {
      await db.query('INSERT INTO artist_services (artist_id, service_id) VALUES ($1, $2)', [a.id, serviceIds[idx]]);
    }
  }
  return { salon };
}
