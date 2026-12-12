const router = require('express').Router();
const crypto = require('crypto');
const { query, transaction } = require('../db');
const { authenticate, requireAdmin } = require('../middleware/auth');
const emailService = require('../services/email');
const billing = require('../services/billing');
const refunds = require('../services/refunds');
const livestreamNotify = require('../services/livestreamNotify');
const hubChallenges = require('../services/hubChallenges');

// ── Helpers ─────────────────────────────────────────────────────
// Builds the QR payload + token for a confirmed booking. Used in three
// places: free booking, post-points-payment, post-Stripe-webhook.
function _buildQrPayload(member, session, qrToken) {
  return JSON.stringify({
    id:       member.member_number,
    name:     `${member.first_name} ${member.last_name}`,
    email:    member.email,
    session:  session.name,
    dayTime:  new Date(session.scheduled_at).toLocaleString('en-AE', {
      weekday: 'short', day: 'numeric', month: 'short',
      hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dubai',
    }),
    loc:      session.location,
    booked:   new Date().toISOString(),
    token:    qrToken,
  });
}

// Resolves whether a session is paid + the price options. A session is
// considered paid if either price > 0 or price_points > 0; falls back to
// the legacy session_type='paid' marker if both numbers are zero (so old
// rows with no per-row prices still behave the same way).
function _sessionPricing(session) {
  const priceCurrency = Number(session.price || 0);
  const pricePoints   = parseInt(session.price_points || 0, 10) || 0;
  const isPaid = (priceCurrency > 0 || pricePoints > 0) ||
                 (session.session_type === 'paid' && priceCurrency > 0);
  return {
    is_paid:        isPaid,
    points_price:   pricePoints,
    currency_price: priceCurrency,
    currency_code:  (session.currency_code || 'AED').toUpperCase(),
    accepts_points: pricePoints > 0,
    accepts_stripe: priceCurrency > 0,
  };
}

