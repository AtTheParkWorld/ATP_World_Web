const router = require('express').Router();
const { query, transaction } = require('../db');
const { authenticate, requireAdmin, requireAmbassador, requireScanner, optionalAuth } = require('../middleware/auth');
const streak       = require('../services/streak');
const referrals    = require('../services/referrals');
const achievements = require('../services/achievements');

// ── Time-change notices (founder 2026-10-08) ──────────────────
// Editing a session's time used to be impossible from the admin form;
// now that it is, members who already booked must hear about it or
// they turn up at the old time. In-app notification + push, best-effort.
const TIME_TZ = 'Asia/Dubai';
function _fmtWhen(d) {
  return new Date(d).toLocaleString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short',
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TIME_TZ,
  });
}
async function _notifyTimeChange(session, oldAt) {
  try {
    if (!session || !oldAt || !session.scheduled_at) return 0;
    if (new Date(oldAt).getTime() === new Date(session.scheduled_at).getTime()) return 0;
    if (new Date(session.scheduled_at) < new Date()) return 0;
    const { rows } = await query(
      `SELECT DISTINCT member_id FROM bookings
        WHERE session_id = $1 AND status IN ('confirmed','pending_payment')`,
      [session.id]
    );
    if (!rows.length) return 0;
    const title = `Time change: ${session.name}`;
    const body = `Now ${_fmtWhen(session.scheduled_at)} (was ${_fmtWhen(oldAt)}). Your spot is still booked.`;
    for (const r of rows) {
      await query(
        `INSERT INTO notifications (member_id, type, title, body, data)
         VALUES ($1, 'session_time_changed', $2, $3, $4)`,
        [r.member_id, title, body, JSON.stringify({ session_id: session.id, url: `/sessions.html?session=${session.id}` })]
      ).catch(() => {});
    }
    try {
      await require('../services/push').sendBatch(rows.map((r) => r.member_id), {
        title, body, push_type: 'session_time_changed', data: { session_id: session.id },
      });
    } catch (_) { /* push is a bonus */ }
    return rows.length;
  } catch (e) {
    console.warn('[sessions] time-change notice failed:', e.message);
    return 0;
  }
}

// Sponsor "Powered by" — validate the admin-supplied logo + click URLs.
// Logo: https:// , data:image/...;base64 , or an /api/cms/media/<id>
// upload ref. Click URL: https?:// only (no javascript:/data:). Returns
// 30x30 Challenges: only '30x30_challenge' sessions carry a challenge link.
// Check-ins close this many hours after a session ENDS (founder 2026-10-25:
// 3h, was 2h). Sessions auto-complete at the same point (services/points
// autoCompleteSessions: end + 3h), after which only admins can check in.
const CHECKIN_CLOSE_HOURS = 3;

function _hubChallengeFields(body) {
  const isCh = body && body.session_category === '30x30_challenge' && /^[0-9a-f-]{36}$/i.test(String(body.hub_challenge_id || ''));
  return {
    hub_challenge_id: isCh ? String(body.hub_challenge_id) : null,
    hub_challenge_stage: isCh ? (body.hub_challenge_stage === 'final' ? 'final' : 'qualifier') : null,
  };
}

// a clean { sponsor_name, sponsor_logo_url, sponsor_url } object; bad
// values are dropped to null rather than throwing.
// ─────────────────────────────────────────────────────────────
// Effective session status (R-SES-001 / OQ-6).
//
// The stored sessions.status enum is { upcoming, completed, cancelled }
// — we deliberately do NOT add a 'live' value to the DB column,
// because a live session is just an upcoming one whose schedule window
// is currently open. Computing it at read-time avoids needing a
// per-minute cron to flip rows. The transition to 'completed' is
// already handled by the existing 3h-after-end auto-fire job; nothing
// else has to change.
//
// Window: scheduled_at <= now < ends_at (default 90 min when ends_at
// is null). Outside that window the stored status is returned
// unchanged.
//
// Mutates nothing — returns a shallow-cloned row with `status`
// overwritten to 'live' when applicable, plus a `is_live` boolean
// convenience flag for the UI.
function _decorateLiveStatus(row) {
  if (!row || !row.scheduled_at) return row;
  if (row.status !== 'upcoming')   return { ...row, is_live: false };
  const schedMs = new Date(row.scheduled_at).getTime();
  const endsMs  = row.ends_at
    ? new Date(row.ends_at).getTime()
    : schedMs + 90 * 60 * 1000;
  const now = Date.now();
  if (schedMs <= now && now < endsMs) {
    return { ...row, status: 'live', is_live: true };
  }
  return { ...row, is_live: false };
}

function _sanitizeSponsor(body) {
  const name = (body.sponsor_name == null ? '' : String(body.sponsor_name)).trim().slice(0, 120) || null;
  let logo = (body.sponsor_logo_url == null ? '' : String(body.sponsor_logo_url)).trim();
  let url  = (body.sponsor_url == null ? '' : String(body.sponsor_url)).trim();
  const logoOk = /^https:\/\//i.test(logo)
    || /^data:image\/(png|jpe?g|svg\+xml|webp);base64,/i.test(logo)
    || /^\/api\/cms\/media\//.test(logo);
  if (!logoOk) logo = '';
  if (logo.length > 1_400_000) logo = ''; // ~1MB binary as data URL
  if (!/^https?:\/\//i.test(url)) url = '';
  return {
    sponsor_name: name,
    sponsor_logo_url: logo || null,
    sponsor_url: url || null,
  };
}

// ── GET /api/sessions ─────────────────────────────────────────
router.get('/', optionalAuth, async (req, res, next) => {
  try {
    const { city_id, tribe, tribe_id, activity_id, activity, status = 'upcoming', limit = 20, offset = 0 } = req.query;
    // ?order=recent → newest first (admin dashboard "Recent Sessions
    // Attendance" asked for completed sessions and got the OLDEST three).
    const orderSql = req.query.order === 'recent' ? 's.scheduled_at DESC' : 's.scheduled_at ASC';

    let where = ['s.status = $1'];
    const params = [status];
    let idx = 2;

    // 2026-06-27 — defensive date filter on upcoming.  The status
    // column alone is not enough: sessions that never got cron-
    // advanced (or were created with status='upcoming' and forgotten)
    // would otherwise show up as "next" weeks after they happened.
    // 2-hour grace so a session that's currently underway still
    // appears in 'upcoming' lists until it visibly finishes.
    if (status === 'upcoming') {
      // ?for=checkin (ambassador / coach scanners): keep a session listed
      // until its check-in window closes — CHECKIN_CLOSE_HOURS after it
      // ENDS (founder 2026-10-25). The 2h-after-START grace hid a 1-hour
      // session from scanners an hour after it finished.
      if (req.query.for === 'checkin') {
        where.push(`COALESCE(s.ends_at, s.scheduled_at + (COALESCE(s.duration_mins, 60) || ' minutes')::interval) >= NOW() - INTERVAL '${CHECKIN_CLOSE_HOURS} hours'`);
      } else {
        where.push(`s.scheduled_at >= NOW() - INTERVAL '2 hours'`);
      }
    }

    if (city_id)     { where.push(`s.city_id = $${idx++}`);       params.push(city_id); }
    if (tribe)       { where.push(`t.slug = $${idx++}`);           params.push(tribe); }
    if (tribe_id)    { where.push(`s.tribe_id = $${idx++}`);       params.push(tribe_id); }
    if (activity_id) { where.push(`s.activity_id = $${idx++}`);    params.push(activity_id); }
    if (activity)    { where.push(`a.slug = $${idx++}`);           params.push(activity); }

    // Corporate-exclusive gate (Phase 3):
    //  - Anonymous users never see corporate-only sessions
    //  - Authenticated members only see corporate-only sessions for
    //    companies they're an active member of
    // The (NOT is_corporate_only) check is wrapped in COALESCE so
    // pre-migration DBs (no column) treat it as false (i.e. show all).
    if (req.member && req.member.id) {
      where.push(
        `(COALESCE(s.is_corporate_only,false) = false
          OR s.corporate_account_id IN (
            SELECT corporate_account_id FROM corporate_employees
              WHERE member_id = $${idx} AND is_active=true AND deleted_at IS NULL AND frozen_at IS NULL
          ))`
      );
      params.push(req.member.id);
      idx++;
    } else {
      where.push(`COALESCE(s.is_corporate_only,false) = false`);
    }

    // Theme 11 — return price_points + currency_code so the booking
    // modal can render the payment options. Falls back to the legacy
    // column set if migrate-paid-sessions hasn't run yet.
    let rows;
    try {
      const r = await query(
        `SELECT s.id, s.name, s.description, s.scheduled_at, s.ends_at,
                s.location, s.location_maps_url, s.session_type, s.price,
                s.price_points, s.currency_code,
                s.capacity, s.points_reward, s.status, s.is_live_enabled,
                s.duration_mins, s.is_streamable, s.is_online, s.stream_url,
                s.session_category, s.sport_type, s.courts, s.required_levels,
                s.cancellation_reason,
                s.city_id, s.coach_id, s.activity_id, s.tribe_id, s.intro_video_url,
                s.sponsor_name, s.sponsor_logo_url, s.sponsor_url,
                s.hub_challenge_id, s.hub_challenge_stage,
                s.is_corporate_only, s.corporate_account_id,
                ca.company_name AS corporate_company_name,
                ca.logo_url     AS corporate_logo_url,
                t.name AS tribe_name, t.slug AS tribe_slug, t.color AS tribe_color,
                a.name AS activity_name, a.slug AS activity_slug, a.icon AS activity_icon,
                c.name AS city_name,
                m.first_name AS coach_first, m.last_name AS coach_last,
                m.avatar_url AS coach_avatar,
                TRIM(CONCAT(m.first_name, ' ', m.last_name)) AS coach_name,
                (SELECT COUNT(*) FROM bookings b
                 WHERE b.session_id=s.id AND b.status IN ('confirmed','attended')) AS registrations_count,
                (SELECT COUNT(*) FROM bookings b
                 WHERE b.session_id=s.id AND b.checked_in_at IS NOT NULL) AS attended_count,
                (SELECT COUNT(*) FROM waiting_list wl WHERE wl.session_id=s.id) AS waitlist_count,
                sr.series_rating_avg, sr.series_rating_count
         FROM sessions s
         LEFT JOIN tribes t ON t.id = s.tribe_id
         LEFT JOIN activities a ON a.id = s.activity_id
         LEFT JOIN cities c ON c.id = s.city_id
         LEFT JOIN members m ON m.id = s.coach_id
         LEFT JOIN corporate_accounts ca ON ca.id = s.corporate_account_id
         -- Series score (founder 2026-09-04): feedback is tied to the
         -- session NAME so a weekly repeated session accumulates one
         -- rolling rating across every occurrence.
         LEFT JOIN LATERAL (
           SELECT AVG(sf.rating)::numeric(3,2) AS series_rating_avg,
                  COUNT(sf.id)::int            AS series_rating_count
           FROM session_feedback sf
           JOIN sessions s2 ON s2.id = sf.session_id
           WHERE LOWER(s2.name) = LOWER(s.name)
         ) sr ON true
         WHERE ${where.join(' AND ')}
         ORDER BY ${orderSql}
         LIMIT $${idx} OFFSET $${idx + 1}`,
        [...params, limit, offset]
      );
      rows = r.rows;
    } catch (e) {
      if (e.code !== '42703') throw e;
      const r = await query(
        `SELECT s.id, s.name, s.description, s.scheduled_at, s.ends_at,
                s.location, s.location_maps_url, s.session_type, s.price,
                0 AS price_points, NULL AS currency_code,
                s.capacity, s.points_reward, s.status, s.is_live_enabled,
                s.duration_mins, NULL AS is_streamable, NULL AS is_online, NULL AS stream_url,
                s.session_category, s.sport_type, s.courts, NULL AS required_levels,
                s.cancellation_reason,
                s.city_id, s.coach_id, s.activity_id, s.tribe_id, NULL AS intro_video_url,
                NULL AS sponsor_name, NULL AS sponsor_logo_url, NULL AS sponsor_url,
                NULL AS series_rating_avg, 0 AS series_rating_count,
                t.name AS tribe_name, t.slug AS tribe_slug, t.color AS tribe_color,
                a.name AS activity_name, a.slug AS activity_slug, a.icon AS activity_icon,
                c.name AS city_name,
                m.first_name AS coach_first, m.last_name AS coach_last,
                m.avatar_url AS coach_avatar,
                TRIM(CONCAT(m.first_name, ' ', m.last_name)) AS coach_name,
                (SELECT COUNT(*) FROM bookings b
                 WHERE b.session_id=s.id AND b.status IN ('confirmed','attended')) AS registrations_count,
                (SELECT COUNT(*) FROM waiting_list wl WHERE wl.session_id=s.id) AS waitlist_count
         FROM sessions s
         LEFT JOIN tribes t ON t.id = s.tribe_id
         LEFT JOIN activities a ON a.id = s.activity_id
         LEFT JOIN cities c ON c.id = s.city_id
         LEFT JOIN members m ON m.id = s.coach_id
         WHERE ${where.join(' AND ')}
         ORDER BY ${orderSql}
         LIMIT $${idx} OFFSET $${idx + 1}`,
        [...params, limit, offset]
      );
      rows = r.rows;
    }
    res.json({ sessions: rows.map(_decorateLiveStatus) });
  } catch (err) { next(err); }
});

// ── GET /api/sessions/tribes ──────────────────────────────────
// Public — used by admin form dropdown + session filters
router.get('/tribes', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, name, slug, description, color FROM tribes ORDER BY name`
    );
    res.json({ tribes: rows });
  } catch (err) { next(err); }
});

// ── Admin tribes CRUD ─────────────────────────────────────────
// POST/PATCH/DELETE under /api/sessions/tribes/admin so the CMS Sessions
// Page can let admins add/rename/recolor tribes (and their activities
// flow through the existing /api/activities admin routes).
function _tribeSlug(s) {
  return String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
}

router.post('/tribes/admin', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { name, color = null, description = null } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'name required' });
    const slug = _tribeSlug(name);
    if (!slug) return res.status(400).json({ error: 'name must contain letters/numbers' });
    const { rows } = await query(
      `INSERT INTO tribes (name, slug, color, description)
            VALUES ($1, $2, $3, $4)
       ON CONFLICT (slug) DO UPDATE SET
         name=EXCLUDED.name, color=COALESCE(EXCLUDED.color, tribes.color),
         description=COALESCE(EXCLUDED.description, tribes.description)
       RETURNING id, name, slug, color, description`,
      [String(name).trim(), slug, color, description]
    );
    res.status(201).json({ tribe: rows[0] });
  } catch (err) { next(err); }
});

router.patch('/tribes/admin/:id', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { name, color, description } = req.body || {};
    const updates = [];
    const params  = [];
    let idx = 1;
    if (name !== undefined) {
      updates.push(`name = $${idx++}`); params.push(String(name).trim());
      // Keep slug in sync with name so the public filter URLs stay clean.
      const slug = _tribeSlug(name);
      if (slug) { updates.push(`slug = $${idx++}`); params.push(slug); }
    }
    if (color       !== undefined) { updates.push(`color = $${idx++}`);       params.push(color); }
    if (description !== undefined) { updates.push(`description = $${idx++}`); params.push(description); }
    if (!updates.length) return res.status(400).json({ error: 'No updatable fields' });
    params.push(req.params.id);
    const { rows } = await query(
      `UPDATE tribes SET ${updates.join(', ')} WHERE id = $${idx} RETURNING id, name, slug, color, description`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Tribe not found' });
    res.json({ tribe: rows[0] });
  } catch (err) { next(err); }
});

router.delete('/tribes/admin/:id', authenticate, requireAdmin, async (req, res, next) => {
  try {
    // Block deletion if any session or activity still references the tribe;
    // refusing here is friendlier than letting Postgres throw a FK error
    // and surfaces a clear next step to the admin (reassign, then delete).
    const ref = await query(
      `SELECT
         (SELECT COUNT(*) FROM sessions   WHERE tribe_id=$1) AS sessions_count,
         (SELECT COUNT(*) FROM activities WHERE tribe_id=$1) AS activities_count`,
      [req.params.id]
    );
    const r = ref.rows[0] || {};
    if (Number(r.sessions_count) > 0 || Number(r.activities_count) > 0) {
      return res.status(409).json({
        error: 'Tribe has linked sessions / activities',
        sessions_count: Number(r.sessions_count),
        activities_count: Number(r.activities_count),
      });
    }
    const { rowCount } = await query(`DELETE FROM tribes WHERE id = $1`, [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Tribe not found' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// Public session-name templates — used by the admin session form's
// "Pick a session name" dropdown + /sessions.html filters.
// MUST be registered before GET '/:id' below: '/templates' is a single
// path segment, so the '/:id' route would otherwise capture it (id =
// "templates") and 500 on the UUID cast. This is what disconnected the
// dropdown from the names managed in Settings → Session Names.
router.get('/templates', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, name, description, sort_order
         FROM session_templates
        WHERE is_active = true
        ORDER BY sort_order ASC, name ASC`
    );
    res.json({ templates: rows });
  } catch (err) {
    if (err.code === '42P01') return res.json({ templates: [] });
    next(err);
  }
});

