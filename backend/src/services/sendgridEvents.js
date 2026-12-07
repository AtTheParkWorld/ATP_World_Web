/**
 * SendGrid Event Webhook helpers.
 *
 * SendGrid POSTs an array of events (delivered, bounce, dropped, open,
 * click, spam_report, unsubscribe, …) to our /api/sendgrid/events
 * endpoint. We store each event in the `email_events` table so the
 * admin panel can show per-member delivery history and we can see when
 * something that looked like "sent" actually got dropped at the ISP.
 *
 * Security: when SENDGRID_WEBHOOK_PUBLIC_KEY is set, we verify SendGrid's
 * signed-webhook headers (ECDSA over timestamp + raw body). Without a
 * key, we fall back to a shared-secret query param (?key=<ADMIN_SETUP_KEY>)
 * so random internet traffic can't poison the event log.
 */

const crypto = require('crypto');
const { query } = require('../db');

/**
 * Verify SendGrid's "Signed Event Webhook" headers.
 *
 * Returns { ok:true } when the signature matches, or
 *         { ok:false, reason } otherwise.
 *
 * NOTE: `rawBody` MUST be the exact byte sequence SendGrid posted —
 * mount the route with express.raw() before express.json() or
 * verification will fail (JSON.stringify re-ordering keys etc).
 */
function verifySignature(rawBody, headers) {
  const pubKey = process.env.SENDGRID_WEBHOOK_PUBLIC_KEY;
  if (!pubKey) {
    return { ok: false, reason: 'SENDGRID_WEBHOOK_PUBLIC_KEY not configured' };
  }
  const signature = headers['x-twilio-email-event-webhook-signature'];
  const timestamp = headers['x-twilio-email-event-webhook-timestamp'];
  if (!signature || !timestamp) {
    return { ok: false, reason: 'Missing signed-webhook headers' };
  }
  // Reject anything older than 10 minutes — guards against replay even if
  // the signature is valid. SendGrid resends within seconds of a drop.
  const nowSec = Math.floor(Date.now() / 1000);
  const tsSec  = parseInt(timestamp, 10);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 600) {
    return { ok: false, reason: 'Timestamp outside 10-minute window' };
  }

  try {
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody || '', 'utf8');
    const payload = Buffer.concat([Buffer.from(timestamp, 'utf8'), bodyBuf]);
    // SendGrid posts an ECDSA public key in PEM (SPKI) or raw base64 DER.
    // Normalise to PEM form so createPublicKey accepts it.
    const pem = pubKey.includes('BEGIN PUBLIC KEY')
      ? pubKey
      : '-----BEGIN PUBLIC KEY-----\n' + pubKey.replace(/\s+/g, '').match(/.{1,64}/g).join('\n') + '\n-----END PUBLIC KEY-----';
    const key = crypto.createPublicKey(pem);
    const sigBuf = Buffer.from(signature, 'base64');
    const verifier = crypto.createVerify('sha256');
    verifier.update(payload);
    verifier.end();
    const ok = verifier.verify(key, sigBuf);
    return ok ? { ok: true } : { ok: false, reason: 'Signature mismatch' };
  } catch (err) {
    return { ok: false, reason: 'Verify error: ' + err.message };
  }
}

/**
 * Insert a batch of SendGrid events. Returns { inserted, skipped }.
 * Uses ON CONFLICT (sg_event_id) DO NOTHING so SendGrid's own replay/
 * retry behaviour never duplicates rows.
 *
 * Each event shape (SendGrid v3):
 *   {
 *     email, timestamp, event, 'smtp-id', sg_event_id, sg_message_id,
 *     reason, status, response, attempt, category, type
 *   }
 */
async function storeEvents(events) {
  if (!Array.isArray(events) || !events.length) return { inserted: 0, skipped: 0 };
  let inserted = 0, skipped = 0;
  for (const ev of events) {
    try {
      const email       = String(ev.email || '').toLowerCase().trim();
      const eventType   = String(ev.event || 'unknown').toLowerCase();
      const sgEventId   = ev.sg_event_id || null;
      const sgMessageId = ev.sg_message_id || null;
      const smtpId      = ev['smtp-id'] || ev.smtp_id || null;
      const reason      = ev.reason || ev.type || null;
      const status      = ev.status || null;
      const response    = ev.response || null;
      const attempt     = ev.attempt != null ? parseInt(ev.attempt, 10) : null;
      const category    = Array.isArray(ev.category)
        ? ev.category
        : (ev.category ? [String(ev.category)] : null);
      const tsSec = parseInt(ev.timestamp, 10);
      const timestamp = Number.isFinite(tsSec)
        ? new Date(tsSec * 1000).toISOString()
        : new Date().toISOString();

      if (!email) { skipped++; continue; }

      // Best-effort member link — null when the address doesn't match
      // an ATP member (team addresses, test emails, etc.).
      const memberRow = await query(
        'SELECT id FROM members WHERE LOWER(email)=$1 LIMIT 1',
        [email]
      );
      const memberId = memberRow.rows[0] ? memberRow.rows[0].id : null;

      const ins = await query(
        `INSERT INTO email_events
          (email, member_id, event_type, smtp_id, sg_event_id, sg_message_id,
           reason, status, response, attempt, category, timestamp, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (sg_event_id) DO NOTHING
         RETURNING id`,
        [email, memberId, eventType, smtpId, sgEventId, sgMessageId,
         reason, status, response, attempt, category, timestamp, ev]
      );
      if (ins.rows.length) inserted++;
      else skipped++;
    } catch (err) {
      console.error('[sendgridEvents] insert error:', err.message);
      skipped++;
    }
  }
  return { inserted, skipped };
}

/**
 * Call SendGrid's Suppression Management API. Used by the admin UI to
 * list + remove bounces/blocks/spam-reports/invalid entries.
 *
 * list ∈ 'bounces' | 'blocks' | 'spam_reports' | 'invalid_emails'
 */
async function listSuppressions(list, limit = 50) {
  if (!process.env.SENDGRID_API_KEY) {
    return { ok: false, reason: 'SENDGRID_API_KEY not set' };
  }
  const safeList = ['bounces', 'blocks', 'spam_reports', 'invalid_emails'];
  if (!safeList.includes(list)) {
    return { ok: false, reason: 'invalid list: ' + list };
  }
  try {
    const res = await fetch(
      `https://api.sendgrid.com/v3/suppression/${list}?limit=${Math.min(500, limit)}`,
      { headers: { Authorization: 'Bearer ' + process.env.SENDGRID_API_KEY } }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, reason: `HTTP ${res.status}: ${body.slice(0, 200)}` };
    }
    return { ok: true, data: await res.json() };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

async function removeSuppression(list, email) {
  if (!process.env.SENDGRID_API_KEY) {
    return { ok: false, reason: 'SENDGRID_API_KEY not set' };
  }
  const safeList = ['bounces', 'blocks', 'spam_reports', 'invalid_emails'];
  if (!safeList.includes(list)) {
    return { ok: false, reason: 'invalid list: ' + list };
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, reason: 'invalid email' };
  }
  try {
    const res = await fetch(
      `https://api.sendgrid.com/v3/suppression/${list}/${encodeURIComponent(email)}`,
      { method: 'DELETE', headers: { Authorization: 'Bearer ' + process.env.SENDGRID_API_KEY } }
    );
    if (!res.ok && res.status !== 204) {
      const body = await res.text().catch(() => '');
      return { ok: false, reason: `HTTP ${res.status}: ${body.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

module.exports = {
  verifySignature,
  storeEvents,
  listSuppressions,
  removeSuppression,
};
