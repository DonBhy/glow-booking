// Sends messages through the WhatsApp Cloud API. In mock mode nothing leaves
// the server; messages are kept in memory so the simulator and tests can read them.
import { config } from '../config.js';
import { db } from '../db.js';
import { now as clockNow } from '../clock.js';

export const mockOutbox = [];
let mockCounter = 0;

const clip = (s, n) => {
  s = String(s ?? '');
  return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + '…';
};
// Template variables may not contain new lines, tabs or long runs of spaces.
const param = (s) => clip(String(s ?? '').replace(/[\n\r\t]+/g, ' ').replace(/ {4,}/g, '   ').trim() || '-', 300);

// ---- message builders (WhatsApp limits are applied here) ----
export const text = (body) => ({ type: 'text', text: { preview_url: false, body: clip(body, 4096) } });

// Up to 3 buttons, each title up to 20 characters.
export const buttons = (body, btns) => ({
  type: 'interactive',
  interactive: {
    type: 'button',
    body: { text: clip(body, 1024) },
    action: { buttons: btns.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: clip(b.title, 20) } })) },
  },
});

// Up to 10 rows, row title up to 24 characters, description up to 72.
export const list = (body, button, items) => ({
  type: 'interactive',
  interactive: {
    type: 'list',
    body: { text: clip(body, 4096) },
    action: {
      button: clip(button, 20),
      sections: [{
        title: clip(button, 24),
        rows: items.slice(0, 10).map((r) => ({
          id: r.id, title: clip(r.title, 24), ...(r.description ? { description: clip(r.description, 72) } : {}),
        })),
      }],
    },
  },
});

// An approved template, for messages sent more than 24 hours after the
// person last wrote to the salon. payloads = what each quick-reply button sends back.
export const template = (name, bodyParams, payloads = []) => ({
  type: 'template',
  template: {
    name,
    language: { code: config.templateLang },
    components: [
      { type: 'body', parameters: bodyParams.map((t) => ({ type: 'text', text: param(t) })) },
      ...payloads.map((p, i) => ({
        type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: p }],
      })),
    ],
  },
});

// Returns a list of WhatsApp limit problems in a message (empty = fine).
export function limitProblems(p) {
  const out = [];
  if (p.type === 'text' && p.text.body.length > 4096) out.push('text too long');
  if (p.type === 'interactive') {
    const i = p.interactive;
    if (i.type === 'button') {
      if (i.body.text.length > 1024) out.push('button body too long');
      const b = i.action.buttons;
      if (!b.length || b.length > 3) out.push('needs 1 to 3 buttons');
      for (const x of b) if (!x.reply.title || x.reply.title.length > 20) out.push(`button title: ${x.reply.title}`);
      if (new Set(b.map((x) => x.reply.title)).size !== b.length) out.push('button titles repeat');
    }
    if (i.type === 'list') {
      const r = i.action.sections.flatMap((s) => s.rows);
      if (!r.length || r.length > 10) out.push('needs 1 to 10 rows');
      if (i.action.button.length > 20) out.push('list button too long');
      for (const x of r) {
        if (!x.title || x.title.length > 24) out.push(`row title: ${x.title}`);
        if ((x.description || '').length > 72) out.push(`row description: ${x.description}`);
        if (x.id.length > 200) out.push('row id too long');
      }
      if (new Set(r.map((x) => x.id)).size !== r.length) out.push('row ids repeat');
    }
  }
  return out;
}

export async function send(salon, to, payload, kind = 'chat') {
  let result;
  if (config.waMode !== 'live') {
    const problems = limitProblems(payload);
    if (problems.length) throw new Error(`WhatsApp limit problem: ${problems.join('; ')}`);
    const id = `mock.${++mockCounter}`;
    mockOutbox.push({ id, salonId: salon.id, to, kind, payload, at: clockNow().toISOString() });
    if (mockOutbox.length > 3000) mockOutbox.splice(0, 1000);
    result = { ok: true, id };
  } else {
    try {
      const res = await fetch(
        `https://graph.facebook.com/${config.graphVersion}/${salon.wa_phone_number_id}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${salon.wa_access_token || config.waToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...payload }),
          signal: AbortSignal.timeout(15000),
        });
      const json = await res.json().catch(() => ({}));
      result = res.ok
        ? { ok: true, id: json.messages?.[0]?.id }
        : { ok: false, code: json.error?.code, error: json.error?.message || `HTTP ${res.status}` };
    } catch (e) {
      result = { ok: false, error: e.message };
    }
  }
  // The log keeps what kind of message went out and whether it worked, not its words.
  await db.query(
    `INSERT INTO message_log (salon_id, wa_id, kind, message_type, wa_message_id, ok, error) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [salon.id, to, kind, payload.type, result.id || null, result.ok, result.error || null]).catch(() => {});
  if (!result.ok) console.error(`[whatsapp] send failed (${kind}) to salon ${salon.id}: ${result.error}`);
  return result;
}