// ── GET /api/sessions/recent-feedback ─────────────────────────
// Public — the 5 (or N) most recent member feedback comments left on
// sessions, surfaced on the community-page sidebar.  Visitors don't
// need to be logged in; this is an aggregate signal that the program
// is alive.  Empty comments are filtered out — rating-only entries
// have nothing to read.  Cached 60 s edge-side because the underlying
// row is write-once per (session, member).
router.get('/recent-feedback', async (req, res, next) => {
  try {
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 5));
    const { rows } = await query(
      `SELECT sf.id, sf.rating, sf.comment, sf.created_at,
              m.id            AS member_id,
              m.first_name,
              m.last_name,
              m.avatar_url,
              COALESCE(m.is_ambassador, false) AS is_ambassador,
              s.id            AS session_id,
              s.name          AS session_name
         FROM session_feedback sf
         JOIN members  m ON m.id = sf.member_id AND COALESCE(m.is_banned,false)=false
         JOIN sessions s ON s.id = sf.session_id
        WHERE sf.comment IS NOT NULL
          AND length(trim(sf.comment)) > 0
        ORDER BY sf.created_at DESC
        LIMIT $1`,
      [limit]
    );
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ feedback: rows });
  } catch (err) {
    // Pre-migration: table or column missing on a fresh install — fail
    // soft so the sidebar widget just renders empty instead of 500'ing
    // the whole community page.
    if (err.code === '42P01' || err.code === '42703') return res.json({ feedback: [] });
    next(err);
  }
});

// ── GET /api/sessions/:id ─────────────────────────────────────
// ── GET /api/sessions/:id/feedback — series feedback (public) ────
// Founder 2026-09-04: on the calendar, a session's card expands to
// show member feedback for that session NAME — every occurrence of
// the repeated session feeds one series score + one feedback wall.
router.get('/:id/feedback', optionalAuth, async (req, res, next) => {
  try {
    const { rows: sess } = await query(
      `SELECT name FROM sessions WHERE id=$1`, [req.params.id]
    );
    if (!sess.length) return res.status(404).json({ error: 'Session not found' });
    const name = sess[0].name;

    const { rows: agg } = await query(
      `SELECT AVG(sf.rating)::numeric(3,2) AS rating_avg, COUNT(sf.id)::int AS rating_count
       FROM session_feedback sf
       JOIN sessions s2 ON s2.id = sf.session_id
       WHERE LOWER(s2.name) = LOWER($1)`,
      [name]
    );
    const { rows: feedback } = await query(
      `SELECT sf.rating, sf.comment, sf.created_at,
              m.first_name, s2.scheduled_at AS session_at
       FROM session_feedback sf
       JOIN sessions s2 ON s2.id = sf.session_id
       JOIN members m ON m.id = sf.member_id
       WHERE LOWER(s2.name) = LOWER($1)
       ORDER BY sf.created_at DESC
       LIMIT 30`,
      [name]
    );
    res.set('Cache-Control', 'no-store');
    res.json({
      session_name: name,
      rating_avg: agg[0]?.rating_avg || null,
      rating_count: agg[0]?.rating_count || 0,
      feedback,
    });
  } catch (err) { next(err); }
});