// ── POST /api/bookings ─────────────────────────────────────────
// Two paths:
//   • free session  → confirm immediately + return QR (legacy behaviour)
//   • paid session  → create booking with status='pending_payment', no
//     QR yet, return payment_options for the frontend to choose between
//     points and Stripe. Caller then hits /pay-with-points or /checkout.
router.post('/', authenticate, async (req, res, next) => {
  try {
    const { session_id } = req.body;
    if (!session_id) return res.status(400).json({ error: 'session_id required' });
    // Team sports: the member picks which court they're playing on
    // (founder 2026-08-30). Optional — sessions without courts, and
    // older clients that don't send it, book exactly as before.
    const requestedCourt = typeof req.body.court_name === 'string'
      ? req.body.court_name.trim()
      : null;

    const { rows: sRows } = await query(
      `SELECT s.id, s.name, s.scheduled_at, s.location, s.session_type,
              s.price, s.price_points, s.currency_code,
              s.capacity, s.status, s.points_reward,
              s.sponsor_name, s.sponsor_logo_url, s.sponsor_url,
              s.sport_type, s.required_levels,
              t.name AS tribe_name, c.name AS city_name
       FROM sessions s
       LEFT JOIN tribes t ON t.id=s.tribe_id
       LEFT JOIN cities c ON c.id=s.city_id
       WHERE s.id=$1`,
      [session_id]
    ).catch(async (e) => {
      // Pre-migration fallback: price_points / currency_code / sponsor_* /
      // sport_type / required_levels don't all exist on every deploy yet.
      if (e.code === '42703') {
        return query(
          `SELECT s.id, s.name, s.scheduled_at, s.location, s.session_type,
                  s.price, 0 AS price_points, NULL AS currency_code,
                  s.capacity, s.status, s.points_reward,
                  NULL AS sponsor_name, NULL AS sponsor_logo_url, NULL AS sponsor_url,
                  NULL AS sport_type, NULL AS required_levels,
                  t.name AS tribe_name, c.name AS city_name
           FROM sessions s
           LEFT JOIN tribes t ON t.id=s.tribe_id
           LEFT JOIN cities c ON c.id=s.city_id
           WHERE s.id=$1`, [session_id]);
      }
      throw e;
    });
    if (!sRows.length) return res.status(404).json({ error: 'Session not found' });
    const session = sRows[0];

    if (session.status !== 'upcoming') {
      return res.status(400).json({ error: 'Session is no longer available for booking' });
    }

    // 30x30 Challenges (founder 2026-10-19): the final isn't bookable, team
    // challenge slots need a team first, one slot per day per challenge.
    const hcBlock = await hubChallenges.bookingGate(session_id, req.member.id);
    if (hcBlock) return res.status(hcBlock.status).json(hcBlock.body);

    // Corporate-exclusive gate (Phase 3): only employees of the target
    // company can book a corporate-only session. Check is_active +
    // not frozen + not soft-deleted. Wrapped in try/catch so pre-migration
    // DBs (no is_corporate_only column / no corporate_employees table)
    // silently fall through to allow booking.
    try {
      const { rows: corpCheck } = await query(
        `SELECT s.id, s.corporate_account_id, s.is_corporate_only
           FROM sessions s WHERE s.id=$1 AND COALESCE(s.is_corporate_only,false)=true LIMIT 1`,
        [session_id]
      );
      if (corpCheck.length) {
        const cs = corpCheck[0];
        if (!cs.corporate_account_id) {
          return res.status(400).json({ error: 'Session is misconfigured. Contact ATP support.' });
        }
        const { rows: empCheck } = await query(
          `SELECT id, is_active, frozen_at, deleted_at FROM corporate_employees
            WHERE corporate_account_id=$1 AND member_id=$2 LIMIT 1`,
          [cs.corporate_account_id, req.member.id]
        );
        if (!empCheck.length || empCheck[0].deleted_at || empCheck[0].frozen_at || !empCheck[0].is_active) {
          return res.status(403).json({ error: 'This session is exclusive to a specific company. You do not have access.' });
        }
      }
    } catch (e) {
      if (e.code !== '42703' && e.code !== '42P01') throw e;
      // Pre-migration: column or table missing — allow booking through.
    }

    // Level gate (founder 2026-12-12): a session may require a specific
    // level (or set of levels). Only members whose stored level for this
    // sport matches may register. Open-to-all sessions have null /
    // empty required_levels and skip the check entirely. A sport with
    // no level column (e.g. running) ignores the field.
    try {
      let required = session.required_levels;
      if (typeof required === 'string') {
        try { required = JSON.parse(required); } catch (_) { required = null; }
      }
      if (Array.isArray(required) && required.length > 0) {
        const courtsSvc = require('../services/courts');
        const levelCol = courtsSvc.levelColumnForSport(session.sport_type);
        if (levelCol) {
          const { rows: lvlRows } = await query(
            `SELECT ${levelCol} AS my_level FROM members WHERE id=$1`,
            [req.member.id]
          );
          const myLevel = (lvlRows[0] && lvlRows[0].my_level) || null;
          if (!myLevel) {
            return res.status(403).json({
              error: 'This session is level-restricted. Set your level in your profile before registering.',
              code: 'LEVEL_NOT_SET',
              required_levels: required,
            });
          }
          const mine = String(myLevel).trim().toLowerCase();
          const ok = required.some((l) => String(l).trim().toLowerCase() === mine);
          if (!ok) {
            return res.status(403).json({
              error: 'This session is reserved for ' + required.join(' / ') +
                     '. Your level is ' + myLevel + '.',
              code: 'LEVEL_MISMATCH',
              required_levels: required,
              my_level: myLevel,
            });
          }
        }
      }
    } catch (e) {
      // Pre-migration: column missing — allow booking through, same
      // pattern as the corporate gate above.
      if (e.code !== '42703' && e.code !== '42P01') throw e;
    }

    // Check existing booking — pending_payment counts as "in flight" so
    // we don't recreate; just return the existing pending booking + options.
    const { rows: existing } = await query(
      'SELECT id, status FROM bookings WHERE member_id=$1 AND session_id=$2',
      [req.member.id, session_id]
    );
    const pricing = _sessionPricing(session);
    if (existing.length && existing[0].status !== 'cancelled') {
      if (existing[0].status === 'pending_payment' && pricing.is_paid) {
        // Resume payment flow.
        const { rows: bal } = await query('SELECT points_balance FROM members WHERE id=$1', [req.member.id]);
        return res.status(200).json({
          booking: existing[0],
          status: 'pending_payment',
          payment_options: {
            ...pricing,
            points_balance:  bal[0]?.points_balance || 0,
            can_afford_points: pricing.accepts_points && (bal[0]?.points_balance || 0) >= pricing.points_price,
          },
        });
      }
      return res.status(409).json({ error: 'You already have a booking for this session' });
    }

    const { rows: mRows } = await query(
      'SELECT id, member_number, first_name, last_name, email, points_balance FROM members WHERE id=$1',
      [req.member.id]
    );
    const member = mRows[0];

    // ──────────────────────────────────────────────────────────────
    // SECURITY (audit #7 — booking capacity TOCTOU race)
    //
    // The pre-fix flow did: count bookings → if cnt < cap, insert.
    // Two concurrent requests both saw `cnt = cap - 1`, both inserted,
    // and the session went over capacity. There is no UNIQUE constraint
    // that would catch this (the unique key is member_id+session_id,
    // which prevents one member double-booking but not capacity
    // overflow across distinct members).
    //
    // Fix: SELECT … FOR UPDATE on the session row at the start of a
    // transaction. Concurrent attempts to book the SAME session
    // serialise on the row lock; each request sees the true count and
    // either claims a seat or falls through to the waitlist. The lock
    // is released on commit/rollback at the end of the transaction.
    //
    // The waitlist position assignment is inside the same transaction
    // so two concurrent waitlisters can't be assigned the same
    // position either.
    // ──────────────────────────────────────────────────────────────
    const txResult = await transaction(async (client) => {
      // Re-fetch the session row with a row lock. Even though we already
      // have the session data in `session`, we need this query for its
      // side effect (the lock) — Postgres serialises any other tx that
      // also tries `SELECT … FOR UPDATE` on this row until we commit.
      const { rows: lockRows } = await client.query(
        `SELECT id, capacity, status, courts, sport_type FROM sessions WHERE id=$1 FOR UPDATE`,
        [session_id]
      );
      if (!lockRows.length) {
        const e = new Error('Session not found'); e.status = 404; throw e;
      }
      if (lockRows[0].status !== 'upcoming') {
        const e = new Error('Session is no longer available for booking');
        e.status = 400; throw e;
      }

      // Re-check the existing booking inside the lock so the
      // ON-CONFLICT path stays consistent with the count.
      const { rows: existingInTx } = await client.query(
        'SELECT id, status FROM bookings WHERE member_id=$1 AND session_id=$2',
        [req.member.id, session_id]
      );
      if (existingInTx.length && existingInTx[0].status !== 'cancelled' &&
          existingInTx[0].status !== 'pending_payment') {
        const e = new Error('You already have a booking for this session');
        e.status = 409; throw e;
      }

      // ── Court validation (team sports) ──────────────────────────
      // Runs under the same row lock as the capacity check, so two
      // members can't take the last seat on the same court.
      const courtsSvc = require('../services/courts');
      const sessionCourts = courtsSvc.normalizeCourts(lockRows[0].courts);
      let bookedCourt = null;
      if (sessionCourts.length && requestedCourt) {
        const picked = sessionCourts.find(
          (c) => c.name.toLowerCase() === requestedCourt.toLowerCase()
        );
        if (!picked) {
          const e = new Error('That court is not part of this session.');
          e.status = 400; e.code = 'COURT_NOT_FOUND'; throw e;
        }
        const { rows: courtCount } = await client.query(
          `SELECT COUNT(*) AS cnt FROM bookings
            WHERE session_id=$1 AND court_name=$2
              -- Founder rule 2026-10-03: an unpaid booking holds no seat.
              -- Counting pending_payment here let someone who had not paid
              -- block a member who would have paid immediately.
              AND status IN ('confirmed','attended')
              AND member_id <> $3`,
          [session_id, picked.name, req.member.id]
        );
        if (parseInt(courtCount[0].cnt, 10) >= picked.max_players) {
          const e = new Error(`${picked.name} is full. Pick another court.`);
          e.status = 409; e.code = 'COURT_FULL'; throw e;
        }
        bookedCourt = picked.name;
      }

      const cap = lockRows[0].capacity;
      if (cap) {
        const { rows: countRows } = await client.query(
          // Unpaid bookings deliberately excluded — the seat belongs to
          // whoever pays first, not whoever opened checkout first.
          `SELECT COUNT(*) AS cnt FROM bookings
            WHERE session_id=$1 AND status IN ('confirmed','attended')`,
          [session_id]
        );
        const cnt = parseInt(countRows[0].cnt, 10);
        if (cnt >= cap) {
          // Capacity exhausted — move to waiting list. Position
          // assignment inside the same transaction so two concurrent
          // waitlist attempts get sequential positions.
          const { rows: posRows } = await client.query(
            `SELECT COALESCE(MAX(position),0)+1 AS next_pos
               FROM waiting_list WHERE session_id=$1 FOR UPDATE`,
            [session_id]
          );
          await client.query(
            `INSERT INTO waiting_list (member_id, session_id, position)
               VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
            [req.member.id, session_id, posRows[0].next_pos]
          );
          return { kind: 'waitlisted', position: posRows[0].next_pos };
        }
      }

      // Capacity available — insert / upsert the booking.
      if (pricing.is_paid) {
        // Paid path: create pending booking + return payment options.
        // bookings.qr_code is NOT NULL and qr_token is NOT NULL UNIQUE,
        // so we insert a placeholder JSON + random token; both get
        // overwritten on payment success.
        const placeholderToken = 'pend_' + crypto.randomBytes(12).toString('hex');
        const placeholderQr    = JSON.stringify({ pending: true, session: session.name });
        const { rows: ins } = await client.query(
          `INSERT INTO bookings (member_id, session_id, qr_code, qr_token, status, court_name)
            VALUES ($1,$2,$3,$4,'pending_payment',$5)
            ON CONFLICT (member_id, session_id)
              DO UPDATE SET status='pending_payment', cancelled_at=NULL,
                            qr_code=EXCLUDED.qr_code, qr_token=EXCLUDED.qr_token,
                            court_name=EXCLUDED.court_name,
                            payment_method=NULL, payment_amount=NULL,
                            payment_currency=NULL, points_paid=NULL,
                            stripe_session_id=NULL, paid_at=NULL
            RETURNING *`,
          [req.member.id, session_id, placeholderQr, placeholderToken, bookedCourt]
        );
        // A rebook starts a new payment cycle: drop the old refund
        // stamps too, or the next cancel would think it's already
        // refunded and pay nothing back.
        await refunds.clearBookingPayment(client, ins[0].id);
        return { kind: 'pending_payment', row: ins[0] };
      }

      // Free path: insert as confirmed straight away.
      const qrToken = crypto.randomBytes(16).toString('hex');
      const qrData  = _buildQrPayload(member, session, qrToken);
      const { rows: ins } = await client.query(
        `INSERT INTO bookings (member_id, session_id, qr_code, qr_token, status, court_name)
          VALUES ($1,$2,$3,$4,'confirmed',$5)
          ON CONFLICT (member_id, session_id)
            DO UPDATE SET status='confirmed', qr_code=$3, qr_token=$4,
                          cancelled_at=NULL, court_name=EXCLUDED.court_name
          RETURNING *`,
        [req.member.id, session_id, qrData, qrToken, bookedCourt]
      );
      // Free now, but the row may carry an older PAID cycle (the session
      // was paid then made free): forget it, or cancelling this free
      // booking would "refund" that old payment again.
      await refunds.clearBookingPayment(client, ins[0].id);
      return { kind: 'confirmed', row: ins[0], qrData, qrToken };
    });

    if (txResult.kind === 'waitlisted') {
      return res.status(202).json({
        status: 'waitlisted',
        position: txResult.position,
        message: `Session is full. You are #${txResult.position} on the waiting list.`,
      });
    }

    if (txResult.kind === 'pending_payment') {
      // Founder rule 2026-12-12: NO QR until payment clears. The row carries
      // an opaque placeholder so the NOT NULL constraints hold; the client
      // never sees it.
      const { qr_code, qr_token, ...safeBooking } = txResult.row;
      return res.status(202).json({
        booking: safeBooking,
        status:  'pending_payment',
        payment_options: {
          ...pricing,
          points_balance:    member.points_balance || 0,
          can_afford_points: pricing.accepts_points && (member.points_balance || 0) >= pricing.points_price,
        },
      });
    }

    // Confirmed → send confirmation email outside the tx (network).
    await emailService.sendBookingConfirmation(member, session, txResult.qrData, txResult.qrToken)
      .catch(function(){ /* email failure shouldn't reverse a confirmed booking */ });

    // Premium members get told they can watch this one live.
    livestreamNotify.onBookingConfirmed(member.id, session_id, req.member.subscription_type);

    // An individual challenge slot booking is the challenge registration.
    await hubChallenges.afterBooking(session_id, req.member.id).catch((e) => console.warn('[bookings] hub challenge entry:', e.message));

    res.status(201).json({ booking: txResult.row, qrData: txResult.qrData, qrToken: txResult.qrToken });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// ── POST /api/bookings/:id/pay-with-points ─────────────────────
// Atomic: verify booking is pending_payment, debit member's points,
// flip booking to confirmed, generate QR, send confirmation email.
// Returns 402 if balance is insufficient (frontend can fall back to
// Stripe checkout).
router.post('/:id/pay-with-points', authenticate, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT b.id, b.status, b.session_id, b.member_id,
              s.name, s.scheduled_at, s.location, s.price_points,
              s.sponsor_name, s.sponsor_logo_url, s.sponsor_url
       FROM bookings b JOIN sessions s ON s.id = b.session_id
       WHERE b.id = $1 AND b.member_id = $2`,
      [req.params.id, req.member.id]
    ).catch(async (e) => {
      // Pre-migration fallback: sponsor_* columns don't exist yet.
      if (e.code === '42703') {
        return query(
          `SELECT b.id, b.status, b.session_id, b.member_id,
                  s.name, s.scheduled_at, s.location, s.price_points,
                  NULL AS sponsor_name, NULL AS sponsor_logo_url, NULL AS sponsor_url
           FROM bookings b JOIN sessions s ON s.id = b.session_id
           WHERE b.id = $1 AND b.member_id = $2`, [req.params.id, req.member.id]);
      }
      throw e;
    });
    if (!rows.length) return res.status(404).json({ error: 'Booking not found' });
    const b = rows[0];
    if (b.status !== 'pending_payment') {
      return res.status(409).json({ error: `Booking is ${b.status}, cannot pay again.` });
    }
    const cost = parseInt(b.price_points || 0, 10) || 0;
    if (cost <= 0) return res.status(400).json({ error: 'This session is not redeemable with points.' });

    const result = await transaction(async (client) => {
      const { rows: m } = await client.query(
        'SELECT id, member_number, first_name, last_name, email, points_balance FROM members WHERE id=$1 FOR UPDATE',
        [req.member.id]
      );
      const member = m[0];
      if ((member.points_balance || 0) < cost) {
        const e = new Error('Insufficient points balance');
        e.status = 402;
        e.code   = 'INSUFFICIENT_POINTS';
        throw e;
      }

      // Founder rule 2026-10-03: an unpaid booking holds no seat, so the
      // session can fill between opening this screen and paying. Check
      // inside the transaction, with the session row locked, so two
      // members cannot both spend points on the last place.
      const { rows: capRows } = await client.query(
        'SELECT capacity FROM sessions WHERE id=$1 FOR UPDATE',
        [b.session_id]
      );
      const cap = capRows[0] && capRows[0].capacity;
      if (cap) {
        const { rows: takenRows } = await client.query(
          `SELECT COUNT(*) AS cnt FROM bookings
            WHERE session_id=$1 AND status IN ('confirmed','attended')`,
          [b.session_id]
        );
        if ((parseInt(takenRows[0].cnt, 10) || 0) >= cap) {
          const e = new Error('This session filled up while you were paying. No points were taken.');
          e.status = 409;
          e.code   = 'SESSION_FULL';
          throw e;
        }
      }

      const newBalance = member.points_balance - cost;
      // R-PT-003 (OQ-11): insert the negative ledger row with
      // remaining=0 + FIFO-debit oldest earning rows. Pre-migration
      // fallback when the `remaining` column doesn't exist yet.
      try {
        await client.query(
          `INSERT INTO points_ledger
             (member_id, amount, balance, reason, reference_id, description, remaining)
           VALUES ($1, $2, $3, 'session_booking', $4, $5, 0)`,
          [member.id, -cost, newBalance, b.session_id,
           'Booked: ' + (b.name || 'Session')]
        );
      } catch (e) {
        if (e.code !== '42703') throw e;
        await client.query(
          `INSERT INTO points_ledger
             (member_id, amount, balance, reason, reference_id, description)
           VALUES ($1, $2, $3, 'session_booking', $4, $5)`,
          [member.id, -cost, newBalance, b.session_id,
           'Booked: ' + (b.name || 'Session')]
        );
      }
      // FIFO debit oldest earning rows; harmless on pre-migration DBs.
      const pointsService = require('../services/points');
      await pointsService.debitFifo(client, member.id, cost);

      await client.query(
        'UPDATE members SET points_balance=$1, last_active_at=NOW() WHERE id=$2',
        [newBalance, member.id]
      );

      const qrToken = crypto.randomBytes(16).toString('hex');
      const qrData  = _buildQrPayload(member, { name: b.name, scheduled_at: b.scheduled_at, location: b.location }, qrToken);
      const { rows: bk } = await client.query(
        `UPDATE bookings
            SET status='confirmed', qr_code=$1, qr_token=$2,
                payment_method='points', points_paid=$3, paid_at=NOW(),
                cancelled_at=NULL
          WHERE id=$4 RETURNING *`,
        [qrData, qrToken, cost, b.id]
      );
      return { member, booking: bk[0], qrData, qrToken, newBalance };
    });

    // Send confirmation outside the transaction (network call).
    await emailService.sendBookingConfirmation(
      result.member,
      { name: b.name, scheduled_at: b.scheduled_at, location: b.location,
        sponsor_name: b.sponsor_name, sponsor_logo_url: b.sponsor_logo_url, sponsor_url: b.sponsor_url },
      result.qrData, result.qrToken
    ).catch(function(){ /* email failure shouldn't reverse booking */ });

    livestreamNotify.onBookingConfirmed(result.member.id, b.session_id, req.member.subscription_type);

    res.json({
      booking: result.booking,
      qrData:  result.qrData,
      qrToken: result.qrToken,
      points_paid:    cost,
      points_balance: result.newBalance,
    });
  } catch (err) {
    if (err.status === 402) return res.status(402).json({ error: err.message, code: err.code });
    next(err);
  }
});

// ── POST /api/bookings/:id/checkout ─────────────────────────────
// Creates a Stripe Checkout Session in `mode: 'payment'` for a one-time
// session purchase. Payment confirmation happens via webhook —
// checkout.session.completed flips the booking to 'confirmed' and
// generates the QR. Returns the hosted-checkout URL for the browser
// to redirect to.
router.post('/:id/checkout', authenticate, async (req, res, next) => {
  try {
    if (!billing.isConfigured()) {
      return res.status(503).json({ error: 'Stripe is not configured yet.' });
    }
    const { rows } = await query(
      `SELECT b.id, b.status, b.session_id,
              s.name, s.scheduled_at, s.location, s.price, s.currency_code
       FROM bookings b JOIN sessions s ON s.id = b.session_id
       WHERE b.id = $1 AND b.member_id = $2`,
      [req.params.id, req.member.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Booking not found' });
    const b = rows[0];
    if (b.status !== 'pending_payment') {
      return res.status(409).json({ error: `Booking is ${b.status}, cannot pay again.` });
    }
    const amount = Number(b.price || 0);
    if (amount <= 0) return res.status(400).json({ error: 'This session is not paid via Stripe.' });
    const currency = (b.currency_code || 'AED').toLowerCase();

    // Re-fetch member with full record so ensureCustomer can lazy-create.
    const { rows: members } = await query(
      'SELECT id, email, first_name, last_name, phone, stripe_customer_id FROM members WHERE id=$1',
      [req.member.id]
    );
    const customerId = await billing.ensureCustomer(members[0]);

    // Use the Stripe library directly via the billing service helpers.
    // We can't reuse createCheckoutSession because that's subscription-mode.
    const stripeLib = require('stripe')(process.env.STRIPE_SECRET_KEY);
    const origin = req.headers.origin || (process.env.FRONTEND_URL || '');
    const dt = b.scheduled_at ? new Date(b.scheduled_at).toLocaleDateString('en-AE',
      { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dubai' })
      : '';
    // SECURITY / RELIABILITY (audit #6 — Stripe idempotency)
    // ----------------------------------------------------------------
    // We pass an Idempotency-Key so that retries from the same user (or
    // accidental duplicate POSTs from the browser) return the SAME
    // Stripe Checkout Session instead of opening a new one and charging
    // twice. Stripe stores idempotency keys for 24h — within that
    // window the request body must match exactly, which it will because
    // amount/currency/customer are all derived from the same booking
    // row. Outside the window a fresh session is created naturally.
    //
    // Key shape: `bk_checkout_<bookingId>`. The booking id is a uuid so
    // it's unique per checkout flow and per member (we authorise the
    // booking belongs to req.member.id above).
    const idempotencyKey = `bk_checkout_${b.id}`;
    const session = await stripeLib.checkout.sessions.create({
      mode: 'payment',
      customer: customerId,
      line_items: [{
        price_data: {
          currency: currency,
          unit_amount: Math.round(amount * 100), // currency → minor units
          product_data: {
            name: b.name || 'ATP Session',
            description: dt ? ('Booked: ' + dt) : undefined,
          },
        },
        quantity: 1,
      }],
      success_url: (req.body.success_url) || (origin + '/profile.html?booking=success'),
      cancel_url:  (req.body.cancel_url)  || (origin + '/profile.html?booking=cancel'),
      // (mobile passes /booking-return.html — a lightweight page built
      //  for the in-app browser instead of the full profile screen)
      client_reference_id: b.id, // booking id for webhook matching
      metadata: {
        type:       'session_booking',
        booking_id: b.id,
        member_id:  req.member.id,
        session_id: b.session_id,
      },
    }, { idempotencyKey });

    // Stash the session id on the booking so we can dedup on webhook arrival.
    await query(
      'UPDATE bookings SET stripe_session_id=$1 WHERE id=$2',
      [session.id, b.id]
    );

    res.json({ url: session.url, session_id: session.id });
  } catch (err) {
    if (err.status === 503) return res.status(503).json({ error: err.message });
    next(err);
  }
});

// ── GET /api/bookings/:id/status ──────────────────────────────
// Polled by the mobile app after the Stripe hosted-checkout browser
// closes (founder 2026-08-30: card payment was dead in the app). The
// Stripe WEBHOOK is what actually confirms the booking, so the app
// asks the server rather than trusting the redirect it came back on.
router.get('/:id/status', authenticate, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, status, qr_code, qr_token, paid_at, payment_method
         FROM bookings WHERE id=$1 AND member_id=$2`,
      [req.params.id, req.member.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Booking not found' });
    const b = rows[0];
    // Founder rule 2026-12-12: QR is withheld until payment clears. A
    // paid booking sitting in pending_payment has a placeholder qr_code
    // in the DB (the column is NOT NULL); the client must only see a
    // real QR once status is confirmed or attended.
    const hasQr = b.status === 'confirmed' || b.status === 'attended';
    res.json({
      id: b.id,
      status: b.status,
      is_paid: b.status === 'confirmed' || !!b.paid_at,
      qrData:  hasQr ? (b.qr_code  || null) : null,
      qrToken: hasQr ? (b.qr_token || null) : null,
      payment_method: b.payment_method || null,
    });
  } catch (err) { next(err); }
});

// ── DELETE /api/bookings/:id — Cancel booking ─────────────────
// Cancellation rule (Theme 11.2): cancellations are always allowed,
// but refunds are only issued if the cancel happens MORE than 12 hours
// before the session start. Within 12h the member forfeits the
// payment (points or currency). Same rule applies to admin-initiated
// cancels via /:id/admin-cancel — admins can override with
// ?force_refund=1 for the "ATP cancelled the session" case.
router.delete('/:id', authenticate, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT b.*, s.scheduled_at, s.session_type, s.name AS session_name
       FROM bookings b JOIN sessions s ON s.id=b.session_id
       WHERE b.id=$1 AND b.member_id=$2`,
      [req.params.id, req.member.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Booking not found' });
    const booking = rows[0];

    if (booking.status === 'attended') {
      return res.status(400).json({ error: 'Cannot cancel a session you already attended' });
    }
    if (booking.status === 'cancelled') {
      return res.status(400).json({ error: 'Booking is already cancelled' });
    }

    const result = await _cancelAndMaybeRefund(booking, { byAdmin: false, forceRefund: false });
    // Lost a race with another cancel of the same booking (double tap,
    // two devices): that one did the refund.
    if (result.alreadyCancelled) return res.status(400).json({ error: 'Booking is already cancelled' });
    await notifyWaitlist(booking.session_id);
    res.json(result.response);
  } catch (err) { next(err); }
});

// ── POST /api/bookings/:id/retry-refund (admin) ───────────────
// For when the original cancel failed to refund — typically a Stripe
// timeout or network blip. Looks up the booking, fires the Stripe
// refund again, persists the result. Idempotent: if a refund was
// already issued, returns the existing record without retrying; two
// clicks at once get one refund (the refunds-row claim) and a 409.
// Called from the admin Refunds list ("Retry refund").
router.post('/:id/retry-refund', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT b.*, s.name AS session_name, s.scheduled_at
         FROM bookings b LEFT JOIN sessions s ON s.id = b.session_id
        WHERE b.id=$1`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Booking not found' });
    const b = rows[0];
    if (b.status !== 'cancelled' && b.status !== 'payment_failed') {
      return res.status(400).json({ error: 'Booking is not cancelled — nothing to refund.' });
    }
    if (b.payment_method !== 'stripe') {
      return res.status(400).json({ error: 'Only card (Stripe) bookings can be auto-refunded. Points refunds happen instantly on cancel.' });
    }
    if (b.refunded_at && b.stripe_refund_id) {
      return res.json({ message: 'Already refunded.', stripe_refund_id: b.stripe_refund_id, idempotent: true });
    }

    const claim = await refunds.claimBookingCardRefund(b, { reason: 'admin_retry', actorId: req.member.id });
    if (claim.already) {
      return res.json({ message: 'Already refunded.', stripe_refund_id: claim.already.stripe_refund_id, idempotent: true });
    }
    if (claim.busy) {
      return res.status(409).json({ error: 'A refund for this booking is being processed right now. Refresh in a minute.' });
    }

    const out = await refunds.issueBookingCardRefund(b, { refundRow: claim.row });
    if (!out.ok) {
      if (out.code === 'NO_PAYMENT_INTENT' || out.code === 'NO_STRIPE_SESSION') {
        return res.status(400).json({ error: out.error, code: out.code });
      }
      return res.status(502).json({ error: 'Stripe refund failed: ' + out.error });
    }
    if (out.row) refunds.notifyRefundSoon(out.row.id);
    res.json({
      message: 'Refund issued.',
      stripe_refund_id: out.refund.id,
      refunded_amount: out.amount,
      refunded_currency: out.currency,
    });
  } catch (err) { next(err); }
});

// ── PATCH /api/bookings/:id/admin-cancel ──────────────────────
// Admin-initiated cancel for a single member booking. Same 12h rule
// by default; pass ?force_refund=1 to ignore the cutoff (e.g. when ATP
// cancels the session itself, the member shouldn't lose their money).
router.patch('/:id/admin-cancel', authenticate, async (req, res, next) => {
  try {
    if (!req.member.is_admin) return res.status(403).json({ error: 'Admin only' });
    const { rows } = await query(
      `SELECT b.*, s.scheduled_at, s.session_type, s.name AS session_name
       FROM bookings b JOIN sessions s ON s.id=b.session_id
       WHERE b.id=$1`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Booking not found' });
    const booking = rows[0];
    if (booking.status === 'attended') return res.status(400).json({ error: 'Cannot cancel an attended booking' });
    if (booking.status === 'cancelled') return res.status(400).json({ error: 'Already cancelled' });

    const force = String(req.query.force_refund || req.body?.force_refund || '').toLowerCase();
    const forceRefund = force === '1' || force === 'true' || force === 'yes';

    const result = await _cancelAndMaybeRefund(booking, { byAdmin: true, forceRefund, actorId: req.member.id });
    if (result.alreadyCancelled) return res.status(400).json({ error: 'Already cancelled' });
    await notifyWaitlist(booking.session_id);
    res.json(result.response);
  } catch (err) { next(err); }
});

// Shared cancel + (optional) refund flow — member cancel, admin cancel,
// and (via routes/sessions.js) an admin cancelling the whole session.
// Returns:
//   { response: { message, refund_status, refund_method, refunded_points,
//                 refunded_amount, refunded_currency, within_12h, forced,
//                 stripe_refund_error, stripe_refund_id } }
//   or { alreadyCancelled: true } when another request cancelled it first.
//
// The refund goes back the way the booking was paid (founder
// 2026-10-08): points → points, card → card — never points as money.
// 12-hour rule unchanged: inside 12h the payment is forfeited unless an
// admin forces the refund (ATP cancelled the session).
//
// Order: (1) one transaction claims the cancellation (only the request
// that flips the row to 'cancelled' may refund it), refunds points in
// full, and — for card bookings — writes the refund's log row as
// 'pending'; (2) the Stripe refund runs outside the transaction and its
// result is recorded on that row. A Stripe failure leaves the booking
// cancelled with a 'failed' row the admin can retry from Refunds.
//
// opts.reason     refunds-table reason (default member_cancel / admin_cancel)
// opts.ledgerNote points-ledger description (default per actor)
// opts.actorId    admin who did it (for the refunds log)
async function _cancelAndMaybeRefund(booking, { byAdmin, forceRefund, reason, ledgerNote, actorId } = {}) {
  const hoursToSession = (new Date(booking.scheduled_at) - new Date()) / 3600000;
  const within12h = hoursToSession < 12;
  // Pending-payment bookings = no money moved yet, so refund is a no-op
  // regardless of timing.
  const isPending = booking.status === 'pending_payment';
  // Refund only if we're outside the 12h window OR the admin overrides.
  const shouldRefund = !isPending && (!within12h || forceRefund);

  const alreadyRefunded = !!booking.refunded_at || !!booking.stripe_refund_id;
  const pointsPaid = parseInt(booking.points_paid, 10) || 0;
  const wantPoints = shouldRefund && booking.payment_method === 'points' && pointsPaid > 0 && !alreadyRefunded;
  const wantCard = shouldRefund && booking.payment_method === 'stripe' && !alreadyRefunded;
  const refundReason = reason || (byAdmin ? 'admin_cancel' : 'member_cancel');
  const preReset = (wantPoints || wantCard) ? await refunds.paidBeforePointsReset(booking.paid_at) : false;
  const base = {
    member_id: booking.member_id,
    source_type: 'session_booking',
    source_id: booking.id,
    description: refunds.describeSession(booking.session_name),
    item_at: booking.scheduled_at,
    reason: refundReason,
    actor_id: actorId || null,
    paid_before_points_reset: preReset,
  };

  const tx = await transaction(async (client) => {
    // Claim the cancellation. A concurrent cancel of the same booking
    // waits on this row lock, then matches nothing — so it can't refund.
    await client.query('SAVEPOINT bk_cancel');
    let claimed;
    try {
      claimed = await client.query(
        `UPDATE bookings
            SET status='cancelled', cancelled_at=NOW(),
                cancelled_by_admin = $2
          WHERE id=$1 AND status NOT IN ('cancelled','attended')
          RETURNING id`,
        [booking.id, !!byAdmin]
      );
      await client.query('RELEASE SAVEPOINT bk_cancel');
    } catch (e) {
      // Pre-migration fallback (cancelled_by_admin column missing).
      if (e.code !== '42703') throw e;
      await client.query('ROLLBACK TO SAVEPOINT bk_cancel');
      claimed = await client.query(
        `UPDATE bookings SET status='cancelled', cancelled_at=NOW()
          WHERE id=$1 AND status NOT IN ('cancelled','attended') RETURNING id`,
        [booking.id]
      );
    }
    if (!claimed.rows.length) return { alreadyCancelled: true };

    // Points refund — back to points, atomic with the cancel.
    let points = null;
    if (wantPoints) {
      const rec = await refunds.recordRefund(client, {
        ...base,
        key: refunds.bookingRefundKey(booking),
        method: 'points',
        points: pointsPaid,
        status: refunds.STATUS.REFUNDED,
      });
      if (!(rec && !rec.inserted && rec.row.status === refunds.STATUS.REFUNDED)) {
        const balance = await refunds.creditPoints(client, booking.member_id, pointsPaid, {
          reason: 'session_refund',
          referenceId: booking.session_id,
          description: ledgerNote || (byAdmin ? 'Refund (admin cancel)' : 'Refund (member cancel)'),
        });
        await refunds.markBookingRefunded(client, booking.id, { method: 'points', points: pointsPaid });
        points = { row: rec ? rec.row : null, balance };
      }
    }

    // Card refund — log it as 'pending' in the same transaction, so a
    // crash before Stripe answers still leaves a visible, retryable row.
    let cardRow = null;
    if (wantCard) {
      const rec = await refunds.recordRefund(client, {
        ...base,
        key: refunds.bookingRefundKey(booking),
        method: 'card',
        amount: booking.payment_amount != null ? Number(booking.payment_amount) : null,
        currency: booking.payment_currency || 'AED',
        status: refunds.STATUS.PENDING,
        stripe_payment_intent_id: booking.stripe_payment_intent_id || null,
      });
      cardRow = rec ? rec.row : null;
      if (rec && !rec.inserted && rec.row.status !== refunds.STATUS.REFUNDED) {
        cardRow = await refunds.updateRefund(client, rec.row.id, {
          status: refunds.STATUS.PENDING, error: null, attempts: (rec.row.attempts || 1) + 1,
        }) || rec.row;
      }
    }
    return { points, cardRow };
  });

  if (tx.alreadyCancelled) return { alreadyCancelled: true };

  // Stripe outside the transaction (network call).
  let card = null;
  if (wantCard && !(tx.cardRow && tx.cardRow.status === refunds.STATUS.REFUNDED)) {
    card = await refunds.issueBookingCardRefund(booking, { refundRow: tx.cardRow });
  }

  // One branded confirmation email per refund — fire-and-forget.
  if (tx.points && tx.points.row) refunds.notifyRefundSoon(tx.points.row.id, { points_balance: tx.points.balance });
  if (card && card.ok && card.row) refunds.notifyRefundSoon(card.row.id);

  // Build a clear response.
  const refundedPoints = tx.points ? pointsPaid : 0;
  const refundedAmount = card && card.ok ? card.amount : 0;
  const stripeRefundError = card && !card.ok ? card.error : null;
  const currency = ((card && card.currency) || booking.payment_currency || 'AED').toUpperCase();

  let message;
  let refund_status = 'none';

  if (isPending) {
    message = 'Booking cancelled.';
  } else if (!shouldRefund) {
    message = within12h
      ? 'Booking cancelled. Refunds are only available more than 12 hours before the session — no refund issued.'
      : 'Booking cancelled.';
    refund_status = within12h ? 'forfeited_outside_window' : 'not_paid';
  } else if (refundedPoints > 0) {
    message = `Booking cancelled and ${refundedPoints} points refunded to your wallet.`;
    refund_status = 'refunded';
  } else if (refundedAmount > 0) {
    message = `Booking cancelled and ${currency} ${refundedAmount.toFixed(2)} refunded to your card. Funds appear in 5–10 business days.`;
    refund_status = 'refunded';
  } else if (booking.payment_method === 'stripe' && stripeRefundError) {
    message = 'Booking cancelled. We couldn\u2019t process the automatic refund — our team will reach out shortly.';
    refund_status = 'failed';
  } else {
    message = 'Booking cancelled.';
  }

  return {
    response: {
      message,
      refund_status,
      refund_method:    refundedPoints > 0 ? 'points' : (refundedAmount > 0 ? 'stripe' : null),
      refunded_points:  refundedPoints,
      refunded_amount:  refundedAmount,
      refunded_currency: currency,
      within_12h:       within12h,
      forced:           !!forceRefund,
      stripe_refund_error: stripeRefundError,
      stripe_refund_id: card && card.ok && card.refund ? card.refund.id : null,
    },
  };
}

// ── GET /api/bookings/:token/qr-data ─────────────────────────
router.get('/:token/qr-data', authenticate, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT b.qr_code, b.qr_token, b.status,
              s.name AS session_name, s.scheduled_at, s.location
       FROM bookings b JOIN sessions s ON s.id=b.session_id
       WHERE b.qr_token=$1 AND b.member_id=$2`,
      [req.params.token, req.member.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Booking not found' });
    const b = rows[0];
    // Founder rule 2026-12-12: no QR for a paid booking until payment
    // clears. Return the row with qr fields nulled out — the UI shows a
    // "complete payment" state instead of a rendered placeholder QR.
    if (b.status === 'pending_payment') {
      b.qr_code  = null;
      b.qr_token = null;
    }
    res.json({ booking: b });
  } catch (err) { next(err); }
});

// ── POST /api/bookings/:id/feedback ──────────────────────────
router.post('/:id/feedback', authenticate, async (req, res, next) => {
  try {
    const { rating, comment } = req.body;
    if (!rating || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Rating 1-5 required' });
    }

    const { rows } = await query(
      `SELECT b.session_id FROM bookings b
       WHERE b.id=$1 AND b.member_id=$2 AND b.status='attended'`,
      [req.params.id, req.member.id]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'Attended booking not found' });
    }
    const session_id = rows[0].session_id;
    // Founder 2026-09-04: one form, two scores — the same submission may
    // carry a coach rating that flows into the coach's public average.
    const coachRating = Number(req.body.coach_rating) || 0;

    await transaction(async (client) => {
      await client.query(
        `INSERT INTO session_feedback (session_id, member_id, rating, comment)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (session_id, member_id)
         DO UPDATE SET rating=EXCLUDED.rating, comment=EXCLUDED.comment`,
        [session_id, req.member.id, rating, comment]
      );

      // Award feedback points (first time only)
      const { rows: existing } = await client.query(
        `SELECT id FROM session_feedback
         WHERE session_id=$1 AND member_id=$2 AND points_awarded=true`,
        [session_id, req.member.id]
      );
      if (!existing.length) {
        const { rows: cfg } = await client.query(
          `SELECT points FROM points_config WHERE action='feedback'`
        );
        const pts = cfg[0]?.points || 5;
        const { rows: m } = await client.query(
          'SELECT points_balance FROM members WHERE id=$1 FOR UPDATE',
          [req.member.id]
        );
        const newBal = (m[0]?.points_balance || 0) + pts;
        await client.query(
          `INSERT INTO points_ledger
            (member_id, amount, balance, reason, description)
           VALUES ($1,$2,$3,'feedback','Session feedback points')`,
          [req.member.id, pts, newBal]
        );
        await client.query(
          'UPDATE members SET points_balance=$1 WHERE id=$2',
          [newBal, req.member.id]
        );
        await client.query(
          'UPDATE session_feedback SET points_awarded=true WHERE session_id=$1 AND member_id=$2',
          [session_id, req.member.id]
        );
      }
    });

    // Coach score → coach_feedback → coach profile average. Same
    // dedupe rule as rating from the coach page: a member's repeat
    // rating updates their existing row.
    if (coachRating >= 1 && coachRating <= 5) {
      const { rows: sess } = await query(
        `SELECT coach_id FROM sessions WHERE id=$1`, [session_id]
      );
      const coachId = sess[0]?.coach_id;
      if (coachId) {
        const { rows: mine } = await query(
          `SELECT id FROM coach_feedback
           WHERE coach_id=$1 AND member_id=$2 AND hidden_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
          [coachId, req.member.id]
        );
        if (mine.length) {
          await query(`UPDATE coach_feedback SET rating=$1, created_at=NOW() WHERE id=$2`,
            [coachRating, mine[0].id]);
        } else {
          await query(
            `INSERT INTO coach_feedback (coach_id,member_id,rating,session_id,is_approved)
             VALUES ($1,$2,$3,$4,true)`,
            [coachId, req.member.id, coachRating, session_id]
          );
        }
        await query(
          `UPDATE coach_profiles SET
             rating_avg = (SELECT AVG(rating) FROM coach_feedback WHERE coach_id=$1 AND is_approved=true),
             rating_count = (SELECT COUNT(*) FROM coach_feedback WHERE coach_id=$1 AND is_approved=true)
           WHERE member_id=$1`,
          [coachId]
        ).catch(() => {});
      }
    }

    res.json({ message: 'Feedback submitted. Thank you!' });
  } catch (err) { next(err); }
});

