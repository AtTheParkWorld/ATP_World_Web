/* ════════════════════════════════════════════════════════════════
 * ATP Admin — Session-cancel utility + showAdminSection hook (loads last)
 * Extracted from admin/main.js (Phase 3a module split).
 * Loaded as classic <script src> from admin.html in dependency order.
 * ════════════════════════════════════════════════════════════════ */

// ═══════════════════════════════════════════════════════════
// SESSION CANCEL
// ═══════════════════════════════════════════════════════════
async function cancelSession(sessionId, sessionName) {
  if (!confirm('Cancel "' + sessionName + '"? Members will be notified.')) return;
  var reason = prompt('Cancellation reason (optional):') || '';
  var token = getToken();
  try {
    var res = await fetch(ATP_API+'/sessions/'+sessionId+'/cancel', {
      method:'PATCH', headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
      body: JSON.stringify({reason})
    });
    var d = await res.json();
    if (d.session) { showToast('✅ Session cancelled'); loadSessionsList(); }
    else { showToast('❌ '+(d.error||'Failed'), true); }
  } catch(e) { showToast('❌ '+e.message, true); }
}

// ═══════════════════════════════════════════════════════════
// HOOK EVERYTHING INTO showAdminSection
// ═══════════════════════════════════════════════════════════
// Override showAdminSection to load data on tab switch
(function() {
  var _orig = window.showAdminSection;
  window.showAdminSection = function(name, btn) {
    if (_orig) _orig(name, btn);
    if (name === 'sessions')   { loadCities(); loadCoaches(); loadTribes(); loadActivitiesForSession(); loadAmbassadorsForSession(); if (typeof loadKnownLocations === 'function') loadKnownLocations(); if (typeof loadSessionTemplates === 'function') loadSessionTemplates(); setTimeout(loadSessionsList, 200); }
    if (name === 'challenges') { loadChallengesList(); populateChallengeCities(); regenerateBadge(); }
    if (name === 'coaches')    { loadCoachesSection(); }
    if (name === 'blog')       { loadBlogSection(); }
    if (name === 'analytics')  {
      loadAnalytics();
      // Theme 12 — set default range + load v2 metrics on open
      try { setAnalyticsRange('12m'); } catch(e) {}
    }
    if (name === 'members')    { loadMembersAPI(); }
    if (name === 'ambassadors'){ renderAmbassadors(); }
    if (name === 'settings')   { loadSettingsSection(); }
    if (name === 'operations') { loadFailedShopifyRedemptions(); loadNewsletterAdmin(); if (typeof loadEmailActivity === 'function') loadEmailActivity(); }
    if (name === 'wearables')  { if (typeof loadWearableConnections === 'function') loadWearableConnections(); }
    if (name === 'founder')    { if (typeof loadFounderDashboard === 'function') loadFounderDashboard(); }
    if (name === 'surveys')    { if (typeof loadSurveysSection === 'function') loadSurveysSection(); }
    if (name === 'appeals')    { if (typeof loadAppealsSection === 'function') loadAppealsSection(); }
    if (name === 'coachpayouts') { if (typeof loadCoachPayoutsSection === 'function') loadCoachPayoutsSection(); }
    if (name === 'refunds')    { if (typeof loadRefundsSection === 'function') loadRefundsSection(); }
    if (name === 'checkins')   { if (typeof loadCheckinApprovalsSection === 'function') loadCheckinApprovalsSection(); }
    if (name === 'reports')    { if (typeof loadReportsSection === 'function') loadReportsSection(); }
    if (name === 'hubchallenges') { if (typeof loadHubChallengesSection === 'function') loadHubChallengesSection(); }
    if (name === 'corporate')  { if (typeof loadCorporateSection === 'function') loadCorporateSection(); }
    if (name === 'partners')   { if (typeof initPromoBannerAdmin === 'function') initPromoBannerAdmin(); }
  };

  // Founder dashboard is the new default landing — auto-load it on admin
  // login so the founder sees real numbers the moment they sign in. Fires
  // after a tiny delay so getToken() has a chance to resolve from storage.
  setTimeout(function() {
    if (typeof loadFounderDashboard === 'function' && typeof getToken === 'function' && getToken()) {
      var section = document.getElementById('section-founder');
      if (section && section.style.display !== 'none') loadFounderDashboard();
    }
  }, 300);
})();