router.get('/:id', optionalAuth, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT s.*,
              ca.company_name AS corporate_company_name,
              ca.logo_url     AS corporate_logo_url,
              t.name AS tribe_name, t.slug AS tribe_slug, t.color AS tribe_color,
              a.name AS activity_name, a.slug AS activity_slug, a.icon AS activity_icon,
              c.name AS city_name,
              m.first_name AS coach_first, m.last_name AS coach_last,
              m.avatar_url AS coach_avatar,
              TRIM(CONCAT(m.first_name, ' ', m.last_name)) AS coach_name,
              sr.series_rating_avg, sr.series_rating_count,
                            (SELECT COUNT(*) FROM bookings b
               WHERE b.session_id=s.id AND b.status IN ('confirmed','attended')) AS registrations_count,
              (SELECT COUNT(*) FROM bookings b
               WHERE b.session_id=s.id AND b.status='attended') AS attended_count,
              (SELECT COUNT(*) FROM waiting_list wl WHERE wl.session_id=s.id) AS waitlist_count,
              (SELECT AVG(rating)::numeric(3,1) FROM session_feedback sf WHERE sf.session_id=s.id) AS avg_rating
       FROM sessions s
       LEFT JOIN tribes t ON t.id = s.tribe_id
       LEFT JOIN activities a ON a.id = s.activity_id
       LEFT JOIN cities c ON c.id = s.city_id
       LEFT JOIN members m ON m.id = s.coach_id
       LEFT JOIN corporate_accounts ca ON ca.id = s.corporate_account_id
       -- Same rolling series score the list carries (2026-08-30 audit:
       -- the detail screen could never show the series chip without it).
       LEFT JOIN LATERAL (
         SELECT AVG(sf.rating)::numeric(3,2) AS series_rating_avg,
                COUNT(sf.id)::int            AS series_rating_count
         FROM session_feedback sf
         JOIN sessions s2 ON s2.id = sf.session_id
         WHERE LOWER(s2.name) = LOWER(s.name)
       ) sr ON true
       WHERE s.id = $1`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Session not found' });

    // If authenticated, check if this member has a booking
    let myBooking = null;
    let myWaitlistPos = null;
    if (req.member) {
      const bRes = await query(
        'SELECT id, status, qr_token, checked_in_at FROM bookings WHERE member_id=$1 AND session_id=$2',
        [req.member.id, req.params.id]
      );
      myBooking = bRes.rows[0] || null;

      if (!myBooking) {
        const wRes = await query(
          'SELECT position FROM waiting_list WHERE member_id=$1 AND session_id=$2',
          [req.member.id, req.params.id]
        );
        myWaitlistPos = wRes.rows[0]?.position || null;
      }
    }

    // Assigned ambassadors — surfaced as a flat array so the admin form
    // can pre-fill its multi-select. Pre-migration DBs fall through silently.
    let assignedAmbassadors = [];
    try {
      const a = await query(
        `SELECT sa.ambassador_id, m.first_name, m.last_name, m.email
           FROM session_ambassadors sa
           JOIN members m ON m.id = sa.ambassador_id
          WHERE sa.session_id = $1
          ORDER BY m.first_name`,
        [req.params.id]
      );
      assignedAmbassadors = a.rows;
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') throw e;
    }

    res.json({
      session: _decorateLiveStatus(rows[0]),
      assigned_ambassadors: assignedAmbassadors,
      myBooking, myWaitlistPos,
    });
  } catch (err) { next(err); }
});

// ── POST /api/sessions — Admin creates session ────────────────
router.post('/', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const {
      name, tribe_id, activity_id, city_id, description, coach_id, location,
      location_maps_url, session_type = 'free', price = 0, capacity,
      scheduled_at, duration_mins = 60, points_reward = 10,
      is_live_enabled = false, repeat_dates,
      // New fields
      session_category = 'regular',  // regular, social, team_sports
      sport_type,                    // padel, football, volleyball, badminton
      courts,                        // JSONB array for team sports
      // Paid-session pricing (Theme 11). price already exists; price_points
      // and currency_code are new — both optional, default to 0/AED.
      price_points = 0,
      currency_code = 'AED',
      // Hover-preview video shown over the session card on /sessions
      intro_video_url,
      // Live streaming wiring — admin per-session toggle + assigned
      // ambassadors who are permitted to broadcast on it.
      is_streamable = false,
      assigned_ambassador_ids = [],
      // Corporate-exclusive + online session support (Phase 3)
      corporate_account_id = null,
      is_corporate_only = false,
      is_online = false,
      stream_url = null,
      // Sponsor "Powered by" (partnership packages) — optional per session
      sponsor_name = null,
      sponsor_logo_url = null,
      sponsor_url = null,
    } = req.body;

    if (!name || !city_id || !scheduled_at || !location) {
      return res.status(400).json({ error: 'name, city_id, scheduled_at, location required' });
    }

    const dates = repeat_dates?.length
      ? repeat_dates
      : [scheduled_at];

    const created = await transaction(async (client) => {
      const sessions = [];
      for (const date of dates) {
        // Try the full INSERT first (with price_points/currency_code).
        // Falls back to the legacy column set if migrate-paid-sessions
        // hasn't been run yet. Wrapped in SAVEPOINT so the column-missing
        // error doesn't poison the surrounding transaction (bare try/catch
        // would leave Postgres in an aborted state and break commit).
        await client.query('SAVEPOINT ins_paid');
        let result;
        try {
          result = await client.query(
            `INSERT INTO sessions
              (name, tribe_id, city_id, description, coach_id, location,
               location_maps_url, session_type, price, price_points, currency_code,
               capacity, scheduled_at, duration_mins, points_reward, is_live_enabled, is_recurring,
               session_category, sport_type, courts, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
             RETURNING *`,
            [name, tribe_id, city_id, description, coach_id, location,
             location_maps_url, session_type, price,
             Math.max(0, parseInt(price_points) || 0),
             (currency_code || 'AED').toUpperCase(),
             capacity, date,
             duration_mins, points_reward, is_live_enabled,
             dates.length > 1, session_category, sport_type || null,
             courts ? JSON.stringify(courts) : null, req.member.id]
          );
          await client.query('RELEASE SAVEPOINT ins_paid');
        } catch (e) {
          if (e.code !== '42703') throw e;
          await client.query('ROLLBACK TO SAVEPOINT ins_paid');
          result = await client.query(
            `INSERT INTO sessions
              (name, tribe_id, city_id, description, coach_id, location,
               location_maps_url, session_type, price, capacity, scheduled_at,
               duration_mins, points_reward, is_live_enabled, is_recurring,
               session_category, sport_type, courts, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
             RETURNING *`,
            [name, tribe_id, city_id, description, coach_id, location,
             location_maps_url, session_type, price, capacity, date,
             duration_mins, points_reward, is_live_enabled,
             dates.length > 1, session_category, sport_type || null,
             courts ? JSON.stringify(courts) : null, req.member.id]
          );
        }
        const { rows } = result;
        // Apply activity_id post-INSERT so we don't have to rewire two big
        // VALUES lists for it. SAVEPOINT keeps the column-missing case
        // (pre-migration DB) from poisoning the transaction.
        if (activity_id) {
          await client.query('SAVEPOINT set_activity');
          try {
            await client.query(`UPDATE sessions SET activity_id=$1 WHERE id=$2`, [activity_id, rows[0].id]);
            rows[0].activity_id = activity_id;
            await client.query('RELEASE SAVEPOINT set_activity');
          } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT set_activity');
            if (e.code !== '42703') throw e;
          }
        }
        // required_levels (founder 2026-12-12) — gate registration to
        // members whose stored sport level matches one of the saved
        // levels. Same SAVEPOINT pattern so pre-migration DBs skip.
        if (req.body.required_levels !== undefined) {
          await client.query('SAVEPOINT set_required_levels');
          try {
            const rl = Array.isArray(req.body.required_levels) && req.body.required_levels.length
              ? JSON.stringify(req.body.required_levels)
              : null;
            await client.query(`UPDATE sessions SET required_levels=$1 WHERE id=$2`,
              [rl, rows[0].id]);
            rows[0].required_levels = rl ? JSON.parse(rl) : null;
            await client.query('RELEASE SAVEPOINT set_required_levels');
          } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT set_required_levels');
            if (e.code !== '42703') throw e;
          }
        }
        // intro_video_url — same SAVEPOINTed UPDATE pattern so a pre-migration
        // DB without the column doesn't break session creation.
        if (intro_video_url !== undefined) {
          await client.query('SAVEPOINT set_intro');
          try {
            await client.query(`UPDATE sessions SET intro_video_url=$1 WHERE id=$2`, [intro_video_url || null, rows[0].id]);
            rows[0].intro_video_url = intro_video_url || null;
            await client.query('RELEASE SAVEPOINT set_intro');
          } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT set_intro');
            if (e.code !== '42703') throw e;
          }
        }
        // Sponsor "Powered by" — same defensive SAVEPOINT pattern so a
        // pre-migration DB (no sponsor_* columns) doesn't break creation.
        {
          const sp = _sanitizeSponsor(req.body);
          await client.query('SAVEPOINT set_sponsor');
          try {
            await client.query(
              `UPDATE sessions SET sponsor_name=$1, sponsor_logo_url=$2, sponsor_url=$3 WHERE id=$4`,
              [sp.sponsor_name, sp.sponsor_logo_url, sp.sponsor_url, rows[0].id]
            );
            Object.assign(rows[0], sp);
            await client.query('RELEASE SAVEPOINT set_sponsor');
          } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT set_sponsor');
            if (e.code !== '42703') throw e;
          }
        }
        // 30x30 Challenges (founder 2026-10-19): a '30x30_challenge' slot is
        // linked to its challenge + stage (qualifier / final).
        {
          const hub = _hubChallengeFields(req.body);
          await client.query('SAVEPOINT set_hubch');
          try {
            await client.query(`UPDATE sessions SET hub_challenge_id=$1, hub_challenge_stage=$2 WHERE id=$3`,
              [hub.hub_challenge_id, hub.hub_challenge_stage, rows[0].id]);
            Object.assign(rows[0], hub);
            await client.query('RELEASE SAVEPOINT set_hubch');
          } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT set_hubch');
            if (e.code !== '42703' && e.code !== '22P02') throw e;
          }
        }
        // is_streamable + assigned_ambassador_ids — same defensive pattern
        // so pre-migration DBs (no is_streamable column / no
        // session_ambassadors table) silently fall through.
        await client.query('SAVEPOINT set_streamable');
        try {
          await client.query(`UPDATE sessions SET is_streamable=$1 WHERE id=$2`,
            [!!is_streamable, rows[0].id]);
          rows[0].is_streamable = !!is_streamable;
          await client.query('RELEASE SAVEPOINT set_streamable');
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT set_streamable');
          if (e.code !== '42703') throw e;
        }
        // Corporate-exclusive + online session fields (Phase 3) — same
        // SAVEPOINT pattern so pre-migration DBs don't break creation.
        await client.query('SAVEPOINT set_corp');
        try {
          await client.query(
            `UPDATE sessions
                SET corporate_account_id = $1,
                    is_corporate_only = $2,
                    is_online = $3,
                    stream_url = $4
              WHERE id = $5`,
            [
              is_corporate_only ? (corporate_account_id || null) : null,
              !!is_corporate_only,
              !!is_online,
              is_online ? (stream_url || null) : null,
              rows[0].id,
            ]
          );
          rows[0].corporate_account_id = is_corporate_only ? (corporate_account_id || null) : null;
          rows[0].is_corporate_only = !!is_corporate_only;
          rows[0].is_online = !!is_online;
          rows[0].stream_url = is_online ? (stream_url || null) : null;
          await client.query('RELEASE SAVEPOINT set_corp');
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT set_corp');
          if (e.code !== '42703') throw e;
        }

        if (Array.isArray(assigned_ambassador_ids) && assigned_ambassador_ids.length) {
          await client.query('SAVEPOINT set_ambs');
          try {
            for (const ambId of assigned_ambassador_ids) {
              if (!ambId) continue;
              await client.query(
                `INSERT INTO session_ambassadors (session_id, ambassador_id, assigned_by)
                      VALUES ($1, $2, $3)
                 ON CONFLICT (session_id, ambassador_id) DO NOTHING`,
                [rows[0].id, ambId, req.member.id]
              );
            }
            await client.query('RELEASE SAVEPOINT set_ambs');
          } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT set_ambs');
            if (e.code !== '42P01' && e.code !== '42703') throw e;
          }
        }

        // Persist ends_at = scheduled_at + duration_mins so the session has
        // an explicit end time (admin form derives duration from start+end
        // pickers, but we recompute on the server as the source of truth).
        await client.query('SAVEPOINT set_ends');
        try {
          const r2 = await client.query(
            `UPDATE sessions SET ends_at = scheduled_at + ($1 || ' minutes')::interval
              WHERE id = $2 RETURNING ends_at`,
            [String(duration_mins || 60), rows[0].id]
          );
          if (r2.rows[0]) rows[0].ends_at = r2.rows[0].ends_at;
          await client.query('RELEASE SAVEPOINT set_ends');
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT set_ends');
          if (e.code !== '42703') throw e; // ends_at column missing — silently skip
        }
        sessions.push(rows[0]);
      }
      return sessions;
    });

    res.status(201).json({ sessions: created });
  } catch (err) { next(err); }
});

// ── PATCH /api/sessions/:id/complete ─────────────────────────
router.patch('/:id/complete', authenticate, async (req, res, next) => {
  try {
    if (!req.member.is_admin && !req.member.is_ambassador && !req.member.is_coach) {
      return res.status(403).json({ error: 'Admin, ambassador or coach required' });
    }

    await query(
      `UPDATE sessions SET status='completed', completed_at=NOW(), updated_at=NOW()
       WHERE id=$1 AND status != 'completed'`,
      [req.params.id]
    );

    // Award points to all attended members
    await awardSessionPoints(req.params.id);

    // Trigger post-session feedback prompt (would send push notifications)
    res.json({ message: 'Session completed' });
  } catch (err) { next(err); }
});

// ── GET /api/sessions/:id/attendance ─────────────────────────
router.get('/:id/attendance', authenticate, requireScanner, async (req, res, next) => {
  try {
    const sql = (review) =>
      `SELECT b.id, b.status, b.qr_token, b.checked_in_at, b.check_in_method,
              ${review ? 'b.checkin_review, b.checkin_requested_at,' : ''}
              m.id AS member_id, m.first_name, m.last_name,
              m.member_number, m.avatar_url,
              t.name AS tribe_name, t.slug AS tribe_slug
       FROM bookings b
       JOIN members m ON m.id = b.member_id
       LEFT JOIN tribes t ON t.id = m.tribe_id
       WHERE b.session_id = $1
         AND b.status IN ('confirmed','attended')
       ORDER BY b.checked_in_at NULLS LAST, m.first_name`;
    let rows;
    try { ({ rows } = await query(sql(true), [req.params.id])); }
    catch (e) { if (e.code !== '42703') throw e; ({ rows } = await query(sql(false), [req.params.id])); }
    res.json({ attendance: rows });
  } catch (err) { next(err); }
});

// ── Finish a check-in ─────────────────────────────────────────
// Marks the booking attended and runs the side effects (streak, inactivity
// clock, referral reward, achievements). Used by live check-ins and by an
// admin approving a manual one — then `at` is the ORIGINAL request time and
// `late` is true. recordCheckin() assumes check-ins arrive in date order,
// so a late approval only touches the streak when it isn't older than the
// member's latest check-in (otherwise it would reset their streak).
async function _finalizeCheckin(booking, { by, method, at = new Date(), late = false }) {
  let streakNow = 0;
  try {
    let record = true;
    if (late) {
      const { rows } = await query('SELECT last_check_in_at FROM member_streaks WHERE member_id=$1', [booking.member_id]);
      const last = rows.length ? rows[0].last_check_in_at : null;
      record = !last || new Date(last) <= at;
    }
    if (record) streakNow = (await streak.recordCheckin(booking.member_id, at)).current;
  } catch (e) {
    // Streak failure must not block check-in
    console.warn('[streak] recordCheckin failed:', e.message);
  }

  await query(
    `UPDATE bookings
     SET status='attended', checked_in_at=$5,
         checked_in_by=$1, check_in_method=$2,
         streak_at_checkin=$3
     WHERE id=$4`,
    [by, method, streakNow || null, booking.id, at]
  );
  // A QR scan supersedes a manual request still waiting for approval.
  if (!late) {
    query("UPDATE bookings SET checkin_review=NULL WHERE id=$1 AND checkin_review='pending'", [booking.id])
      .catch(function(){ /* column may not exist yet */ });
  }

  // Maintain members.last_session_at — drives the 30-day inactivity rule (#21).
  await query(
    'UPDATE members SET last_session_at = GREATEST(COALESCE(last_session_at, $2), $2) WHERE id = $1',
    [booking.member_id, at]
  ).catch(function(e){ console.warn('[checkin] last_session_at update:', e.message); });

  // Theme 4 / #24 — reward the referrer (if any) for this check-in.
  // 1 pt for free members, 2 pts for premium. Fire-and-forget so a
  // referral failure never fails the check-in for the ambassador.
  referrals.rewardReferrerForCheckin(booking.member_id, booking.session_id)
    .catch(function(){});

  // Theme 5c / #12 — evaluate achievements (session-count + streak
  // milestones) for this member. Idempotent + fire-and-forget.
  achievements.checkAndAward(booking.member_id).catch(function(){});
  return streakNow;
}

// ── Admin: manual check-in approvals ──────────────────────────
// GET  /api/sessions/admin/checkin-approvals?status=pending|approved|rejected|all
// POST /api/sessions/admin/checkin-approvals/approve  { booking_ids: [] }
// POST /api/sessions/admin/checkin-approvals/reject   { booking_ids: [], note? }
router.get('/admin/checkin-approvals', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const status = ['pending', 'approved', 'rejected', 'all'].includes(req.query.status) ? req.query.status : 'pending';
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const { rows } = await query(
      `SELECT b.id AS booking_id, b.status AS booking_status, b.checkin_review AS review,
              b.checkin_requested_at AS requested_at, b.checkin_reviewed_at AS reviewed_at,
              b.checkin_review_note AS note,
              m.id AS member_id, m.first_name, m.last_name, m.member_number, m.avatar_url,
              s.id AS session_id, s.name AS session_name, s.scheduled_at, s.location, s.status AS session_status,
              c.name AS city_name,
              rq.first_name AS requested_by_first, rq.last_name AS requested_by_last,
              rv.first_name AS reviewed_by_first, rv.last_name AS reviewed_by_last
         FROM bookings b
         JOIN members  m  ON m.id = b.member_id
         JOIN sessions s  ON s.id = b.session_id
         LEFT JOIN cities  c  ON c.id = s.city_id
         LEFT JOIN members rq ON rq.id = b.checkin_requested_by
         LEFT JOIN members rv ON rv.id = b.checkin_reviewed_by
        WHERE b.checkin_review IS NOT NULL
          AND ($1 = 'all' OR b.checkin_review = $1)
        ORDER BY CASE WHEN b.checkin_review='pending' THEN 0 ELSE 1 END,
                 b.checkin_requested_at DESC
        LIMIT $2`,
      [status, limit]
    );
    const { rows: counts } = await query(
      `SELECT checkin_review AS review, COUNT(*)::int AS n FROM bookings
        WHERE checkin_review IS NOT NULL GROUP BY checkin_review`
    );
    const c = { pending: 0, approved: 0, rejected: 0 };
    counts.forEach(function(r){ c[r.review] = r.n; });
    res.json({ approvals: rows, counts: c });
  } catch (err) {
    if (err.code === '42703') return res.json({ approvals: [], counts: { pending: 0, approved: 0, rejected: 0 } });
    next(err);
  }
});

function _bookingIds(body) {
  const ids = Array.isArray(body && body.booking_ids) ? body.booking_ids : [];
  return ids.map(String).filter(function(id){ return /^[0-9a-f-]{36}$/i.test(id); }).slice(0, 200);
}

router.post('/admin/checkin-approvals/approve', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const ids = _bookingIds(req.body);
    if (!ids.length) return res.status(400).json({ error: 'booking_ids required' });
    const points = require('../services/points');
    let approved = 0; const skipped = [];
    for (const id of ids) {
      const { rows } = await query(
        `SELECT b.*, s.status AS session_status, s.points_reward, s.name AS session_name
           FROM bookings b JOIN sessions s ON s.id = b.session_id
          WHERE b.id=$1 AND b.checkin_review='pending'`,
        [id]
      );
      if (!rows.length) { skipped.push({ id, reason: 'not pending' }); continue; }
      const b = rows[0];
      if (b.status !== 'confirmed' && b.status !== 'in_progress') {
        // Already attended (QR scanned later) or cancelled — nothing to count.
        await query(
          `UPDATE bookings SET checkin_review=$2, checkin_reviewed_at=NOW(), checkin_reviewed_by=$3,
                  checkin_review_note=COALESCE(checkin_review_note, $4) WHERE id=$1`,
          [id, b.status === 'attended' ? 'approved' : 'rejected', req.member.id,
           b.status === 'attended' ? 'Already checked in by QR' : 'Booking was ' + b.status]
        );
        skipped.push({ id, reason: 'booking ' + b.status });
        continue;
      }
      await _finalizeCheckin(b, {
        by: b.checkin_requested_by || req.member.id,
        method: 'manual',
        at: b.checkin_requested_at ? new Date(b.checkin_requested_at) : new Date(),
        late: true,
      });
      await query(
        `UPDATE bookings SET checkin_review='approved', checkin_reviewed_at=NOW(), checkin_reviewed_by=$2 WHERE id=$1`,
        [id, req.member.id]
      );
      // The session already completed → its points run is over; credit this
      // member now, exactly like the hourly auto-complete job does.
      if (b.session_status === 'completed' && Number(b.points_reward) > 0) {
        try {
          await points.awardPoints(b.member_id, b.points_reward, 'session_checkin', `Session attendance: ${b.session_name}`, b.session_id);
          await query('UPDATE bookings SET points_awarded=$1 WHERE id=$2 AND points_awarded=0', [b.points_reward, id]);
        } catch (e) { console.warn('[checkin-approval] points:', e.message); }
      }
      approved++;
    }
    res.json({ approved, skipped });
  } catch (err) { next(err); }
});

router.post('/admin/checkin-approvals/reject', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const ids = _bookingIds(req.body);
    if (!ids.length) return res.status(400).json({ error: 'booking_ids required' });
    const note = String((req.body && req.body.note) || '').trim().slice(0, 300) || null;
    const { rowCount } = await query(
      `UPDATE bookings SET checkin_review='rejected', checkin_reviewed_at=NOW(), checkin_reviewed_by=$2,
              checkin_review_note=$3
        WHERE id = ANY($1::uuid[]) AND checkin_review='pending'`,
      [ids, req.member.id, note]
    );
    res.json({ rejected: rowCount });
  } catch (err) { next(err); }
});

// ── POST /api/sessions/:id/checkin ────────────────────────────
// Ambassador or coach scans QR / manually checks in.
router.post('/:id/checkin', authenticate, requireScanner, async (req, res, next) => {
  try {
    const { qr_token, member_id, method = 'manual' } = req.body;
    if (!qr_token && !member_id) {
      return res.status(400).json({ error: 'qr_token or member_id required' });
    }

    // Get session — must still be upcoming (non-admin). Once a
    // session auto-completes (3h after end time) check-ins close.
    const { rows: sRows } = await query(
      'SELECT id, name, status, points_reward, is_online, scheduled_at, ends_at FROM sessions WHERE id=$1',
      [req.params.id]
    );
    if (!sRows.length) return res.status(404).json({ error: 'Session not found' });
    const session = sRows[0];
    const isAdmin = !!(req.member && req.member.is_admin);

    if (session.status !== 'upcoming' && !isAdmin) {
      return res.status(403).json({
        error: session.status === 'completed'
          ? 'Session already completed. Check-ins closed.'
          : 'Session is not available for check-in (status: ' + session.status + ').',
        code: 'CHECKIN_CLOSED',
      });
    }

    // Rulebook ref: R-CHK-004 (OQ-10). Check-ins are only valid in the
    // window [scheduled_at - 2h, ends_at + CHECKIN_CLOSE_HOURS] (3h since
    // founder 2026-10-25; was 2h). Outside that, scanners
    // get a clear error so a stale screen showing yesterday's session
    // can't mark today's members "attended". Admins can override with
    // ?force=1 (legitimate edge cases: late-finishing event, ambassador
    // catching up on paper attendance sheet hours later).
    // Admins are never limited (founder 2026-11-02): no window for them.
    if (!isAdmin && session.scheduled_at) {
      const TWO_H_MS = 2 * 60 * 60 * 1000;
      const CLOSE_MS = CHECKIN_CLOSE_HOURS * 60 * 60 * 1000;
      const schedMs  = new Date(session.scheduled_at).getTime();
      const endsMs   = session.ends_at
        ? new Date(session.ends_at).getTime()
        : schedMs + 90 * 60 * 1000;            // default duration: 90 min
      const now = Date.now();
      if (now < schedMs - TWO_H_MS) {
        return res.status(400).json({
          error: 'Check-ins open 2 hours before the session.',
          code:  'CHECKIN_TOO_EARLY',
          opens_at: new Date(schedMs - TWO_H_MS).toISOString(),
        });
      }
      if (now > endsMs + CLOSE_MS) {
        return res.status(400).json({
          error: `Check-ins closed (more than ${CHECKIN_CLOSE_HOURS} hours after the session ended).`,
          code:  'CHECKIN_TOO_LATE',
          closed_at: new Date(endsMs + CLOSE_MS).toISOString(),
        });
      }
    }

    // QR payloads differ by surface: web member QRs encode JSON
    // ({"token": "..."}), mobile QRs encode the raw token. Normalize
    // here so either scanner can check in either booking.
    let normalizedToken = qr_token;
    if (typeof qr_token === 'string' && qr_token.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(qr_token);
        if (parsed && parsed.token) normalizedToken = parsed.token;
      } catch (e) { /* not JSON — use as-is */ }
    }

    // Find booking
    let bookingQuery, bookingParams;
    if (qr_token) {
      // The confirmation email prints a short code (the token's first
      // eight characters as XXXX-XXXX) for when a scanner will not read
      // the QR, so an ambassador can type it instead (founder request 5A,
      // 2026-10-03). Accept either: the full token, or a prefix.
      //
      // The prefix match is scoped to THIS session, and the query returns
      // at most two rows so an ambiguous prefix is detected rather than
      // silently checking in the wrong person.
      const typed = String(normalizedToken || '').replace(/-/g, '').trim().toLowerCase();
      bookingQuery = `SELECT b.*, m.first_name, m.last_name, m.member_number
                      FROM bookings b JOIN members m ON m.id=b.member_id
                      WHERE b.session_id=$2
                        AND (b.qr_token = $1 OR ($3 AND b.qr_token LIKE $1 || '%'))
                      LIMIT 2`;
      bookingParams = [typed, req.params.id, typed.length >= 6 && typed.length < 32];
    } else {
      bookingQuery = `SELECT b.*, m.first_name, m.last_name, m.member_number
                      FROM bookings b JOIN members m ON m.id=b.member_id
                      WHERE b.member_id=$1 AND b.session_id=$2`;
      bookingParams = [member_id, req.params.id];
    }

    const { rows: bRows } = await query(bookingQuery, bookingParams);
    if (!bRows.length) {
      return res.status(404).json({
        error: 'No booking found for this member at this session',
        code: 'NO_BOOKING',
      });
    }

    const booking = bRows[0];
    if (bRows.length > 1) {
      return res.status(409).json({
        error: 'That short code matches more than one booking — scan the QR instead.',
        code: 'AMBIGUOUS_CODE',
      });
    }
    if (booking.status === 'attended') {
      return res.status(409).json({
        error: `${booking.first_name} is already checked in`,
        code: 'ALREADY_CHECKED_IN',
        member: { first_name: booking.first_name, last_name: booking.last_name },
      });
    }
    // Admins can check in any booking — cancelled, unpaid or waiting for
    // approval included (founder 2026-11-02).
    if (isAdmin) {
      const r = await _adminCheckin(booking, session, req.member.id, method);
      return res.json({
        success: true,
        member: { first_name: booking.first_name, last_name: booking.last_name, member_number: booking.member_number },
        checked_in_at: r.at.toISOString(),
        streak: r.streakNow,
        double_points: r.streakNow >= streak.POINTS_DOUBLE_THRESHOLD,
      });
    }
    if (booking.status === 'cancelled') {
      return res.status(400).json({ error: 'Booking was cancelled', code: 'BOOKING_CANCELLED' });
    }
    // Founder report 2026-10-03: an unpaid booking could be checked in.
    // A paid booking is created as pending_payment and only the Stripe
    // webhook (or a points payment) flips it to confirmed — but this gate
    // only ever rejected 'attended' and 'cancelled', so an ambassador
    // looking a member up by name could admit someone who never paid, and
    // the row then became 'attended' and earned points.
    if (booking.status === 'pending_payment') {
      return res.status(402).json({
        error: `${booking.first_name} has not paid for this session yet`,
        code: 'PAYMENT_PENDING',
        member: { first_name: booking.first_name, last_name: booking.last_name },
      });
    }
    // Anything that is not an active booking is not admissible either.
    if (!['confirmed', 'in_progress'].includes(booking.status)) {
      return res.status(400).json({
        error: `Booking is not confirmed (status: ${booking.status})`,
        code: 'BOOKING_NOT_CONFIRMED',
      });
    }

    // Second level of approval (founder 2026-10-16): a MANUAL check-in by an
    // ambassador or coach — picking the member from the list instead of
    // scanning their QR or typing their booking code — waits for an admin.
    // Nothing counts yet (no attendance, streak, points or badges); the
    // admin approves or rejects it in Admin → Check-in approvals. Admins'
    // own manual check-ins and every QR / code check-in stay instant.
    if (!qr_token && member_id && !req.member.is_admin) {
      if (booking.checkin_review === 'pending') {
        return res.status(409).json({
          error: `${booking.first_name}'s check-in is already waiting for an admin to approve it`,
          code: 'CHECKIN_PENDING',
          member: { first_name: booking.first_name, last_name: booking.last_name },
        });
      }
      try {
        await query(
          `UPDATE bookings
              SET checkin_review='pending', checkin_requested_at=NOW(), checkin_requested_by=$1,
                  checkin_reviewed_at=NULL, checkin_reviewed_by=NULL, checkin_review_note=NULL
            WHERE id=$2`,
          [req.member.id, booking.id]
        );
        return res.status(202).json({
          success: true,
          pending: true,
          message: 'Sent to an admin for approval',
          member: { first_name: booking.first_name, last_name: booking.last_name, member_number: booking.member_number },
        });
      } catch (e) {
        if (e.code !== '42703') throw e;   // review columns not added yet (boot race) → old behaviour
      }
    }

    const streakNow = await _finalizeCheckin(booking, { by: req.member.id, method });

    res.json({
      success: true,
      member: {
        first_name: booking.first_name,
        last_name:  booking.last_name,
        member_number: booking.member_number,
      },
      checked_in_at:    new Date().toISOString(),
      streak:           streakNow,
      double_points:    streakNow >= streak.POINTS_DOUBLE_THRESHOLD,
    });
  } catch (err) { next(err); }
});