// ── HELPER ────────────────────────────────────────────────────
// Rulebook ref: R-BK-006 (OQ-7+8). Waitlist promotion behavior:
//   - FREE sessions (price=0 AND price_points=0): auto-book the
//     position-#1 member as confirmed + send them a confirmation
//     email. They didn't ask for it, but a free seat opening up and
//     making them book again is unnecessary friction. The waitlist
//     row gets dropped so we don't double-promote.
//   - PAID sessions (cash or points): notify only. The member gets
//     24h to claim the seat by manually rebooking — they may not
//     want to pay anymore. notified_at + expires_at are stamped so
//     we know not to re-notify the same person twice.
//   - On every call we also harvest "expired" entries (notified
//     >24h ago, never booked) and treat them like fresh waitlist
//     skips so the next un-notified entry gets a shot. This makes
//     the helper "process the queue" rather than just "notify one."
async function notifyWaitlist(sessionId) {
  // Step 1: clear out expired notifications so position #1 (if any
  // still un-notified) gets a clean shot. We don't delete — the audit
  // trail stays — we just remove the lock-out by reverting notified_at
  // back to NULL. expires_at stays so we can see it was attempted.
  await query(
    `UPDATE waiting_list
        SET notified_at = NULL
      WHERE session_id = $1
        AND notified_at IS NOT NULL
        AND expires_at < NOW()`,
    [sessionId]
  ).catch(() => {});

  // Step 2: find the next un-notified waitlist entry + session pricing.
  const { rows } = await query(
    `SELECT wl.id            AS wl_id,
            wl.member_id,
            wl.position,
            s.id             AS session_id,
            s.name           AS session_name,
            s.scheduled_at,
            s.ends_at,
            s.location,
            s.price,
            s.price_points,
            s.sponsor_name, s.sponsor_logo_url, s.sponsor_url,
            m.first_name, m.last_name, m.email, m.member_number
       FROM waiting_list wl
       JOIN sessions s ON s.id  = wl.session_id
       JOIN members  m ON m.id  = wl.member_id
      WHERE wl.session_id   = $1
        AND wl.notified_at IS NULL
      ORDER BY wl.position ASC
      LIMIT 1`,
    [sessionId]
  ).catch(async (e) => {
    // Pre-migration fallback: sponsor_* columns may not exist on older DBs.
    if (e.code === '42703') {
      return query(
        `SELECT wl.id  AS wl_id, wl.member_id, wl.position,
                s.id  AS session_id, s.name AS session_name, s.scheduled_at,
                s.ends_at, s.location, s.price, s.price_points,
                NULL AS sponsor_name, NULL AS sponsor_logo_url, NULL AS sponsor_url,
                m.first_name, m.last_name, m.email, m.member_number
           FROM waiting_list wl
           JOIN sessions s ON s.id  = wl.session_id
           JOIN members  m ON m.id  = wl.member_id
          WHERE wl.session_id   = $1
            AND wl.notified_at IS NULL
          ORDER BY wl.position ASC
          LIMIT 1`,
        [sessionId]
      );
    }
    throw e;
  });
  if (!rows.length) return null;
  const entry = rows[0];

  const cashPrice  = Number(entry.price        || 0);
  const pointPrice = parseInt(entry.price_points || 0, 10) || 0;
  const isFree     = cashPrice <= 0 && pointPrice <= 0;

  // Belt-and-braces: a member who somehow already has a non-cancelled
  // booking on this session shouldn't be auto-promoted again. Skip them
  // and let the next call advance to the following position.
  const { rows: existing } = await query(
    `SELECT id, status FROM bookings WHERE member_id=$1 AND session_id=$2`,
    [entry.member_id, entry.session_id]
  );
  const hasActive = existing.some(b => b.status !== 'cancelled');
  if (hasActive) {
    await query('DELETE FROM waiting_list WHERE id=$1', [entry.wl_id]);
    return { kind: 'skipped_already_booked', member_id: entry.member_id };
  }

  if (isFree) {
    // FREE PATH: auto-book + email.
    const qrToken = crypto.randomBytes(16).toString('hex');
    const member  = {
      member_number: entry.member_number,
      first_name:    entry.first_name,
      last_name:     entry.last_name,
      email:         entry.email,
    };
    const sessionObj = {
      name:         entry.session_name,
      scheduled_at: entry.scheduled_at,
      location:     entry.location,
      sponsor_name:     entry.sponsor_name,
      sponsor_logo_url: entry.sponsor_logo_url,
      sponsor_url:      entry.sponsor_url,
    };
    const qrData = _buildQrPayload(member, sessionObj, qrToken);
    try {
      await transaction(async (client) => {
        await client.query(
          `INSERT INTO bookings (member_id, session_id, qr_code, qr_token, status)
             VALUES ($1,$2,$3,$4,'confirmed')
             ON CONFLICT (member_id, session_id)
               DO UPDATE SET status='confirmed', qr_code=$3, qr_token=$4, cancelled_at=NULL
             RETURNING id`,
          [entry.member_id, entry.session_id, qrData, qrToken]
        ).then(async (r) => {
          // Same as the free path in POST /: no stale paid cycle.
          if (r.rows[0]) await refunds.clearBookingPayment(client, r.rows[0].id);
          return r;
        });
        await client.query('DELETE FROM waiting_list WHERE id=$1', [entry.wl_id]);
        await client.query(
          `INSERT INTO notifications (member_id, type, title, body, data)
             VALUES ($1, 'waitlist_promoted', $2, $3, $4)`,
          [
            entry.member_id,
            '🎉 You\'re in!',
            `A seat opened up on ${entry.session_name}. You're confirmed — your QR is in your profile.`,
            JSON.stringify({ session_id: entry.session_id, position: entry.position }),
          ]
        );
      });
      // Email outside the transaction (fire-and-forget).
      emailService.sendBookingConfirmation(member, sessionObj, qrData, qrToken)
        .catch(function(){ /* email failure shouldn't reverse the promotion */ });
      console.log(`[waitlist] auto-booked ${entry.first_name} (free session)`);
      return { kind: 'auto_booked', member_id: entry.member_id };
    } catch (e) {
      console.warn('[waitlist] auto-book failed:', e.message);
      return null;
    }
  }

  // PAID PATH: notify-only, 24h claim window.
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  try {
    await query(
      'UPDATE waiting_list SET notified_at=NOW(), expires_at=$1 WHERE id=$2',
      [expiresAt, entry.wl_id]
    );
    await query(
      `INSERT INTO notifications (member_id, type, title, body, data)
         VALUES ($1, 'waitlist_seat_open', $2, $3, $4)`,
      [
        entry.member_id,
        '⏰ A seat is yours if you want it',
        `A seat opened up on ${entry.session_name}. Claim within 24 hours by booking from the session page.`,
        JSON.stringify({
          session_id:   entry.session_id,
          position:     entry.position,
          expires_at:   expiresAt.toISOString(),
        }),
      ]
    );
    console.log(`[waitlist] notified ${entry.first_name} (paid session)`);
    return { kind: 'notified', member_id: entry.member_id, expires_at: expiresAt };
  } catch (e) {
    console.warn('[waitlist] notify failed:', e.message);
    return null;
  }
}

