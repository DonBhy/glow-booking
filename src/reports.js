// The owner's morning and evening reports.
import { serviceLabel } from './copy.js';
import { db, one } from './db.js';
import { apptLocal, dayRange, listAppointments } from './bookings.js';
import { now as clockNow } from './clock.js';
import { addDays, fmtDayLong, fmtMinutes, timeToMinutes, zonedToUtc } from './time.js';

const first = (name) => (name || '').trim().split(/\s+/)[0] || '';
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const money = (kes) => `KES ${Number(kes).toLocaleString('en-KE')}`;
const dayNoYear = (dateStr) => fmtDayLong(dateStr).replace(/,? \d{4}$/, ''); // Friday, 27 November

// The numbers behind the morning report.
export async function morningFacts(salon, dateStr) {
  const [from, to] = dayRange(salon, dateStr);
  const appts = (await listAppointments(db, salon.id, from, to, { includeCancelled: false }))
    .filter((a) => a.status !== 'no_show');
  // "Since yesterday evening" = since yesterday's evening report (8:00 PM), up to this report.
  const since = zonedToUtc(addDays(dateStr, -1), timeToMinutes(salon.evening_report_time), salon.timezone);
  const until = new Date(Math.min(clockNow().getTime(), to.getTime()));
  const changes = await one(db,
    `SELECT count(*) FILTER (WHERE created_at >= $2 AND created_at <= $3 AND rescheduled_from IS NULL)::int AS made,
            count(*) FILTER (WHERE status = 'cancelled' AND cancelled_at >= $2 AND cancelled_at <= $3)::int AS cancelled
       FROM appointments WHERE salon_id = $1`, [salon.id, since, until]);
  const time = (a) => fmtMinutes(apptLocal(salon, a).minutes);
  const who = (a) => first(a.client_name) || 'Client';
  const waiting = appts.filter((a) => a.status === 'confirmed' && !a.client_confirmed_at);
  const perArtist = new Map();
  for (const a of appts) perArtist.set(a.artist_name, (perArtist.get(a.artist_name) || 0) + 1);
  const most = Math.max(0, ...perArtist.values());
  const busiest = [...perArtist].filter(([, n]) => n === most).map(([name]) => name);
  return {
    title: `GOOD MORNING, ${salon.name.toUpperCase()}`,
    today: dayNoYear(dateStr),
    total: appts.length,
    revenue: money(appts.reduce((sum, a) => sum + (a.price_kes || 0), 0)),
    made: changes.made, cancelled: changes.cancelled, unconfirmed: waiting.length,
    first: appts.length ? `${time(appts[0])} — ${serviceLabel(appts[0])} — ${who(appts[0])} — Makeup Artist: ${appts[0].artist_name}` : '',
    busiest: appts.length ? `${busiest.join(' and ')} — ${plural(most, 'appointment')}${busiest.length > 1 ? ' each' : ''}` : '',
    followUp: waiting.map((a) => `${who(a)} — ${time(a)} — Not confirmed`),
  };
}

// 7:30 AM: the day at a glance, in the owner's own format.
export async function morningReport(salon, dateStr) {
  const f = await morningFacts(salon, dateStr);
  const head = [f.title, '', `Today: ${f.today}`, ''];
  if (!f.total) {
    return {
      facts: f, empty: true,
      text: [...head, 'You have no appointments booked for today.', '',
        'Would you like to view tomorrow’s bookings or update your services?'].join('\n'),
      summary: 'You have no appointments booked for today.',
    };
  }
  const out = [...head,
    `Appointments today: ${f.total}`,
    `Expected revenue: ${f.revenue}`,
    `New bookings since yesterday: ${f.made}`,
    `Cancellations: ${f.cancelled}`,
    `Unconfirmed appointments: ${f.unconfirmed}`,
    '', 'First appointment:', f.first,
    '', `Busiest makeup artist: ${f.busiest}`,
    '', 'Clients to follow up:',
    ...(f.followUp.length ? f.followUp.map((l) => `- ${l}`) : ['None. Every client has confirmed.']),
  ];
  return { facts: f, empty: false, text: out.join('\n'), summary: `Appointments today: ${f.total}. Unconfirmed: ${f.unconfirmed}.` };
}

// Tomorrow's bookings, for the button under an empty morning report.
export async function dayList(salon, dateStr) {
  const [from, to] = dayRange(salon, dateStr);
  const appts = await listAppointments(db, salon.id, from, to, { includeCancelled: false });
  const head = `Bookings for ${dayNoYear(dateStr)}`;
  if (!appts.length) return `${head}\n\nThere are no bookings for this day yet.`;
  return [head, '', `Appointments: ${appts.length}`, '',
    ...appts.map((a) => `- ${fmtMinutes(apptLocal(salon, a).minutes)} — ${serviceLabel(a)} — ${first(a.client_name) || 'Client'} — Makeup Artist: ${a.artist_name}`)].join('\n');
}