// ── Admin check-in, no limits (founder 2026-11-02) ─────────────
// Admins can check a member in at ANY time — before, during or long after
// the session — whatever the session's status (completed included) and
// whatever the booking's state (cancelled, unpaid, waitlisted, waiting
// for approval). Shared by the scanner (POST /:id/checkin as an admin)
// and Admin → Sessions → attendees (POST /:id/admin-checkin).
async function _adminCheckin(booking, session, adminId, method) {
  const schedMs = session.scheduled_at ? new Date(session.scheduled_at).getTime() : Date.now();
  const endsMs  = session.ends_at ? new Date(session.ends_at).getTime() : schedMs + 90 * 60 * 1000;
  // A catch-up after check-ins would normally have closed is dated to the
  // session itself, so the streak and "last session" land on that day.
  const late = Date.now() > endsMs + CHECKIN_CLOSE_HOURS * 60 * 60 * 1000;
  const at   = late ? new Date(schedMs) : new Date();
  if (booking.status === 'cancelled') {
    await query('UPDATE bookings SET cancelled_at=NULL, cancel_reason=NULL WHERE id=$1', [booking.id]);
  }
  // An ambassador's manual request still waiting → the admin's check-in approves it.
  await query(
    `UPDATE bookings SET checkin_review='approved', checkin_reviewed_at=NOW(), checkin_reviewed_by=$2
      WHERE id=$1 AND checkin_review='pending'`,
    [booking.id, adminId]
  ).catch(function(){ /* review columns may not exist yet */ });
  const streakNow = await _finalizeCheckin(booking, { by: adminId, method, at, late });
  await query('DELETE FROM waiting_list WHERE member_id=$1 AND session_id=$2', [booking.member_id, booking.session_id])
    .catch(function(){});
  // The session already completed → its points run is over; credit this
  // member now (subscriber-only, gated inside awardPoints).
  if (session.status === 'completed' && Number(session.points_reward) > 0) {
    try {
      const r = await require('../services/points').awardPoints(
        booking.member_id, session.points_reward, 'session_checkin', `Session attendance: ${session.name}`, session.id);
      if (!(r && r.skipped)) {
        await query('UPDATE bookings SET points_awarded=$1 WHERE id=$2 AND points_awarded=0', [session.points_reward, booking.id]);
      }
    } catch (e) { console.warn('[admin-checkin] points:', e.message); }
  }
  return { streakNow, at };
}