// ═══════════════════════════════════════════════════════════
// OPERATIONS PANELS (1.2.1)
// ═══════════════════════════════════════════════════════════
// Two thin viewers over backend admin endpoints that previously
// had no UI. Both gate on requireAdmin server-side; we still pass
// the bearer token so the request reaches the route.

function _atpEscapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// ── Failed Shopify redemptions ───────────────────────────────
async function loadFailedShopifyRedemptions() {
  var host = document.getElementById('failedShopifyList');
  if (!host) return;
  host.innerHTML = '<div style="padding:14px;color:#555;text-align:center">Loading…</div>';
  try {
    var res = await fetch(ATP_API + '/store/admin/points/failed', {
      headers: { 'Authorization': 'Bearer ' + getToken() },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var data = await res.json();
    var rows = (data && data.redemptions) || [];
    if (!rows.length) {
      host.innerHTML = '<div style="padding:18px;color:#888;text-align:center;background:#0d0d0d;border:1px solid #1a1a1a;border-radius:8px">✅ No failed redemptions — all points are syncing to Shopify cleanly.</div>';
      return;
    }
    var html = '<table class="admin-table" style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="text-align:left;color:#888;border-bottom:1px solid #1a1a1a">' +
      '<th style="padding:10px 12px">Member</th>' +
      '<th style="padding:10px 12px">Code</th>' +
      '<th style="padding:10px 12px">Points</th>' +
      '<th style="padding:10px 12px">AED</th>' +
      '<th style="padding:10px 12px">Error</th>' +
      '<th style="padding:10px 12px;text-align:right">Action</th>' +
      '</tr></thead><tbody>';
    rows.forEach(function(r){
      html += '<tr style="border-bottom:1px solid #111">' +
        '<td style="padding:10px 12px;color:#fff">' + _atpEscapeHtml((r.first_name||'') + ' ' + (r.last_name||'')) + '<br><span style="color:#666;font-size:11px">' + _atpEscapeHtml(r.email||'') + '</span></td>' +
        '<td style="padding:10px 12px;font-family:monospace;color:#A8FF00">' + _atpEscapeHtml(r.discount_code||'') + '</td>' +
        '<td style="padding:10px 12px;color:#fff">' + _atpEscapeHtml(r.points_spent) + '</td>' +
        '<td style="padding:10px 12px;color:#fff">' + _atpEscapeHtml(r.amount_value) + ' ' + _atpEscapeHtml(r.currency_code||'AED') + '</td>' +
        '<td style="padding:10px 12px;color:#f87171;font-size:11px;max-width:240px;word-wrap:break-word">' + _atpEscapeHtml(r.shopify_error||'(no error logged)') + '</td>' +
        '<td style="padding:10px 12px;text-align:right">' +
          '<button class="admin-btn admin-btn-primary" onclick="retryShopifyRedemption(\'' + _atpEscapeHtml(r.id) + '\')" style="font-size:11px;padding:5px 10px">Retry</button>' +
        '</td>' +
        '</tr>';
    });
    html += '</tbody></table>';
    host.innerHTML = html;
  } catch (e) {
    host.innerHTML = '<div style="padding:14px;color:#f87171">Failed to load: ' + _atpEscapeHtml(e.message) + '</div>';
  }
}

async function retryShopifyRedemption(id) {
  if (!confirm('Retry the Shopify discount-code create call for this redemption?')) return;
  try {
    var res = await fetch(ATP_API + '/store/admin/points/' + encodeURIComponent(id) + '/retry-shopify', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + getToken() },
    });
    var data = await res.json();
    if (!res.ok) {
      showToast('❌ Retry failed: ' + (data.error || res.status), true);
      return;
    }
    showToast('✅ Retry queued — code: ' + (data.discount_code || 'updated'));
    loadFailedShopifyRedemptions();
  } catch (e) {
    showToast('❌ ' + e.message, true);
  }
}

