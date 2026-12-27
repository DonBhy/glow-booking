// Messages the system starts by itself: reminders, updates made by the salon,
// and owner reports. WhatsApp only allows free messages within 24 hours of the
// person's last message; after that an approved template must be used.
import { db, one } from './db.js';
import { now as clockNow } from './clock.js';
import * as wa from './whatsapp/client.js';
import * as copy from './copy.js';
import { buildReport, chunk } from './reports.js';

const WINDOW_MS = 24 * 3600 * 1000 - 2 * 60 * 1000;
const OUTSIDE_WINDOW = 131047;

export const inWindow = (lastInbound) =>
  Boolean(lastInbound) && clockNow().getTime() - new Date(lastInbound).getTime() < WINDOW_MS;

async function smartSend(salon, waId, lastInbound, sessionPayload, templatePayload, kind) {
  if (inWindow(lastInbound)) {
    const r = await wa.send(salon, waId, sessionPayload, kind);
    if (r.ok || r.code !== OUTSIDE_WINDOW) return r;
  }
  return wa.send(salon, waId, templatePayload, `${kind}:template`);
}

// Reminders are started by the system, so they always go out as the approved
// WhatsApp utility template, whether or not the client wrote recently.
export const sendReminder = (salon, appt) =>
  wa.send(salon, appt.client_wa_id, copy.reminderTemplate(salon, appt), 'reminder:template');

// what: 'confirmed' | 'moved' | 'cancelled' - used when the salon makes the change.
export const sendUpdateBySalon = (salon, appt, what) =>
  smartSend(salon, appt.client_wa_id, appt.client_last_inbound_at,
    copy.updateBySalon(salon, appt, what), copy.updateTemplate(salon, appt, what), `update:${what}`);

export async function sendReportText(salon, kind, dateStr) {
  const report = await buildReport(salon, kind, dateStr);
  if (kind === 'morning' && report.empty) return wa.send(salon, salon.owner_whatsapp, copy.morningEmpty(report, dateStr), 'report:morning');
  let last = { ok: true };
  for (const part of chunk(report.text)) {
    last = await wa.send(salon, salon.owner_whatsapp, wa.text(part), `report:${kind}`);
    if (!last.ok) break;
  }
  return last;
}

export async function sendOwnerReport(salon, kind, dateStr) {
  if (!salon.owner_whatsapp) return { ok: false, error: 'No owner WhatsApp number set' };
  const owner = await one(db, 'SELECT last_inbound_at FROM clients WHERE salon_id = $1 AND wa_id = $2',
    [salon.id, salon.owner_whatsapp]);
  if (inWindow(owner?.last_inbound_at)) {
    const r = await sendReportText(salon, kind, dateStr);
    if (r.ok || r.code !== OUTSIDE_WINDOW) return r;
  }
  // Outside the window each report goes out whole, as its own approved template.
  const report = await buildReport(salon, kind, dateStr);
  if (kind === 'morning') return wa.send(salon, salon.owner_whatsapp, copy.morningTemplate(salon, report, dateStr), 'report:morning:template');
  return wa.send(salon, salon.owner_whatsapp, copy.eveningTemplate(salon, report, dateStr), 'report:evening:template');
}