// ── POST /api/sessions/:id/admin-checkin ──────────────────────
// Admin → Sessions → attendees. Body: { booking_id } or { member_id }.
// A member with no booking for the session is added on the spot (walk-in).
router.post('/:id/admin-checkin', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const bookingId = String((req.body && req.body.booking_id) || '');
    const memberId  = String((req.body && req.body.member_id) || '');
    const UUID = /^[0-9a-f-]{36}$/i;
    if (!UUID.test(bookingId) && !UUID.test(memberId)) {
      return res.status(400).json({ error: 'booking_id or member_id required' });
    }
    const { rows: sRows } = await query(
      'SELECT id, name, status, points_reward, scheduled_at, ends_at, location FROM sessions WHERE id=$1',
      [req.params.id]
    );
    if (!sRows.length) return res.status(404).json({ error: 'Session not found' });
    const session = sRows[0];

    const findBooking = () => query(
      `SELECT b.*, m.first_name, m.last_name, m.member_number
         FROM bookings b JOIN members m ON m.id = b.member_id
        WHERE b.session_id=$1 AND ${UUID.test(bookingId) ? 'b.id' : 'b.member_id'}=$2`,
      [session.id, UUID.test(bookingId) ? bookingId : memberId]
    );
    let { rows } = await findBooking();
    let walkIn = false;
    if (!rows.length) {
      if (!UUID.test(memberId)) return res.status(404).json({ error: 'Booking not found' });
      // 30x30 finals are for qualified athletes only — no walk-ins (founder 2026-11-12).
      const hub = await query('SELECT hub_challenge_id, hub_challenge_stage FROM sessions WHERE id=$1', [session.id]).then((r) => r.rows[0]).catch(() => null);
      if (hub && hub.hub_challenge_stage === 'final' && hub.hub_challenge_id) {
        const q = await require('../services/hubChallenges').qualifiedMemberIds(hub.hub_challenge_id);
        if (!q.includes(memberId)) {
          return res.status(403).json({ error: 'Only athletes who qualified can take part in the final.', code: 'FINAL_QUALIFIED_ONLY' });
        }
      }
      const { rows: mRows } = await query(
        'SELECT id, member_number, first_name, last_name, email FROM members WHERE id=$1', [memberId]);
      if (!mRows.length) return res.status(404).json({ error: 'Member not found' });
      const m = mRows[0];
      const qrToken = require('crypto').randomBytes(16).toString('hex');
      const qrCode = JSON.stringify({
        id: m.member_number, name: `${m.first_name} ${m.last_name}`, email: m.email,
        session: session.name, loc: session.location, booked: new Date().toISOString(), token: qrToken,
      });
      await query(
        `INSERT INTO bookings (member_id, session_id, qr_code, qr_token, status)
           VALUES ($1,$2,$3,$4,'confirmed') ON CONFLICT (member_id, session_id) DO NOTHING`,
        [m.id, session.id, qrCode, qrToken]
      );
      ({ rows } = await findBooking());
      if (!rows.length) return res.status(500).json({ error: 'Could not add the member to this session' });
      walkIn = true;
    }
    const booking = rows[0];
    if (booking.status === 'attended') {
      return res.status(409).json({
        error: `${booking.first_name} is already checked in`,
        code: 'ALREADY_CHECKED_IN',
        checked_in_at: booking.checked_in_at,
      });
    }
    const r = await _adminCheckin(booking, session, req.member.id, 'admin');
    res.json({
      success: true,
      walk_in: walkIn,
      member: { first_name: booking.first_name, last_name: booking.last_name, member_number: booking.member_number },
      checked_in_at: r.at.toISOString(),
      streak: r.streakNow,
    });
  } catch (err) { next(err); }
});

// ── HELPER: award points after session complete ───────────────
// Honours the 2× streak multiplier (#10.3): if the booking's
// streak_at_checkin was ≥8 at the moment of check-in, the member earns
// double the session's points_reward. The streak snapshot lives on the
// booking row so the multiplier is deterministic regardless of when
// "complete session" is fired.
async function awardSessionPoints(sessionId) {
  const { rows: session } = await query(
    'SELECT id, points_reward, name FROM sessions WHERE id=$1',
    [sessionId]
  );
  if (!session.length) return;
  const basePts = session[0].points_reward;
  const sessionName = session[0].name;

  const { rows: bookings } = await query(
    `SELECT b.id, b.member_id, b.streak_at_checkin, m.subscription_type
     FROM bookings b
     JOIN members m ON m.id = b.member_id
     WHERE b.session_id=$1 AND b.status='attended' AND b.points_awarded=0
       -- Participation rule (founder 2026-09-27): session attendance
       -- points are subscriber-only. The previous free-tier carve-out
       -- (earn the base amount while on a 5+ day streak) is removed —
       -- free members still attend and still build their streak, they
       -- just don't earn points for it. Mirrored by 'session_checkin'
       -- in PARTICIPATION_REASONS so the cron path agrees.
       AND m.subscription_type IN ('premium', 'premium_plus')`,
    [sessionId]
  );

  const doubleThr = await require('../services/streak').getDoubleThreshold();
  for (const booking of bookings) {
    const isPremium = ['premium', 'premium_plus'].includes(booking.subscription_type);
    // 2x streak multiplier stays a Premium perk — free members on a
    // qualifying streak earn the normal base amount. Threshold comes
    // from Admin -> System Config (default 5 days, founder 2026-09-07).
    const mult = (isPremium && booking.streak_at_checkin >= doubleThr) ? 2 : 1;
    const pts  = basePts * mult;
    const description = mult === 2
      ? `2× streak bonus — ${sessionName}`
      : `Session attendance — ${sessionName}`;
    await transaction(async (client) => {
      const { rows: m } = await client.query(
        'SELECT points_balance FROM members WHERE id=$1 FOR UPDATE',
        [booking.member_id]
      );
      const newBalance = (m[0]?.points_balance || 0) + pts;
      const expiresAt  = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

      await client.query(
        `INSERT INTO points_ledger
          (member_id, amount, balance, reason, reference_id, description, expires_at)
         VALUES ($1,$2,$3,'session_checkin',$4,$5,$6)`,
        [booking.member_id, pts, newBalance, sessionId, description, expiresAt]
      );
      await client.query(
        'UPDATE members SET points_balance=$1, last_active_at=NOW() WHERE id=$2',
        [newBalance, booking.member_id]
      );
      await client.query(
        'UPDATE bookings SET points_awarded=$1 WHERE id=$2',
        [pts, booking.id]
      );
    });
  }
}


