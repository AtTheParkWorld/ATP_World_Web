// ── /api/prs — Personal Records ──────────────────────────────
// Founder 2026-12-07. Members log PRs per activity (Half Marathon,
// Marathon, 5 Km, burpees, Hyrox, Triathlon, Ironman) with a dated
// entry so their progression is visible on their profile. All PRs
// are visible to any signed-in member (same bar as the public
// profile endpoint). Mutations are restricted to the member's own
// records.
const router = require('express').Router();
const { query } = require('../db');
const { authenticate } = require('../middleware/auth');

// Catalogue of activities. Order is the display order on the card.
// `unit` decides which input field the UI shows and which numeric
// column stores the value. Slugs are stable and used as the primary
// key in member_prs.pr_type — never rename.
const PR_TYPES = [
  { slug: 'half_marathon',      name: 'Half Marathon',       distance: '21 km',  unit: 'time', icon: '🏃' },
  { slug: 'marathon',           name: 'Marathon',            distance: '42 km',  unit: 'time', icon: '🏃' },
  { slug: 'run_5k',             name: '5 Km Run',            distance: '5 km',   unit: 'time', icon: '🏃' },
  { slug: 'burpees_1min',       name: '1 min Burpees',       distance: null,     unit: 'reps', icon: '🔥' },
  { slug: 'burpees_7min',       name: '7 min Burpees',       distance: null,     unit: 'reps', icon: '🔥' },
  { slug: 'hyrox',              name: 'Hyrox',               distance: null,     unit: 'time', icon: '💪' },
  { slug: 'triathlon_sprint',   name: 'Triathlon · Sprint',  distance: null,     unit: 'time', icon: '🏊' },
  { slug: 'triathlon_full',     name: 'Triathlon · Full',    distance: null,     unit: 'time', icon: '🏊' },
  { slug: 'ironman',            name: 'Ironman',             distance: null,     unit: 'time', icon: '🏆' },
];
const VALID_SLUGS = new Set(PR_TYPES.map(t => t.slug));
const UNIT_BY_SLUG = Object.fromEntries(PR_TYPES.map(t => [t.slug, t.unit]));

// ── GET /api/prs/types ───────────────────────────────────────
// Public dropdown metadata so the frontend doesn't hard-code the
// activity list.
router.get('/types', (req, res) => {
  res.json({ types: PR_TYPES });
});

// ── GET /api/prs/members/:id ─────────────────────────────────
// Every PR entry the member has logged, newest first. Response
// also includes a `best` map keyed by pr_type so the UI can show
// the current PR card without extra math (time: min; reps: max).
router.get('/members/:id', authenticate, async (req, res, next) => {
  try {
    const memberId = req.params.id;
    // 42P01 (table missing) means migrate-prs hasn't run yet; treat
    // as empty so a visitor doesn't see a 500.
    const { rows } = await query(
      `SELECT id, pr_type, value_seconds, value_reps,
              source, notes, recorded_at, created_at
         FROM member_prs
        WHERE member_id = $1
        ORDER BY recorded_at DESC, created_at DESC`,
      [memberId]
    ).catch((e) => { if (e.code === '42P01') return { rows: [] }; throw e; });

    const best = {};
    for (const r of rows) {
      const unit = UNIT_BY_SLUG[r.pr_type];
      const cur = best[r.pr_type];
      if (unit === 'time') {
        if (r.value_seconds != null && (!cur || r.value_seconds < cur.value_seconds)) best[r.pr_type] = r;
      } else if (unit === 'reps') {
        if (r.value_reps != null && (!cur || r.value_reps > cur.value_reps)) best[r.pr_type] = r;
      }
    }
    res.json({ entries: rows, best, types: PR_TYPES });
  } catch (err) { next(err); }
});

// ── POST /api/prs/me ─────────────────────────────────────────
// Log a new PR entry on the signed-in member's own profile. The
// client sends either `value_seconds` (time activities) or
// `value_reps` (rep activities); we validate against the type's
// unit so a bad payload can't corrupt the leaderboard.
router.post('/me', authenticate, async (req, res, next) => {
  try {
    const { pr_type, value_seconds, value_reps, recorded_at, notes } = req.body || {};
    if (!pr_type || !VALID_SLUGS.has(pr_type)) {
      return res.status(400).json({ error: 'Invalid pr_type' });
    }
    const unit = UNIT_BY_SLUG[pr_type];
    let secs = null, reps = null;
    if (unit === 'time') {
      secs = Number(value_seconds);
      if (!Number.isFinite(secs) || secs <= 0 || secs > 24 * 3600) {
        return res.status(400).json({ error: 'value_seconds must be between 1 and 86400' });
      }
      secs = Math.round(secs);
    } else {
      reps = Number(value_reps);
      if (!Number.isInteger(reps) || reps <= 0 || reps > 100000) {
        return res.status(400).json({ error: 'value_reps must be a positive integer up to 100000' });
      }
    }

    // recorded_at: optional, defaults to now; reject future dates
    // (members can't post-date a PR they haven't achieved yet).
    let recorded = new Date();
    if (recorded_at) {
      const d = new Date(recorded_at);
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid recorded_at' });
      if (d.getTime() > Date.now() + 60 * 1000) return res.status(400).json({ error: 'recorded_at cannot be in the future' });
      recorded = d;
    }

    const trimmedNotes = typeof notes === 'string' ? notes.trim().slice(0, 500) : null;

    const { rows } = await query(
      `INSERT INTO member_prs
         (member_id, pr_type, value_seconds, value_reps, source, notes, recorded_at)
       VALUES ($1, $2, $3, $4, 'manual', $5, $6)
       RETURNING id, pr_type, value_seconds, value_reps, source, notes, recorded_at, created_at`,
      [req.member.id, pr_type, secs, reps, trimmedNotes, recorded]
    );
    res.json({ entry: rows[0] });
  } catch (err) { next(err); }
});

// ── DELETE /api/prs/me/:id ───────────────────────────────────
// Members can remove their own entries (mis-typed time, retired
// activity). We scope the DELETE by member_id so no one can wipe
// someone else's history even with a leaked UUID.
router.delete('/me/:id', authenticate, async (req, res, next) => {
  try {
    const { rowCount } = await query(
      `DELETE FROM member_prs WHERE id = $1 AND member_id = $2`,
      [req.params.id, req.member.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Entry not found' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

module.exports = router;
module.exports.PR_TYPES = PR_TYPES;