// An appointment that has ended and was not marked No-show counts as completed.
const done = (a, now) => a.status === 'completed' || (a.status === 'confirmed' && a.ends_at <= now);
// "Grace — 6 appointments"; two level at the top are both named.
function top(names, word) {
  const tally = new Map();
  for (const n of names) tally.set(n, (tally.get(n) || 0) + 1);
  const most = Math.max(0, ...tally.values());
  if (!most) return 'None';
  const best = [...tally].filter(([, n]) => n === most).map(([name]) => name);
  return `${best.join(' and ')} — ${plural(most, word)}${best.length > 1 ? ' each' : ''}`;
}
const revenue = (appts) => money(appts.reduce((sum, a) => sum + (a.price_kes || 0), 0));

// The numbers behind the evening report.
export async function eveningFacts(salon, dateStr) {
  const now = clockNow();
  const [from, to] = dayRange(salon, dateStr);
  const today = (await listAppointments(db, salon.id, from, to)).filter((a) => a.status !== 'rescheduled');
  const completed = today.filter((a) => done(a, now));
  const cancelled = today.filter((a) => a.status === 'cancelled');
  const noShow = today.filter((a) => a.status === 'no_show');
  const tomorrowStr = addDays(dateStr, 1);
  const [tFrom, tTo] = dayRange(salon, tomorrowStr);
  const tomorrow = await listAppointments(db, salon.id, tFrom, tTo, { includeCancelled: false });
  const who = (a) => first(a.client_name) || 'Client';
  return {
    title: `EVENING SUMMARY — ${salon.name.toUpperCase()}`,
    today: dayNoYear(dateStr),
    any: today.length > 0,
    completed: completed.length, cancelled: cancelled.length, noShow: noShow.length,
    revenue: revenue(completed),
    topService: top(completed.map((a) => a.service_name), 'booking'),
    bestArtist: top(completed.map((a) => a.artist_name), 'appointment'),
    tomorrow: plural(tomorrow.length, 'appointment'),
    tomorrowRevenue: revenue(tomorrow),
    tomorrowStr,
    followUp: today.filter((a) => a.status === 'no_show' || a.status === 'cancelled')
      .map((a) => `${who(a)} — ${serviceLabel(a)} — ${a.status === 'no_show' ? 'did not attend' : 'cancelled'}`),
  };
}

// 8:00 PM: how today went and what tomorrow holds, in the owner's own format.
export async function eveningReport(salon, dateStr) {
  const f = await eveningFacts(salon, dateStr);
  const head = [f.title, '', f.today, ''];
  const tail = [`Tomorrow: ${f.tomorrow}`, `Expected revenue: ${f.tomorrowRevenue}`];
  if (!f.any) return { facts: f, empty: true, text: [...head, 'No appointments were completed today.', '', ...tail].join('\n') };
  const out = [...head,
    `Completed appointments: ${f.completed}`,
    `Cancelled appointments: ${f.cancelled}`,
    `No-shows: ${f.noShow}`,
    `Revenue booked today: ${f.revenue}`,
    '', `Top service: ${f.topService}`,
    `Best-performing makeup artist: ${f.bestArtist}`,
    '', ...tail,
    '', 'Clients to follow up:',
    ...(f.followUp.length ? f.followUp.map((l) => `- ${l}`) : ['None.']),
  ];
  return { facts: f, empty: false, text: out.join('\n') };
}

// Just before the evening report: appointments that have ended and are still
// "Confirmed" become "Completed". The salon can change one to No-show afterwards.
export const markEndedAsCompleted = (salon) => db.query(
  `UPDATE appointments SET status = 'completed', updated_at = $2
    WHERE salon_id = $1 AND status = 'confirmed' AND ends_at <= $2`, [salon.id, clockNow()]);

export const buildReport = (salon, kind, dateStr) =>
  (kind === 'evening' ? eveningReport(salon, dateStr) : morningReport(salon, dateStr));

// WhatsApp text messages hold 4096 characters; long reports are split on line breaks.
export function chunk(textBody, size = 3800) {
  const parts = [];
  let cur = '';
  for (const l of textBody.split('\n')) {
    if (cur && cur.length + l.length + 1 > size) { parts.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + l.slice(0, size);
  }
  if (cur) parts.push(cur);
  return parts;
}
