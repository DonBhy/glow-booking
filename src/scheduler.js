// Runs once a minute: sends due reminders and the owner's daily reports.
// Each job is claimed in the database first, so nothing is sent twice even if
// the server restarts or more than one copy of it is running.
import { db, one, rows } from './db.js';
import { now as clockNow } from './clock.js';
import { getAppointment, isOpen } from './bookings.js';
import { sendOwnerReport, sendReminder } from './notify.js';
import { markEndedAsCompleted } from './reports.js';
import { localParts, timeToMinutes } from './time.js';

const MAX_ATTEMPTS = 3;
const REPORT_GRACE_MINUTES = 120; // a report is still sent if the server was down for up to 2 hours
const REMINDER_LATE_MINUTES = 180;

export async function runReminders() {
  const now = clockNow();
  // Free anything left half-done by a crash.
  await db.query(
    `UPDATE reminders SET status = 'pending' WHERE status = 'sending' AND due_at < $1`,
    [new Date(now.getTime() - 10 * 60000)]);
  const due = await rows(db,
    `UPDATE reminders SET status = 'sending', attempts = attempts + 1
      WHERE id IN (SELECT id FROM reminders WHERE status = 'pending' AND due_at <= $1
                    ORDER BY due_at LIMIT 50 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [now]);
  const salons = new Map();
  let sent = 0;
  for (const r of due) {
    const finish = (status, error = null) => db.query(
      `UPDATE reminders SET status = $2, last_error = $3, sent_at = CASE WHEN $2 = 'sent' THEN $4::timestamptz ELSE sent_at END WHERE id = $1`,
      [r.id, status, error, now]);
    try {
      const base = await one(db, 'SELECT salon_id FROM appointments WHERE id = $1', [r.appointment_id]);
      if (!salons.has(base.salon_id)) salons.set(base.salon_id, await one(db, 'SELECT * FROM salons WHERE id = $1', [base.salon_id]));
      const salon = salons.get(base.salon_id);
      const appt = await getAppointment(db, salon.id, r.appointment_id);
      const late = now.getTime() - r.due_at.getTime() > REMINDER_LATE_MINUTES * 60000;
      if (!salon.active || !isOpen(appt) || appt.starts_at <= now || late) { await finish('skipped'); continue; }
      const res = await sendReminder(salon, appt);
      if (res.ok) {
        await finish('sent');
        await db.query('UPDATE appointments SET reminder_sent = true WHERE id = $1', [appt.id]);
        sent++;
      }
      else await finish(r.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', res.error || 'send failed');
    } catch (e) {
      console.error('[scheduler] reminder error', e);
      await finish(r.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', e.message).catch(() => {});
    }
  }
  return sent;
}

export async function runReports() {
  const now = clockNow();
  const salons = await rows(db, "SELECT * FROM salons WHERE active AND owner_whatsapp <> ''");
  let sent = 0;
  for (const salon of salons) {
    const local = localParts(now, salon.timezone);
    for (const kind of ['morning', 'evening']) {
      const at = timeToMinutes(kind === 'morning' ? salon.morning_report_time : salon.evening_report_time);
      if (local.minutes < at || local.minutes >= at + REPORT_GRACE_MINUTES) continue;
      // Only one run per salon, per report, per day can be claimed.
      const claim = await one(db,
        `INSERT INTO report_runs (salon_id, kind, report_date) VALUES ($1, $2, $3::date)
         ON CONFLICT (salon_id, kind, report_date) DO UPDATE
           SET status = 'sending', attempts = report_runs.attempts + 1
           WHERE report_runs.status = 'retry' AND report_runs.attempts < $4
         RETURNING id`, [salon.id, kind, local.dateStr, MAX_ATTEMPTS]);
      if (!claim) continue;
      let res;
      try {
        if (kind === 'evening') await markEndedAsCompleted(salon);
        res = await sendOwnerReport(salon, kind, local.dateStr);
      } catch (e) { res = { ok: false, error: e.message }; }
      await db.query('UPDATE report_runs SET status = $2, error = $3 WHERE id = $1',
        [claim.id, res.ok ? 'sent' : 'retry', res.ok ? null : res.error || 'send failed']);
      if (res.ok) sent++;
    }
  }
  return sent;
}

export async function tick() {
  const reminders = await runReminders();
  const reports = await runReports();
  // Tidy up: forget handled message ids and expired logins after a while.
  await db.query('DELETE FROM inbound_messages WHERE received_at < $1', [new Date(clockNow().getTime() - 14 * 86400000)]);
  await db.query('DELETE FROM sessions WHERE expires_at < $1', [clockNow()]);
  return { reminders, reports };
}

export function startScheduler(everyMs = 60000) {
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try { await tick(); } catch (e) { console.error('[scheduler] tick failed', e); } finally { busy = false; }
  };
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  setTimeout(run, 3000).unref?.();
  return () => clearInterval(timer);
}