// ── Newsletter subscribers ───────────────────────────────────
async function loadNewsletterAdmin() {
  var statsHost = document.getElementById('newsletterStats');
  var listHost  = document.getElementById('newsletterList');
  if (!listHost) return;
  listHost.innerHTML = '<div style="padding:14px;color:#555;text-align:center">Loading…</div>';
  try {
    var res = await fetch(ATP_API + '/newsletter/admin', {
      headers: { 'Authorization': 'Bearer ' + getToken() },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var data = await res.json();
    var rows = (data && data.subscribers) || [];
    if (statsHost) {
      statsHost.textContent = rows.length + ' subscriber' + (rows.length === 1 ? '' : 's') + ' total. CSV export includes email + opt-in date.';
    }
    if (!rows.length) {
      listHost.innerHTML = '<div style="padding:18px;color:#888;text-align:center;background:#0d0d0d;border:1px solid #1a1a1a;border-radius:8px">No newsletter subscribers yet — the homepage signup form posts to <code style="color:#A8FF00">/api/newsletter/subscribe</code>.</div>';
      return;
    }
    var html = '<table class="admin-table" style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="text-align:left;color:#888;border-bottom:1px solid #1a1a1a">' +
      '<th style="padding:10px 12px">Email</th>' +
      '<th style="padding:10px 12px">Subscribed at</th>' +
      '<th style="padding:10px 12px">Source</th>' +
      '<th style="padding:10px 12px">Status</th>' +
      '</tr></thead><tbody>';
    rows.forEach(function(r){
      var when = r.subscribed_at ? new Date(r.subscribed_at).toLocaleString() : '';
      html += '<tr style="border-bottom:1px solid #111">' +
        '<td style="padding:10px 12px;color:#fff">' + _atpEscapeHtml(r.email||'') + '</td>' +
        '<td style="padding:10px 12px;color:#aaa">' + _atpEscapeHtml(when) + '</td>' +
        '<td style="padding:10px 12px;color:#aaa">' + _atpEscapeHtml(r.source||'web') + '</td>' +
        '<td style="padding:10px 12px;color:' + (r.unsubscribed_at ? '#f87171' : '#A8FF00') + '">' +
          (r.unsubscribed_at ? 'Unsubscribed' : 'Active') +
        '</td>' +
        '</tr>';
    });
    html += '</tbody></table>';
    listHost.innerHTML = html;
  } catch (e) {
    listHost.innerHTML = '<div style="padding:14px;color:#f87171">Failed to load: ' + _atpEscapeHtml(e.message) + '</div>';
  }
}

async function exportNewsletterCsv() {
  // window.open can't set Authorization headers, so fetch the CSV with
  // the bearer token, convert to a blob, and trigger a synthetic
  // download. Avoids loosening the auth middleware to accept ?token=.
  try {
    var res = await fetch(ATP_API + '/newsletter/admin/export?format=csv', {
      headers: { 'Authorization': 'Bearer ' + getToken() },
    });
    if (!res.ok) {
      showToast('❌ Export failed: HTTP ' + res.status, true);
      return;
    }
    var blob = await res.blob();
    var ts = new Date().toISOString().slice(0, 10);
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'atp-newsletter-' + ts + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function(){ URL.revokeObjectURL(url); }, 1000);
    showToast('✅ Export downloaded');
  } catch (e) {
    showToast('❌ ' + e.message, true);
  }
}

async function populateChallengeCities() {
  var el = document.getElementById('cCity');
  if (!el || ALL_CITIES.length) {
    if (el && ALL_CITIES.length) {
      el.innerHTML = '<option value="">All Cities (Global)</option>';
      ALL_CITIES.forEach(function(c){ el.innerHTML += '<option value="'+c.id+'">'+c.name+'</option>'; });
    }
    return;
  }
  await loadCities();
  el.innerHTML = '<option value="">All Cities (Global)</option>';
  ALL_CITIES.forEach(function(c){ el.innerHTML += '<option value="'+c.id+'">'+c.name+'</option>'; });
}

// Add Cancel button to sessions table rows
var _origLoadSessionsList = window.loadSessionsList;
window.loadSessionsList = async function() {
  await _origLoadSessionsList();
  // Add cancel buttons to each row
  var rows = document.querySelectorAll('#sessionsTbody tr');
  // The rows already get edit + registrations — we hook cancel via editSession context
};

// Run badge on load
document.addEventListener('DOMContentLoaded', regenerateBadge);
setTimeout(regenerateBadge, 500);

// ═══════════════════════════════════════════════════════════
// EMAIL DELIVERY DASHBOARD (2026-12-06)
// Hits /api/admin/email/* endpoints; renders inside #section-operations.
// ═══════════════════════════════════════════════════════════

function _fmtEmailTime(iso) {
  try {
    var d = new Date(iso);
    var now = Date.now();
    var mins = Math.round((now - d.getTime()) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    if (mins < 1440) return Math.round(mins / 60) + 'h ago';
    return d.toLocaleString(undefined, { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' });
  } catch(e) { return iso; }
}

function _emailTypeBadge(t) {
  var map = {
    delivered:   { bg:'rgba(74,222,128,.12)', fg:'#4ade80', label:'DELIVERED' },
    processed:   { bg:'rgba(96,165,250,.12)', fg:'#60a5fa', label:'PROCESSED' },
    open:        { bg:'rgba(168,255,0,.10)',  fg:'#A8FF00', label:'OPENED'    },
    click:       { bg:'rgba(168,255,0,.14)',  fg:'#A8FF00', label:'CLICKED'   },
    deferred:    { bg:'rgba(251,191,36,.12)', fg:'#fbbf24', label:'DEFERRED'  },
    bounce:      { bg:'rgba(239,68,68,.14)',  fg:'#f87171', label:'BOUNCE'    },
    dropped:     { bg:'rgba(239,68,68,.18)',  fg:'#fca5a5', label:'DROPPED'   },
    spam_report: { bg:'rgba(239,68,68,.20)',  fg:'#fca5a5', label:'SPAM'      },
    unsubscribe: { bg:'rgba(156,163,175,.14)',fg:'#9ca3af', label:'UNSUB'     },
  };
  var m = map[t] || { bg:'rgba(156,163,175,.14)', fg:'#9ca3af', label:(t||'?').toUpperCase() };
  return '<span style="display:inline-block;background:'+m.bg+';color:'+m.fg+';font-size:10px;font-weight:800;letter-spacing:.06em;padding:3px 8px;border-radius:999px">'+_atpEscapeHtml(m.label)+'</span>';
}

async function loadEmailActivity() {
  var listEl = document.getElementById('emailActivityList');
  var statsEl = document.getElementById('emailStats');
  if (!listEl) return;
  listEl.innerHTML = '<div style="padding:14px;color:#555;text-align:center">Loading…</div>';
  if (statsEl) statsEl.innerHTML = '';
  var token = getToken();
  if (!token) return;
  var emailFilter = (document.getElementById('emailActivityEmail') || {}).value || '';
  var typeFilter  = (document.getElementById('emailActivityType')  || {}).value || '';
  var qs = [];
  if (emailFilter.trim()) qs.push('email=' + encodeURIComponent(emailFilter.trim().toLowerCase()));
  if (typeFilter.trim())  qs.push('type='  + encodeURIComponent(typeFilter.trim()));
  qs.push('limit=100');

  try {
    var [actRes, statsRes] = await Promise.all([
      fetch(ATP_API + '/admin/email/activity?' + qs.join('&'),
            { headers: { Authorization: 'Bearer ' + token }}),
      fetch(ATP_API + '/admin/email/stats',
            { headers: { Authorization: 'Bearer ' + token }}),
    ]);
    var actBody   = await actRes.json();
    var statsBody = await statsRes.json();

    if (actRes.status === 503) {
      listEl.innerHTML = '<div style="padding:14px;color:#fbbf24;background:rgba(251,191,36,.08);border:1px solid rgba(251,191,36,.3);border-radius:8px">' + _atpEscapeHtml(actBody.error) + '</div>';
      return;
    }
    if (!actRes.ok) {
      listEl.innerHTML = '<div style="padding:14px;color:#f87171">Failed to load: ' + _atpEscapeHtml(actBody.error || actRes.status) + '</div>';
      return;
    }

    // Stats row — last-7d counts per type
    if (statsBody && statsBody.stats) {
      var pills = statsBody.stats.map(function(s){
        return '<div style="background:#0d0d0d;border:1px solid #2a2a2a;border-radius:8px;padding:10px 14px;min-width:120px">' +
          '<div style="font-size:10px;color:#666;text-transform:uppercase;letter-spacing:.08em;margin-bottom:4px">' + _atpEscapeHtml(s.event_type) + '</div>' +
          '<div style="font-size:18px;font-weight:800;color:#fff">' + Number(s.last_7d).toLocaleString() + '</div>' +
          '<div style="font-size:10px;color:#666;margin-top:2px">last 7 days</div>' +
          '</div>';
      }).join('');
      if (statsEl) statsEl.innerHTML = pills || '<div style="font-size:12px;color:#555">No events yet — set up the SendGrid Event Webhook to start collecting.</div>';
    }

    var events = actBody.events || [];
    if (!events.length) {
      listEl.innerHTML = '<div style="padding:24px;color:#666;text-align:center">No events match this filter.</div>';
      return;
    }
    var rows = events.map(function(e){
      var who = e.first_name
        ? _atpEscapeHtml(e.first_name) + ' ' + _atpEscapeHtml(e.last_name || '')
        : '<span style="color:#555">non-member</span>';
      var detail = '';
      if (e.reason) detail += _atpEscapeHtml(e.reason);
      if (e.status) detail += (detail ? ' · ' : '') + _atpEscapeHtml(e.status);
      if (e.response) detail += (detail ? ' · ' : '') + _atpEscapeHtml(e.response.slice(0, 120));
      return '<tr style="border-bottom:1px solid #1a1a1a">' +
        '<td style="padding:10px 12px;font-size:11px;color:#666;white-space:nowrap">' + _fmtEmailTime(e.timestamp) + '</td>' +
        '<td style="padding:10px 12px">' + _emailTypeBadge(e.event_type) + '</td>' +
        '<td style="padding:10px 12px;font-size:12px;color:#ddd">' + _atpEscapeHtml(e.email) + '</td>' +
        '<td style="padding:10px 12px;font-size:12px;color:#aaa">' + who + '</td>' +
        '<td style="padding:10px 12px;font-size:11px;color:#777">' + (detail || '—') + '</td>' +
      '</tr>';
    }).join('');
    listEl.innerHTML =
      '<div style="overflow-x:auto;border:1px solid #1a1a1a;border-radius:8px">' +
        '<table style="width:100%;border-collapse:collapse;font-family:inherit">' +
          '<thead style="background:#0d0d0d">' +
            '<tr>' +
              '<th style="padding:10px 12px;text-align:left;font-size:10px;color:#666;text-transform:uppercase;letter-spacing:.08em;font-weight:700">When</th>' +
              '<th style="padding:10px 12px;text-align:left;font-size:10px;color:#666;text-transform:uppercase;letter-spacing:.08em;font-weight:700">Event</th>' +
              '<th style="padding:10px 12px;text-align:left;font-size:10px;color:#666;text-transform:uppercase;letter-spacing:.08em;font-weight:700">Email</th>' +
              '<th style="padding:10px 12px;text-align:left;font-size:10px;color:#666;text-transform:uppercase;letter-spacing:.08em;font-weight:700">Member</th>' +
              '<th style="padding:10px 12px;text-align:left;font-size:10px;color:#666;text-transform:uppercase;letter-spacing:.08em;font-weight:700">Reason / status</th>' +
            '</tr>' +
          '</thead>' +
          '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>';
  } catch(err) {
    listEl.innerHTML = '<div style="padding:14px;color:#f87171">' + _atpEscapeHtml(err.message) + '</div>';
  }
}

async function resendMagicLink() {
  var input = document.getElementById('emailResendInput');
  var out   = document.getElementById('emailResendResult');
  var email = ((input && input.value) || '').trim().toLowerCase();
  if (!email) { out.innerHTML = '<span style="color:#f87171">Enter an email first.</span>'; return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { out.innerHTML = '<span style="color:#f87171">Invalid email format.</span>'; return; }
  var token = getToken();
  out.innerHTML = '<span style="color:#888">Sending…</span>';
  try {
    var res = await fetch(ATP_API + '/admin/email/resend-magic-link', {
      method: 'POST',
      headers: { 'Content-Type':'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ email: email, send: true }),
    });
    var body = await res.json();
    if (!res.ok) {
      out.innerHTML = '<span style="color:#f87171">' + _atpEscapeHtml(body.error || res.status) + '</span>';
      return;
    }
    var deliveryLine = '';
    if (body.delivery) {
      deliveryLine = body.delivery.ok
        ? '<div style="color:#4ade80;margin-top:6px">✓ SendGrid accepted the send.</div>'
        : '<div style="color:#fbbf24;margin-top:6px">⚠ SendGrid refused: ' + _atpEscapeHtml(body.delivery.reason || body.delivery.code) + '</div>';
    }
    out.innerHTML =
      '<div style="background:#0d0d0d;border:1px solid #2a2a2a;border-radius:8px;padding:12px 14px">' +
        '<div style="color:#A8FF00;font-size:12px;font-weight:700;margin-bottom:6px">Magic link for ' + _atpEscapeHtml(body.member.email) + '</div>' +
        '<div style="font-family:monospace;font-size:11px;color:#ddd;word-break:break-all;background:#000;padding:8px;border-radius:4px;border:1px solid #1a1a1a">' + _atpEscapeHtml(body.magic_url) + '</div>' +
        '<div style="margin-top:8px"><button class="admin-btn" onclick="navigator.clipboard.writeText(\'' + body.magic_url.replace(/'/g, "\\'") + '\').then(function(){var b=event.target;b.textContent=\'Copied ✓\';setTimeout(function(){b.textContent=\'📋 Copy link\'},1500)})" style="font-size:11px;padding:6px 12px">📋 Copy link</button></div>' +
        deliveryLine +
      '</div>';
  } catch(err) {
    out.innerHTML = '<span style="color:#f87171">' + _atpEscapeHtml(err.message) + '</span>';
  }
}

async function checkSuppressions() {
  var input = document.getElementById('emailResendInput');
  var out   = document.getElementById('emailResendResult');
  var email = ((input && input.value) || '').trim().toLowerCase();
  if (!email) { out.innerHTML = '<span style="color:#f87171">Enter an email first.</span>'; return; }
  var token = getToken();
  out.innerHTML = '<span style="color:#888">Checking all suppression lists…</span>';
  var lists = ['bounces','blocks','spam_reports','invalid_emails'];
  var hits = [];
  try {
    for (var i = 0; i < lists.length; i++) {
      var list = lists[i];
      var res = await fetch(ATP_API + '/admin/email/suppressions/' + list + '?limit=500',
        { headers: { Authorization: 'Bearer ' + token }});
      if (!res.ok) continue;
      var body = await res.json();
      var entries = Array.isArray(body.entries) ? body.entries : [];
      var match = entries.find(function(e){ return (e.email || '').toLowerCase() === email; });
      if (match) hits.push({ list: list, entry: match });
    }
    if (!hits.length) {
      out.innerHTML = '<span style="color:#4ade80">✓ ' + _atpEscapeHtml(email) + ' is NOT on any suppression list. The issue is elsewhere — check SendGrid Activity feed or ask member to check spam.</span>';
      return;
    }
    out.innerHTML = '<div style="color:#fbbf24;margin-bottom:10px">⚠ Found ' + hits.length + ' suppression entr' + (hits.length===1?'y':'ies') + ' for ' + _atpEscapeHtml(email) + ':</div>' +
      hits.map(function(h){
        return '<div style="background:#0d0d0d;border:1px solid #2a2a2a;border-radius:6px;padding:10px 12px;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:10px">' +
          '<div><strong style="color:#f87171">' + h.list + '</strong>' + (h.entry.reason ? ' — <span style="color:#aaa;font-size:12px">' + _atpEscapeHtml(h.entry.reason) + '</span>' : '') + '</div>' +
          '<button class="admin-btn admin-btn-primary" onclick="removeSuppression(\'' + h.list + '\',\'' + email.replace(/'/g, "\\'") + '\')" style="font-size:11px;padding:6px 12px">Remove</button>' +
        '</div>';
      }).join('');
  } catch(err) {
    out.innerHTML = '<span style="color:#f87171">' + _atpEscapeHtml(err.message) + '</span>';
  }
}

async function removeSuppression(list, email) {
  if (!confirm('Remove ' + email + ' from SendGrid "' + list + '" list? Next send will be attempted normally.')) return;
  var token = getToken();
  try {
    var res = await fetch(ATP_API + '/admin/email/suppressions/' + list + '/' + encodeURIComponent(email),
      { method:'DELETE', headers:{ Authorization: 'Bearer ' + token }});
    var body = await res.json().catch(function(){ return {}; });
    if (!res.ok) {
      showToast('❌ ' + (body.error || res.status), true);
      return;
    }
    showToast('✅ Removed from ' + list);
    checkSuppressions();
  } catch(err) {
    showToast('❌ ' + err.message, true);
  }
}

// Expose for data-atp-call dispatcher
window.loadEmailActivity = loadEmailActivity;
window.resendMagicLink   = resendMagicLink;
window.checkSuppressions = checkSuppressions;
window.removeSuppression = removeSuppression;