// ── GET /api/bookings/qr/:token.png ───────────────────────────
// QR image for the booking confirmation email (founder request 5A,
// 2026-10-03: "is it possible to show the QR code on email too?").
//
// Email clients run no JavaScript, so the web's client-side generator
// is no use here, and Gmail strips data: URIs — it has to be a real
// image URL the client can fetch.
//
// Unauthenticated BY DESIGN, and safe: the URL is keyed on the booking's
// own qr_token. Anyone holding that token already holds everything the
// QR encodes, so rendering it adds no exposure. It deliberately does NOT
// accept a booking id, which would be enumerable.
router.get('/qr/:token.png', async (req, res, next) => {
  try {
    const token = String(req.params.token || '').replace(/\.png$/i, '').trim();
    if (!/^[a-f0-9]{16,64}$/i.test(token)) return res.status(400).send('Bad token');

    const { rows } = await query(
      `SELECT qr_code, status FROM bookings WHERE qr_token = $1 LIMIT 1`,
      [token]
    );
    if (!rows.length) return res.status(404).send('Not found');
    if (rows[0].status === 'cancelled') return res.status(410).send('Booking cancelled');

    const payload = rows[0].qr_code || token;
    const QRCode = require('qrcode');
    const png = await QRCode.toBuffer(payload, {
      type: 'png', width: 320, margin: 2,
      color: { dark: '#0a0a0a', light: '#ffffff' },
      errorCorrectionLevel: 'M',
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Content-Length', png.length);
    res.send(png);
  } catch (err) { next(err); }
});

module.exports = router;
// routes/sessions.js cancels a whole session through the same flow.
module.exports._cancelAndMaybeRefund = _cancelAndMaybeRefund;