// ── PUT /api/sessions/:id  (edit session) ────────────────────
router.put('/:id', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      name, tribe_id, activity_id, city_id, description, coach_id, location, location_maps_url,
      session_type, capacity, scheduled_at, duration_mins, points_reward,
      is_live_enabled, session_category, sport_type, courts,
      // Paid-session pricing (Theme 11)
      price = 0, price_points = 0, currency_code = 'AED',
      // Hover-preview video for /sessions card
      intro_video_url,
      // Live streaming per-session: toggle + assigned ambassadors
      is_streamable,
      assigned_ambassador_ids,
      // Corporate-exclusive + online (Phase 3)
      corporate_account_id,
      is_corporate_only,
      is_online,
      stream_url,
    } = req.body;

    // The time before this edit — to tell booked members if it moves.
    let oldScheduledAt = null;
    try {
      const { rows: prev } = await query('SELECT scheduled_at FROM sessions WHERE id=$1', [id]);
      oldScheduledAt = prev.length ? prev[0].scheduled_at : null;
    } catch (_) { /* notices are best-effort */ }

    let rows;
    try {
      const r = await query(
        `UPDATE sessions SET
          name=$1, tribe_id=$2, city_id=$3, description=$4, coach_id=$5, location=$6,
          -- COALESCE on scheduled_at so an EDIT with no date editor in
          -- the form (sEditDate doesn't exist) doesn't wipe the existing
          -- value and trip the NOT NULL constraint.
          location_maps_url=$7, session_type=$8, capacity=$9, scheduled_at=COALESCE($10, scheduled_at),
          duration_mins=$11, points_reward=$12, is_live_enabled=$13,
          session_category=$14, sport_type=$15, courts=$16,
          price=$17, price_points=$18, currency_code=$19,
          updated_at=NOW()
         WHERE id=$20 RETURNING *`,
        [name, tribe_id || null, city_id, description, coach_id, location, location_maps_url,
         session_type, capacity, scheduled_at, duration_mins, points_reward,
         is_live_enabled, session_category, sport_type || null,
         courts ? JSON.stringify(courts) : null,
         Number(price) || 0,
         Math.max(0, parseInt(price_points) || 0),
         (currency_code || 'AED').toUpperCase(),
         id]
      );
      rows = r.rows;
    } catch (e) {
      if (e.code !== '42703') throw e;
      // Pre-migration fallback (price_points / currency_code missing).
      const r = await query(
        `UPDATE sessions SET
          name=$1, tribe_id=$2, city_id=$3, description=$4, coach_id=$5, location=$6,
          -- COALESCE on scheduled_at so an EDIT with no date editor in
          -- the form (sEditDate doesn't exist) doesn't wipe the existing
          -- value and trip the NOT NULL constraint.
          location_maps_url=$7, session_type=$8, capacity=$9, scheduled_at=COALESCE($10, scheduled_at),
          duration_mins=$11, points_reward=$12, is_live_enabled=$13,
          session_category=$14, sport_type=$15, courts=$16, price=$17,
          updated_at=NOW()
         WHERE id=$18 RETURNING *`,
        [name, tribe_id || null, city_id, description, coach_id, location, location_maps_url,
         session_type, capacity, scheduled_at, duration_mins, points_reward,
         is_live_enabled, session_category, sport_type || null,
         courts ? JSON.stringify(courts) : null, Number(price) || 0, id]
      );
      rows = r.rows;
    }
    if (!rows.length) return res.status(404).json({ error: 'Session not found' });

    // Apply activity_id separately so we don't have to expand both UPDATE
    // statements above. Pre-migration DBs (no activity_id column) skip silently.
    if (activity_id !== undefined) {
      try {
        await query(`UPDATE sessions SET activity_id=$1 WHERE id=$2`, [activity_id || null, id]);
        rows[0].activity_id = activity_id || null;
      } catch (e) {
        if (e.code !== '42703') throw e;
      }
    }

    // Required levels (founder 2026-12-12) — same pattern as activity_id:
    // separate UPDATE so the main statements stay compact, pre-migration
    // DBs (no required_levels column) skip silently. An empty / non-array
    // value stores NULL ("open to all").
    if (req.body.required_levels !== undefined) {
      try {
        const rl = Array.isArray(req.body.required_levels) && req.body.required_levels.length
          ? JSON.stringify(req.body.required_levels)
          : null;
        await query(`UPDATE sessions SET required_levels=$1 WHERE id=$2`, [rl, id]);
        rows[0].required_levels = rl ? JSON.parse(rl) : null;
      } catch (e) {
        if (e.code !== '42703') throw e;
      }
    }

    // Hover-preview video — separate UPDATE so we don't expand the big
    // PUT statements above. Pre-migration DBs (no intro_video_url col)
    // skip silently.
    if (intro_video_url !== undefined) {
      try {
        await query(`UPDATE sessions SET intro_video_url=$1 WHERE id=$2`, [intro_video_url || null, id]);
        rows[0].intro_video_url = intro_video_url || null;
      } catch (e) {
        if (e.code !== '42703') throw e;
      }
    }

    // Sponsor "Powered by" — separate UPDATE, only when the admin sent at
    // least one sponsor field. Pre-migration DBs (no sponsor_* cols) skip.
    if (req.body.session_category !== undefined || req.body.hub_challenge_id !== undefined) {
      const hub = _hubChallengeFields(req.body);
      await query(`UPDATE sessions SET hub_challenge_id=$1, hub_challenge_stage=$2 WHERE id=$3`, [hub.hub_challenge_id, hub.hub_challenge_stage, id])
        .catch((e) => { if (e.code !== '42703' && e.code !== '22P02') throw e; });
    }
    if (req.body.sponsor_name !== undefined || req.body.sponsor_logo_url !== undefined || req.body.sponsor_url !== undefined) {
      const sp = _sanitizeSponsor(req.body);
      try {
        await query(`UPDATE sessions SET sponsor_name=$1, sponsor_logo_url=$2, sponsor_url=$3 WHERE id=$4`,
          [sp.sponsor_name, sp.sponsor_logo_url, sp.sponsor_url, id]);
        Object.assign(rows[0], sp);
      } catch (e) {
        if (e.code !== '42703') throw e;
      }
    }

    // Corporate-exclusive + online fields (Phase 3) — separate UPDATE.
    // Pre-migration DBs (no corporate_account_id column) skip silently.
    if (is_corporate_only !== undefined || is_online !== undefined || corporate_account_id !== undefined || stream_url !== undefined) {
      try {
        await query(
          `UPDATE sessions
              SET corporate_account_id = $1,
                  is_corporate_only = $2,
                  is_online = $3,
                  stream_url = $4
            WHERE id = $5`,
          [
            is_corporate_only ? (corporate_account_id || null) : null,
            !!is_corporate_only,
            !!is_online,
            is_online ? (stream_url || null) : null,
            id,
          ]
        );
        rows[0].corporate_account_id = is_corporate_only ? (corporate_account_id || null) : null;
        rows[0].is_corporate_only = !!is_corporate_only;
        rows[0].is_online = !!is_online;
        rows[0].stream_url = is_online ? (stream_url || null) : null;
      } catch (e) {
        if (e.code !== '42703') throw e;
      }
    }

    // Recompute ends_at from scheduled_at + duration_mins so the end time
    // tracks any duration / scheduled_at change. Idempotent + safe pre-migration.
    try {
      const r2 = await query(
        `UPDATE sessions SET ends_at = scheduled_at + ($1 || ' minutes')::interval
          WHERE id = $2 RETURNING ends_at`,
        [String(duration_mins || 60), id]
      );
      if (r2.rows[0]) rows[0].ends_at = r2.rows[0].ends_at;
    } catch (e) {
      if (e.code !== '42703') throw e;
    }

    // Moved? Tell everyone already booked (fire-and-forget).
    if (scheduled_at) _notifyTimeChange(rows[0], oldScheduledAt).catch(() => {});

    // is_streamable — defensive UPDATE, only when the admin sent the field.
    if (is_streamable !== undefined) {
      try {
        await query(`UPDATE sessions SET is_streamable=$1 WHERE id=$2`, [!!is_streamable, id]);
        rows[0].is_streamable = !!is_streamable;
      } catch (e) {
        if (e.code !== '42703') throw e;
      }
    }
    // assigned_ambassador_ids — REPLACE semantics. If the field is sent
    // as an array (even empty), the full set of ambassadors for this
    // session is rewritten to match. Sent as undefined → no change.
    if (Array.isArray(assigned_ambassador_ids)) {
      try {
        await query(`DELETE FROM session_ambassadors WHERE session_id=$1`, [id]);
        for (const ambId of assigned_ambassador_ids) {
          if (!ambId) continue;
          await query(
            `INSERT INTO session_ambassadors (session_id, ambassador_id, assigned_by)
                  VALUES ($1, $2, $3)
             ON CONFLICT (session_id, ambassador_id) DO NOTHING`,
            [id, ambId, req.member.id]
          );
        }
      } catch (e) {
        if (e.code !== '42P01' && e.code !== '42703') throw e;
      }
    }

    res.json({ session: rows[0] });
  } catch (err) { next(err); }
});

