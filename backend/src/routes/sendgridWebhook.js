/**
 * POST /api/sendgrid/events — webhook destination for SendGrid's
 * Event Webhook. Public (SendGrid can't send bearer tokens) but
 * gated on either signed-webhook verification OR a shared-secret
 * query param so random traffic can't poison the event log.
 *
 * Mounted in server.js with express.raw() so we can verify the
 * signature against the EXACT bytes SendGrid signed — not a
 * JSON.parse → re-stringify roundtrip, which would reorder keys and
 * break verification.
 */

const express = require('express');
const router = express.Router();
const sg = require('../services/sendgridEvents');

// SendGrid may send either an array of events (normal) or occasionally a
// single object. Normalise. Max payload is capped at ~5MB of JSON.
function parseBody(req) {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : (req.body || '');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (err) {
    const e = new Error('Invalid JSON payload');
    e.status = 400;
    throw e;
  }
}

async function handler(req, res) {
  try {
    // ── Auth: prefer signed-webhook, fall back to shared secret ──
    let authed = false;
    let authReason = '';
    const pubKey = process.env.SENDGRID_WEBHOOK_PUBLIC_KEY;
    const setupKey = process.env.ADMIN_SETUP_KEY;

    if (pubKey) {
      const v = sg.verifySignature(req.body, req.headers);
      if (v.ok) { authed = true; }
      else { authReason = 'signature: ' + v.reason; }
    }

    // Shared-secret fallback: ?key=<ADMIN_SETUP_KEY>
    // Only usable when signed-webhook isn't configured OR when the signed
    // check already failed — operators can rotate to signed verification
    // without taking the webhook down.
    if (!authed && setupKey && req.query && req.query.key === setupKey) {
      authed = true;
    }

    if (!authed) {
      // When nothing is configured, return 503 so SendGrid retries +
      // the admin notices on their dashboard.
      if (!pubKey && !setupKey) {
        return res.status(503).json({ error: 'Webhook not configured (missing SENDGRID_WEBHOOK_PUBLIC_KEY or ADMIN_SETUP_KEY)' });
      }
      return res.status(401).json({ error: 'Unauthorized', detail: authReason || 'bad shared key' });
    }

    const events = parseBody(req);
    const result = await sg.storeEvents(events);
    res.json({ ok: true, received: events.length, ...result });
  } catch (err) {
    console.error('[sendgridWebhook]', err);
    const status = err.status || 500;
    res.status(status).json({ error: err.message || 'webhook error' });
  }
}

router.post('/events', handler);

module.exports = router;
module.exports.handler = handler;
