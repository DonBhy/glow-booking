// Receives messages from the WhatsApp Cloud API.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { db, one } from '../db.js';
import { handleInbound } from '../bot.js';

// GET: Meta checks the webhook once, when you connect it.
export function verifyWebhook(req, res) {
  const q = req.query;
  if (q['hub.mode'] === 'subscribe' && config.waVerifyToken && q['hub.verify_token'] === config.waVerifyToken) {
    return res.status(200).send(String(q['hub.challenge'] || ''));
  }
  return res.sendStatus(403);
}

// Every real message is signed by Meta with the app secret.
export function signatureOk(rawBody, header, secret = config.waAppSecret) {
  if (!secret || !header || !rawBody) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Pulls the useful parts out of a webhook body: one item per incoming message.
export function parseWebhook(body) {
  const out = [];
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      if (change.field !== 'messages' || !v.metadata?.phone_number_id) continue;
      for (const m of v.messages || []) {
        const contact = (v.contacts || []).find((x) => x.wa_id === m.from) || v.contacts?.[0];
        const item = { phoneNumberId: v.metadata.phone_number_id, id: m.id, from: m.from, profileName: contact?.profile?.name || '' };
        if (m.type === 'text') item.text = m.text?.body || '';
        else if (m.type === 'interactive') item.replyId = m.interactive?.button_reply?.id || m.interactive?.list_reply?.id || '';
        else if (m.type === 'button') item.replyId = m.button?.payload || '';   // template quick-reply button
        else item.text = '';                                                    // photo, voice note and so on
        if (item.id && item.from) out.push(item);
      }
    }
  }
  return out;
}

export async function receiveWebhook(req, res) {
  if (!signatureOk(req.rawBody, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  res.sendStatus(200); // answer Meta straight away, then do the work
  for (const item of parseWebhook(req.body)) {
    try {
      // The receiving WhatsApp number tells us which salon the message is for.
      const salon = await one(db, 'SELECT * FROM salons WHERE wa_phone_number_id = $1 AND active', [item.phoneNumberId]);
      if (!salon) { console.warn(`[webhook] no salon for number id ${item.phoneNumberId}`); continue; }
      await handleInbound(salon, item);
    } catch (e) {
      console.error('[webhook] error', e);
    }
  }
}