// ── GET /api/sessions/:id/attendees ──────────────────────────
// Member-safe "who's going" list (founder 2026-09-15: tapping the
// capacity bar should show the people). Deliberately NOT the scanner
// roster above — this returns only what a member's public profile
// already shows (name, photo, tribe), never email/points/level.
//
// Signed-in members only: an attendee list is a list of real people in
// a real park at a known time, and anonymous scraping of that is not
// something a fitness community should offer. Blocked pairs are hidden
// from each other, and banned members never appear.
// ── GET /api/sessions/:id/courts ──────────────────────────────
// Team-sports court board (founder 2026-08-30): every court with the
// levels it allows, how many seats are left, and WHO is on it with
// their level. Drives the court picker at booking time and the
// "who's playing" view on both app and website.
router.get('/:id/courts', optionalAuth, async (req, res, next) => {
  try {
    const courtsSvc = require('../services/courts');
    const { rows: sRows } = await query(
      'SELECT id, session_category, sport_type, courts FROM sessions WHERE id=$1',
      [req.params.id]
    );
    if (!sRows.length) return res.status(404).json({ error: 'Session not found' });

    const session = sRows[0];
    const courts  = courtsSvc.normalizeCourts(session.courts);
    if (!courts.length) {
      return res.json({ courts: [], sport_type: session.sport_type || null, my_court: null, my_level: null });
    }

    const levelCol = courtsSvc.levelColumnForSport(session.sport_type);
    // Roster. The level column is interpolated from a fixed whitelist
    // (levelColumnForSport), never from user input.
    const levelSelect = levelCol ? `m.${levelCol} AS level` : 'NULL AS level';
    let players = [];
    try {
      const { rows } = await query(
        `SELECT b.court_name, b.member_id, b.created_at,
                m.id, m.first_name, m.last_name, m.avatar_url,
                ${levelSelect},
                t.name AS tribe_name, t.slug AS tribe_slug
           FROM bookings b
           JOIN members m ON m.id = b.member_id
           LEFT JOIN tribes t ON t.id = m.tribe_id
          WHERE b.session_id = $1
            AND b.status IN ('confirmed','attended')
            AND COALESCE(m.is_banned, false) = false
          ORDER BY b.created_at ASC
          LIMIT 300`,
        [req.params.id]
      );
      players = rows;
    } catch (e) {
      // Pre-migration DBs (no tribes / no level column) still answer.
      if (e.code !== '42P01' && e.code !== '42703') throw e;
      const { rows } = await query(
        `SELECT b.court_name, b.member_id, b.created_at,
                m.id, m.first_name, m.last_name, m.avatar_url,
                NULL AS level, NULL AS tribe_name, NULL AS tribe_slug
           FROM bookings b JOIN members m ON m.id = b.member_id
          WHERE b.session_id = $1 AND b.status IN ('confirmed','attended')
          ORDER BY b.created_at ASC LIMIT 300`,
        [req.params.id]
      );
      players = rows;
    }

    // My own level + which court I'm already on (auth optional).
    let myLevel = null;
    let myCourt = null;
    if (req.member) {
      const mine = players.find((p) => p.member_id === req.member.id);
      myCourt = mine ? (mine.court_name || null) : null;
      if (levelCol) {
        try {
          const { rows: meRows } = await query(
            `SELECT ${levelCol} AS level FROM members WHERE id=$1`, [req.member.id]
          );
          myLevel = meRows.length ? meRows[0].level : null;
        } catch (_) { myLevel = null; }
      }
    }

    const shaped = courts.map((c) => {
      const onCourt = players.filter((p) => (p.court_name || '') === c.name);
      const booked  = onCourt.length;
      return {
        court_number: c.court_number,
        name:         c.name,
        levels:       c.levels,
        max_players:  c.max_players,
        booked_count: booked,
        spots_left:   Math.max(0, c.max_players - booked),
        is_full:      booked >= c.max_players,
        matches_my_level: courtsSvc.memberMatchesCourt(c, myLevel),
        players: onCourt.map((p) => ({
          id:         p.id,
          first_name: p.first_name,
          last_name:  p.last_name,
          avatar_url: p.avatar_url,
          level:      p.level || null,
          tribe_name: p.tribe_name || null,
          tribe_slug: p.tribe_slug || null,
        })),
      };
    });

    // Anyone booked without a court (legacy bookings, or booked before
    // courts existed) — surfaced so nobody silently disappears.
    const named = new Set(courts.map((c) => c.name));
    const unassigned = players.filter((p) => !p.court_name || !named.has(p.court_name));

    res.json({
      courts: shaped,
      sport_type: session.sport_type || null,
      my_court: myCourt,
      my_level: myLevel,
      unassigned: unassigned.map((p) => ({
        id: p.id, first_name: p.first_name, last_name: p.last_name,
        avatar_url: p.avatar_url, level: p.level || null,
      })),
    });
  } catch (err) { next(err); }
});

router.get('/:id/attendees', authenticate, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT m.id, m.first_name, m.last_name, m.avatar_url,
              t.name AS tribe_name, t.slug AS tribe_slug,
              b.status, b.created_at AS registered_at, b.court_name
       FROM bookings b
       JOIN members m ON m.id = b.member_id
       LEFT JOIN tribes t ON t.id = m.tribe_id
       WHERE b.session_id = $1
         AND b.status IN ('confirmed','attended')
         AND COALESCE(m.is_banned, false) = false
         AND NOT EXISTS (
           SELECT 1 FROM friendships f
            WHERE f.status = 'blocked'
              AND ((f.requester_id = $2 AND f.addressee_id = m.id)
                OR (f.requester_id = m.id AND f.addressee_id = $2))
         )
       ORDER BY b.created_at ASC
       LIMIT 200`,
      [req.params.id, req.member.id]
    );
    res.json({ attendees: rows, total: rows.length });
  } catch (err) {
    // Pre-migration DBs without friendships/tribes still answer.
    if (err.code === '42P01' || err.code === '42703') {
      try {
        const { rows } = await query(
          `SELECT m.id, m.first_name, m.last_name, m.avatar_url,
                  NULL AS tribe_name, NULL AS tribe_slug, b.status, b.created_at AS registered_at
           FROM bookings b JOIN members m ON m.id = b.member_id
           WHERE b.session_id = $1 AND b.status IN ('confirmed','attended')
           ORDER BY b.created_at ASC LIMIT 200`,
          [req.params.id]
        );
        return res.json({ attendees: rows, total: rows.length });
      } catch (e2) { return next(e2); }
    }
    next(err);
  }
});

// ── GET /api/sessions/:id/registrations ──────────────────────
// requireScanner: this returns booked members' email/points/level —
// PII that ordinary members must not be able to enumerate.
router.get('/:id/registrations', authenticate, requireScanner, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT b.id, b.status, b.created_at AS registered_at, b.court_name,
              b.checked_in_at, b.check_in_method, m.id AS member_id,
              m.first_name, m.last_name, m.member_number, m.email,
              m.padel_level, m.sports_preferences, m.points_balance
       FROM bookings b
       JOIN members m ON m.id = b.member_id
       WHERE b.session_id = $1
       ORDER BY b.created_at ASC`,
      [req.params.id]
    );
    res.json({ registrations: rows, total: rows.length });
  } catch (err) { next(err); }
});


// ── PATCH /api/sessions/:id/cancel ────────────────────────────
// Admin cancels a whole session. Default behaviour (Theme 11.2):
// every confirmed booking is auto-refunded — points returned to wallet,
// Stripe payments refunded — because this is ATP cancelling, not the
// member, so the 12h cutoff doesn't apply (force_refund=true). Pass
// ?refund=skip to keep the cancellation but skip refunds (rare case).
router.patch('/:id/cancel', authenticate, requireAdmin, async (req, res, next) => {
  // PATCH /series/cancel is registered further down; without this it was
  // swallowed here ("series" isn't a uuid → 500) and never ran.
  if (req.params.id === 'series') return next('route');
  try {
    const { reason } = req.body;
    const skipRefund = (String(req.query.refund || '').toLowerCase() === 'skip');

    const { rows } = await query(
      `UPDATE sessions SET status='cancelled', cancellation_reason=$1, updated_at=NOW()
       WHERE id=$2 RETURNING *`,
      [reason || null, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Session not found' });

    const refundResults = await _cancelSessionBookings(rows[0], { reason, skipRefund, actorId: req.member.id });
    res.json({
      session: rows[0],
      refunds: refundResults,
      refunds_skipped: skipRefund,
    });
  } catch (err) { next(err); }
});

// Cancels every booking on a session ATP just cancelled, refunds each
// one the way it was paid (points → points, card → card) through the
// same flow a member/admin cancel uses (routes/bookings.js
// _cancelAndMaybeRefund, forced past the 12h rule), then tells members
// in-app + by email. One booking failing never stops the others.
// Shared by the single-session and the series cancel.
async function _cancelSessionBookings(session, { reason, skipRefund, actorId }) {
  const refundResults = [];
  if (!skipRefund) {
    const { rows: bks } = await query(
      `SELECT b.*, s.scheduled_at, s.session_type, s.name AS session_name
         FROM bookings b JOIN sessions s ON s.id = b.session_id
        WHERE b.session_id=$1
          AND b.status IN ('confirmed','pending_payment')`,
      [session.id]
    ).catch(() => ({ rows: [] }));

    // Lazy-require: bookings.js doesn't need this file, so no cycle.
    const { _cancelAndMaybeRefund } = require('./bookings.js');
    for (const b of bks) {
      try {
        const out = await _cancelAndMaybeRefund(b, {
          byAdmin: true, forceRefund: true, reason: 'session_cancelled',
          ledgerNote: 'Refund (session cancelled)', actorId,
        });
        if (out.alreadyCancelled) continue;
        const r = out.response;
        refundResults.push({
          booking_id: b.id,
          member_id: b.member_id,
          method: b.payment_method,
          refunded_points: r.refunded_points,
          refunded_amount: r.refunded_amount,
          refunded_currency: r.refunded_currency,
          stripe_refund_id: r.stripe_refund_id,
          stripe_error: r.stripe_refund_error,
        });
      } catch (e) {
        console.warn('[sessions/cancel] booking cancel failed', b.id, e.message);
        refundResults.push({ booking_id: b.id, member_id: b.member_id, method: b.payment_method, error: e.message });
      }
    }
  }

  // Notify registered members via notifications table
  await query(
    `INSERT INTO notifications (member_id, type, title, body)
     SELECT b.member_id, 'session_cancelled', $1, $2
     FROM bookings b WHERE b.session_id=$3 AND b.status IN ('confirmed','cancelled')
                        AND b.cancelled_at >= NOW() - INTERVAL '5 minutes'`,
    [`Session Cancelled: ${session.name}`,
     reason || (skipRefund
       ? 'This session has been cancelled by the organiser.'
       : 'This session has been cancelled by the organiser. Any payment has been refunded.'),
     session.id]
  ).catch(() => {});

  // Audit 4.2 — actually deliver email so members find out before
  // they show up at the venue. Best-effort, fire-and-forget; the
  // notifications row above is the source of truth in-app. (The refund
  // itself gets its own confirmation email from services/refunds.js.)
  try {
    const emailService = require('../services/email');
    const { rows: affected } = await query(
      `SELECT m.id, m.first_name, m.email
         FROM bookings b
         JOIN members m ON m.id = b.member_id
        WHERE b.session_id = $1
          AND b.cancelled_at >= NOW() - INTERVAL '5 minutes'
          AND m.email IS NOT NULL`,
      [session.id]
    );
    // Refund per MEMBER (one booking per member per session) so each
    // email's "we credited X back" line is theirs. It was keyed by
    // booking id but looked up by member id, so the line never showed.
    const refundByMember = {};
    for (const r of refundResults) refundByMember[r.member_id] = r;
    // Don't await the loop — just kick them off in parallel.
    Promise.all(affected.map((m) => emailService.sendSessionCancellation(
      { id: m.id, first_name: m.first_name, email: m.email },
      { name: session.name, scheduled_at: session.scheduled_at, cancellation_reason: reason || null },
      refundByMember[m.id] || null
    ).catch(function(e){ console.warn('[email] cancellation send failed for', m.email, e.message); }))).catch(() => {});
  } catch (e) {
    console.warn('[sessions/cancel] email notify failed:', e.message);
  }
  return refundResults;
}

// ── PATCH /api/sessions/series/:name/cancel ───────────────────
// ── Series helpers (founder 2026-08-07: "save on one session should
// ask whether to apply to the whole series"). A series is every
// UPCOMING session sharing the same name (case-insensitive) in the
// same city — the same grouping series/cancel already uses.

// How many OTHER upcoming sessions are in this series? The admin UI
// asks this before offering the "apply to whole series" choice.
router.get('/admin/series-count', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const name = String(req.query.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name required' });
    const params = [name];
    let where = `LOWER(name)=LOWER($1) AND status='upcoming' AND scheduled_at >= NOW()`;
    if (req.query.city_id)    { params.push(req.query.city_id);    where += ` AND city_id=$${params.length}`; }
    if (req.query.exclude_id) { params.push(req.query.exclude_id); where += ` AND id<>$${params.length}`; }
    const { rows } = await query(`SELECT COUNT(*)::int AS n FROM sessions WHERE ${where}`, params);
    res.json({ count: rows[0].n });
  } catch (err) { next(err); }
});

// Apply an edit to every upcoming session in the series. Dynamic SET
// from an allowlist — scheduled_at is deliberately NOT allowed (each
// occurrence keeps its own date/time), and ambassador assignments stay
// per-session. match_name is the series' ORIGINAL name so renaming one
// session can rename the whole series.
router.patch('/admin/series-update', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const matchName = String(req.body.match_name || req.body.name || '').trim();
    if (!matchName) return res.status(400).json({ error: 'match_name required' });

    const ALLOWED = [
      'name','description','location','location_maps_url','session_type',
      'capacity','duration_mins','points_reward','is_live_enabled',
      'session_category','sport_type','price','price_points','currency_code',
      'coach_id','tribe_id','activity_id','city_id','intro_video_url',
      'sponsor_name','sponsor_logo_url','sponsor_url',
      'is_streamable','is_online','stream_url',
      'is_corporate_only','corporate_account_id',
    ];
    const sets = [];
    const params = [];
    for (const col of ALLOWED) {
      if (req.body[col] === undefined) continue;
      params.push(req.body[col] === '' ? null : req.body[col]);
      sets.push(`${col}=$${params.length}`);
    }
    // courts is JSONB — stringify like PUT /:id does
    if (req.body.courts !== undefined) {
      params.push(req.body.courts ? JSON.stringify(req.body.courts) : null);
      sets.push(`courts=$${params.length}`);
    }
    // required_levels is JSONB — same pattern as courts
    if (req.body.required_levels !== undefined) {
      params.push(Array.isArray(req.body.required_levels) && req.body.required_levels.length
        ? JSON.stringify(req.body.required_levels)
        : null);
      sets.push(`required_levels=$${params.length}`);
    }
    // 30x30 Challenges: the challenge link travels WITH the category. A
    // series edit used to copy the category alone — it turned every
    // "Reebok burpee Challenge" slot into a 30x30 Hub session and left the
    // new ones unlinked, so they vanished from the challenge calendar
    // (founder 2026-10-21).
    if (req.body.session_category !== undefined) {
      const hub = _hubChallengeFields(req.body);
      params.push(hub.hub_challenge_id);    sets.push(`hub_challenge_id=$${params.length}`);
      params.push(hub.hub_challenge_stage); sets.push(`hub_challenge_stage=$${params.length}`);
    }
    // New time of day for the whole series (founder 2026-10-08): each
    // session keeps its own date and moves to this Dubai clock time.
    const timeOfDay = String(req.body.time_of_day || '');
    if (timeOfDay) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) {
        return res.status(400).json({ error: 'time_of_day must be HH:MM' });
      }
      params.push(timeOfDay);
      sets.push(`scheduled_at=(((scheduled_at AT TIME ZONE '${TIME_TZ}')::date + $${params.length}::time) AT TIME ZONE '${TIME_TZ}')`);
    }
    if (!sets.length) return res.status(400).json({ error: 'no fields to update' });

    params.push(matchName);
    let where = `LOWER(name)=LOWER($${params.length}) AND status='upcoming' AND scheduled_at >= NOW()`;
    if (req.body.match_city_id) { params.push(req.body.match_city_id); where += ` AND city_id=$${params.length}`; }
    if (req.body.exclude_id)    { params.push(req.body.exclude_id);    where += ` AND id<>$${params.length}`; }

    try {
      // Old times first, so booked members can be told what moved.
      // Same filter as the UPDATE, numbered from $1 for this SELECT.
      const bParams = [matchName];
      let bWhere = `LOWER(name)=LOWER($1) AND status='upcoming' AND scheduled_at >= NOW()`;
      if (req.body.match_city_id) { bParams.push(req.body.match_city_id); bWhere += ` AND city_id=$${bParams.length}`; }
      if (req.body.exclude_id)    { bParams.push(req.body.exclude_id);    bWhere += ` AND id<>$${bParams.length}`; }
      const { rows: before } = timeOfDay
        ? await query(`SELECT id, scheduled_at FROM sessions WHERE ${bWhere}`, bParams).catch(() => ({ rows: [] }))
        : { rows: [] };
      const { rows } = await query(
        `UPDATE sessions SET ${sets.join(', ')}, updated_at=NOW() WHERE ${where} RETURNING *`,
        params
      );
      if (timeOfDay || req.body.duration_mins !== undefined) {
        await query(
          `UPDATE sessions SET ends_at = scheduled_at + (COALESCE(duration_mins, 60) || ' minutes')::interval
            WHERE id = ANY($1::uuid[])`,
          [rows.map(r => r.id)]
        ).catch((e) => { if (e.code !== '42703') throw e; });
      }
      if (timeOfDay) {
        const oldById = Object.fromEntries(before.map(b => [b.id, b.scheduled_at]));
        for (const r of rows) _notifyTimeChange(r, oldById[r.id]).catch(() => {});
      }
      res.json({ updated: rows.length, ids: rows.map(r => r.id) });
    } catch (e) {
      // Pre-migration DB missing one of the newer columns — retry with
      // only the columns that exist rather than failing the whole save.
      if (e.code !== '42703') throw e;
      res.status(409).json({ error: 'A column in this update does not exist on this database yet. The single session was saved; series apply skipped.' });
    }
  } catch (err) { next(err); }
});

router.patch('/series/cancel', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { name, city_id, reason } = req.body;
    if (!name || !city_id) return res.status(400).json({ error: 'name and city_id are required' });
    const { rows } = await query(
      `UPDATE sessions SET status='cancelled', cancellation_reason=$1, updated_at=NOW()
       WHERE name=$2 AND city_id=$3 AND status='upcoming' RETURNING *`,
      [reason || null, name, city_id]
    );
    // Each cancelled session's bookings are cancelled + refunded exactly
    // like a single-session cancel. Before this, a series cancel left
    // every booking 'confirmed' on a cancelled session and nobody was
    // refunded or told.
    const refundResults = [];
    for (const sess of rows) {
      try {
        const r = await _cancelSessionBookings(sess, { reason, skipRefund: false, actorId: req.member.id });
        refundResults.push(...r.map((x) => ({ ...x, session_id: sess.id })));
      } catch (e) {
        console.warn('[sessions/series-cancel] refunds failed for', sess.id, e.message);
      }
    }
    res.json({ cancelled: rows.length, ids: rows.map(r => r.id), refunds: refundResults });
  } catch (err) { next(err); }
});

// ════════════════════════════════════════════════════════════════
// SESSION NAME TEMPLATES (Settings → curated list of names admin
// picks from when creating new sessions). Selecting a template's
// name auto-populates the form from the last session of that name.
// ════════════════════════════════════════════════════════════════

// Admin list — includes inactive
router.get('/admin/templates', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, name, description, is_active, sort_order, created_at
         FROM session_templates
        ORDER BY is_active DESC, sort_order ASC, name ASC`
    );
    res.json({ templates: rows });
  } catch (err) {
    if (err.code === '42P01') return res.json({ templates: [] });
    next(err);
  }
});

router.post('/admin/templates', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name required' });
    const { rows } = await query(
      `INSERT INTO session_templates (name, description, sort_order, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [name, req.body?.description || null, parseInt(req.body?.sort_order, 10) || 100, req.member.id]
    );
    res.json({ template: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A template with this name already exists.' });
    next(err);
  }
});

router.patch('/admin/templates/:id', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const allowed = ['name', 'description', 'is_active', 'sort_order'];
    const sets = []; const params = [];
    for (const k of allowed) {
      if (k in (req.body || {})) { params.push(req.body[k]); sets.push(`${k} = $${params.length}`); }
    }
    if (!sets.length) return res.status(400).json({ error: 'no fields to update' });
    params.push(req.params.id);
    const { rows } = await query(
      `UPDATE session_templates SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Template not found' });
    res.json({ template: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A template with this name already exists.' });
    next(err);
  }
});

router.delete('/admin/templates/:id', authenticate, requireAdmin, async (req, res, next) => {
  try {
    // Soft-deactivate rather than hard-delete (preserves audit of which
    // template a session was originally created from, even if the
    // template later gets retired).
    const { rows } = await query(
      `UPDATE session_templates SET is_active = false, updated_at = NOW()
        WHERE id = $1 RETURNING id`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Template not found' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ── Auto-populate: last session details by template name ────
// When the admin selects a template name in the create-session form,
// this returns the most recent session with that name so the form can
// pre-fill description, duration, capacity, points, location, tribe,
// activity, category, etc. The actual date/time is intentionally NOT
// returned — those must be set per-session.
router.get('/admin/templates/last-details', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const name = String(req.query.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name required' });
    // SELECT * — an explicit column list here 500s the whole auto-fill
    // the moment prod lags one migration behind (founder hit an HTTP
    // 500 on this, 2026-08-24). One row; the client ignores unknown
    // keys and null-guards the ones it sets.
    const { rows } = await query(
      `SELECT s.* FROM sessions s
        WHERE LOWER(s.name) = LOWER($1)
        ORDER BY s.created_at DESC
        LIMIT 1`,
      [name]
    );
    // Founder 2026-10-18: the previous session's ambassadors come along too.
    let assigned_ambassador_ids = [];
    if (rows[0]) {
      try {
        const a = await query('SELECT ambassador_id FROM session_ambassadors WHERE session_id = $1', [rows[0].id]);
        assigned_ambassador_ids = a.rows.map((r) => r.ambassador_id);
      } catch (e) { if (e.code !== '42P01') throw e; }
    }
    res.json({ defaults: rows[0] || null, assigned_ambassador_ids });
  } catch (err) {
    if (err.code === '42P01') return res.json({ defaults: null });
    // Auto-fill is a convenience: degrade with the REAL reason attached
    // so the admin toast shows it and a screenshot is diagnosable.
    console.error('[sessions] last-details failed:', err.message);
    res.status(500).json({ error: err.message, code: err.code || null });
  }
});

// ── GET /api/sessions/admin/locations ───────────────────────────
// Every venue typed on a session before, with the latest Google Maps
// link used for it — the admin form fills the Maps field as soon as a
// known venue is typed (founder 2026-10-18). Matched case-insensitively.
router.get('/admin/locations', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT DISTINCT ON (LOWER(TRIM(location)))
              TRIM(location) AS location, TRIM(location_maps_url) AS maps_url, city_id
         FROM sessions
        WHERE COALESCE(TRIM(location), '') <> ''
          AND COALESCE(TRIM(location_maps_url), '') <> ''
        ORDER BY LOWER(TRIM(location)), created_at DESC`
    );
    res.json({ locations: rows });
  } catch (err) { next(err); }
});

// ── GET /api/sessions/ambassador/my-sessions ────────────────────
// Upcoming sessions THIS member is assigned to as ambassador (founder
// 2026-09-08: the dashboard listed every session in the next 24h, not
// the ones they were nominated for).
router.get('/ambassador/my-sessions', authenticate, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT s.id, s.name, s.scheduled_at, s.location, s.duration_mins,
              t.slug AS tribe_slug, t.name AS tribe_name, c.name AS city_name,
              (SELECT COUNT(*) FROM bookings b
                WHERE b.session_id = s.id AND b.status IN ('confirmed','attended')) AS registrations_count
       FROM session_ambassadors sa
       JOIN sessions s ON s.id = sa.session_id
       LEFT JOIN tribes t ON t.id = s.tribe_id
       LEFT JOIN cities c ON c.id = s.city_id
       WHERE sa.ambassador_id = $1
         AND s.status = 'upcoming'
         -- listed until check-ins close (CHECKIN_CLOSE_HOURS after the end)
         AND COALESCE(s.ends_at, s.scheduled_at + (COALESCE(s.duration_mins, 60) || ' minutes')::interval) >= NOW() - INTERVAL '${CHECKIN_CLOSE_HOURS} hours'
       ORDER BY s.scheduled_at ASC
       LIMIT 20`,
      [req.member.id]
    );
    res.json({ sessions: rows });
  } catch (err) {
    // Table absent on a pre-migration DB → empty list, never a 500.
    if (err.code === '42P01' || err.code === '42703') return res.json({ sessions: [] });
    next(err);
  }
});

// ── GET /api/sessions/ambassador/checkin-history ────────────────
// Real check-in history for the web ambassador dashboard (founder
// 2026-09-07: it was hardcoded demo rows). Every booking THIS member
// scanned in, newest first.
router.get('/ambassador/checkin-history', authenticate, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT b.checked_in_at, s.name AS session_name,
              m.first_name, m.last_name
       FROM bookings b
       JOIN sessions s ON s.id = b.session_id
       JOIN members m ON m.id = b.member_id
       WHERE b.checked_in_by = $1 AND b.checked_in_at IS NOT NULL
       ORDER BY b.checked_in_at DESC
       LIMIT 25`,
      [req.member.id]
    );
    res.json({ history: rows });
  } catch (err) {
    if (err.code === '42703') return res.json({ history: [] });
    next(err);
  }
});

module.exports = router;
