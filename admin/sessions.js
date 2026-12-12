/* ════════════════════════════════════════════════════════════════
 * ATP Admin — Sessions: list, create, edit, cancel, registrations
 * Extracted from admin/main.js (Phase 3a module split).
 * Loaded as classic <script src> from admin.html in dependency order.
 * ════════════════════════════════════════════════════════════════ */

// ── SESSIONS ──────────────────────────────────────────────────
async function loadCities() {
  // Fetch cities from DB via members endpoint (cities are embedded in sessions)
  // Use a hardcoded list + dynamically add from DB
  var sel = document.getElementById('sCity');
  if (!sel) return;
  sel.innerHTML = '<option value="">Select city...</option>';

  // Try to get from API
  try {
    var token = getToken();
    var data = await fetch('/api/sessions?limit=1', {
      headers: {'Authorization':'Bearer '+token}
    }).then(function(r){return r.json();});

    // Use known cities + any from sessions
    var cities = ['Dubai', 'Al Ain', 'Muscat'];
    cities.forEach(function(c) {
      var o = document.createElement('option');
      o.value = c;
      o.textContent = c;
      sel.appendChild(o);
    });
  } catch(e) {
    ['Dubai','Al Ain','Muscat'].forEach(function(c) {
      var o = document.createElement('option');
      o.value = c; o.textContent = c;
      sel.appendChild(o);
    });
  }

  // Set default date to tomorrow at 7pm
  var dt = document.getElementById('sDate');
  if (dt) {
    var d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(19, 0, 0, 0);
    var pad = function(n){ return n < 10 ? '0'+n : n; };
    dt.value = d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes());
  }
}

// The "Enable Livestream for this session" toggle this drove was REMOVED
// (2026-10-03). It wrote sessions.is_live_enabled, a column nothing in the
// backend, website or app ever reads — while the control that actually
// enables streaming is "Allow this session to be streamed live" in the 🎥
// box (sIsStreamable, which gates /streams/eligible-sessions). Two
// controls, both reading as "livestream", only one of them real: the
// founder could not tell which one to use. Kept as a no-op because the
// data-atp-call dispatcher resolves handlers by name.
function toggleLive() { /* removed — see sIsStreamable */ }

// ═══════════════════════════════════════════════════════════
// SESSIONS MODULE
// ═══════════════════════════════════════════════════════════

var ALL_CITIES = [];
var SESSIONS_CACHE = {};
var SESSION_EDIT_ID = null;

var SPORT_LEVELS = {
  padel:      ['Beginner','Level D+','Level C-','Level C+','Level B'],
  football:   ['Beginner','Intermediate','Advanced'],
  volleyball: ['Beginner','Intermediate','Advanced'],
  badminton:  ['Beginner','Intermediate','Advanced'],
  basketball: ['Beginner','Intermediate','Advanced'],
};

function selectCategory(cat) {
  document.querySelectorAll('.session-cat-btn').forEach(function(b){ b.classList.remove('active'); });
  document.querySelector('[data-cat="'+cat+'"]').classList.add('active');
  document.getElementById('teamSportsSection').style.display = cat === 'team_sports' ? 'block' : 'none';
  if (cat === 'team_sports') buildCourtsUI();
  var hint = document.getElementById('hub30Hint');
  if (hint) hint.style.display = cat === '30x30_hub' ? 'block' : 'none';
  var chb = document.getElementById('hubChBlock');
  if (chb) chb.style.display = cat === '30x30_challenge' ? 'block' : 'none';
  if (cat === '30x30_challenge') loadHubChallengeOptions();
}

// 30x30 Challenges (founder 2026-10-19): a challenge slot names its
// challenge + stage. Options come from the 30x30 Challenges section.
var HUB_CH_OPTIONS = null;
function loadHubChallengeOptions(selectId) {
  var sel = document.getElementById('sHubChallenge');
  if (!sel) return Promise.resolve();
  var paint = function () {
    var keep = selectId || sel.value;
    sel.innerHTML = '<option value="">— Pick the challenge —</option>' + (HUB_CH_OPTIONS || []).map(function (c) {
      return '<option value="' + c.id + '">' + String(c.name).replace(/</g, '&lt;') + (c.kind === 'team' ? ' (team)' : '') + (c.is_published ? '' : ' · unpublished') + '</option>';
    }).join('');
    if (keep) sel.value = keep;
  };
  if (HUB_CH_OPTIONS) { paint(); return Promise.resolve(); }
  return apiGet('/hub-challenges/admin').then(function (d) { HUB_CH_OPTIONS = (d && d.challenges) || []; paint(); })
    .catch(function () { sel.innerHTML = '<option value="">Couldn’t load challenges</option>'; });
}

// Renders one start/end time row per checked day, plus a "Same time
// for all days" toggle at the top. When the toggle is on, the per-day
// rows collapse into a single bulk row whose values are copied onto
// every selected day before save (so the server gets explicit per-day
// times either way — admin just doesn't have to re-type them).
function updateDayTimes() {
  var container = document.getElementById('dayTimesContainer');
  var checked = Array.from(document.querySelectorAll('.day-check-btn input:checked')).map(function(i){ return i.value; });
  if (!checked.length) { container.innerHTML = ''; return; }

  // Preserve the toggle + values across re-renders so admin doesn't
  // lose their typed times when they tick / untick another day.
  var sameOn   = (document.getElementById('sameTimeAll') || {}).checked;
  var bulkS    = (document.getElementById('time-ALL')   || {}).value || '06:30';
  var bulkE    = (document.getElementById('endtime-ALL')|| {}).value || '07:30';

  var toggleRow =
    '<label style="display:flex;align-items:center;gap:8px;padding:6px 4px;font-size:12px;color:#aaa;cursor:pointer;margin-bottom:6px">' +
      '<input type="checkbox" id="sameTimeAll" ' + (sameOn ? 'checked' : '') + ' onchange="updateDayTimes()" style="accent-color:#A8FF00">' +
      'Same time for all days' +
    '</label>';

  var perDay;
  if (sameOn) {
    perDay = '<div style="display:flex;align-items:center;gap:8px;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:8px;padding:8px 12px">' +
        '<span style="font-size:12px;font-weight:700;color:#A8FF00;min-width:60px">All days</span>' +
        '<input class="admin-form-input" type="time" id="time-ALL"    value="' + bulkS + '" style="width:90px;padding:4px 8px" title="Start time">' +
        '<span style="font-size:11px;color:#666">to</span>' +
        '<input class="admin-form-input" type="time" id="endtime-ALL" value="' + bulkE + '" style="width:90px;padding:4px 8px" title="End time">' +
        '<span style="font-size:11px;color:#666;margin-left:6px">applies to ' + checked.length + ' day' + (checked.length === 1 ? '' : 's') + '</span>' +
      '</div>';
  } else {
    perDay = checked.map(function(day) {
      return '<div style="display:flex;align-items:center;gap:8px;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:8px;padding:8px 12px">' +
        '<span style="font-size:12px;font-weight:700;color:#A8FF00;min-width:32px">'+day+'</span>' +
        '<input class="admin-form-input" type="time" id="time-'+day+'" value="06:30" style="width:90px;padding:4px 8px" title="Start time">' +
        '<span style="font-size:11px;color:#666">to</span>' +
        '<input class="admin-form-input" type="time" id="endtime-'+day+'" value="07:30" style="width:90px;padding:4px 8px" title="End time">' +
        '</div>';
    }).join('');
  }
  container.innerHTML = toggleRow + perDay;
}

// On save, if the "Same time for all days" toggle is on, expand the
// bulk values to the per-day inputs the save code already reads from.
// Safe no-op when the toggle is off.
function _expandSameTimeBulk() {
  var sameOn = (document.getElementById('sameTimeAll') || {}).checked;
  if (!sameOn) return;
  var bulkS = (document.getElementById('time-ALL')    || {}).value;
  var bulkE = (document.getElementById('endtime-ALL') || {}).value;
  if (!bulkS || !bulkE) return;
  Array.from(document.querySelectorAll('.day-check-btn input:checked')).forEach(function(input) {
    var day = input.value;
    // Synthesize hidden inputs the save reader expects, so we don't
    // have to refactor the existing per-day reader.
    function _ensure(id, val) {
      var el = document.getElementById(id);
      if (!el) {
        el = document.createElement('input');
        el.type = 'hidden';
        el.id   = id;
        document.body.appendChild(el);
      }
      el.value = val;
    }
    _ensure('time-' + day,    bulkS);
    _ensure('endtime-' + day, bulkE);
  });
}

// ── Session intro-video upload (hover preview on /sessions cards) ──
// Reuses /api/cms/upload (already returns short /api/cms/media/<id> refs
// and stores the binary so it survives a refresh). Just drops the
// returned URL into the form field — saving the session persists it.
function pickSessionIntroVideo() {
  var input = document.getElementById('sIntroVideoFile');
  if (input) { input.value = ''; input.click(); }
}
function handleSessionIntroUpload(input) {
  var f = input && input.files && input.files[0];
  if (!f) return;
  if (f.size > 10 * 1024 * 1024) {
    if (typeof showToast === 'function') showToast('❌ Video too large (max 10MB).', true);
    return;
  }
  var token = (typeof getToken === 'function') ? getToken() : (localStorage.getItem('atp_token') || '');
  var urlField = document.getElementById('sIntroVideo');
  if (urlField) urlField.value = 'Uploading…';
  var reader = new FileReader();
  reader.onload = function() {
    fetch(ATP_API + '/cms/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body: JSON.stringify({
        data_url: reader.result,
        filename: f.name,
        kind: 'video',
      }),
    }).then(function(r){ return r.json().then(function(b){ return { ok: r.ok, body: b }; }); })
      .then(function(res){
        if (!res.ok || !res.body || !res.body.success) {
          if (urlField) urlField.value = '';
          if (typeof showToast === 'function') showToast('❌ ' + ((res.body && res.body.error) || 'Upload failed'), true);
          return;
        }
        if (urlField) urlField.value = res.body.url; // /api/cms/media/<id>
        if (typeof showToast === 'function') showToast('✅ Preview video uploaded — Save Session to apply');
      })
      .catch(function(e){
        if (urlField) urlField.value = '';
        if (typeof showToast === 'function') showToast('❌ ' + e.message, true);
      });
  };
  reader.readAsDataURL(f);
}

// Convert "HH:MM" pair to a positive minute delta. Crosses midnight if end < start.
// ── Edit-mode date/time (founder 2026-10-08) ─────────────────────
// Edit used to have no date/time fields at all, so times never showed
// and a changed time was never sent. Sessions run on Dubai time.
function _dubaiParts(when) {
  if (!when) return { date: '', time: '' };
  var d = new Date(when);
  if (isNaN(d.getTime())) return { date: '', time: '' };
  var parts = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d).forEach(function(p){ parts[p.type] = p.value; });
  var hh = parts.hour === '24' ? '00' : parts.hour;
  return { date: parts.year + '-' + parts.month + '-' + parts.day, time: hh + ':' + parts.minute };
}

// Edit shows one occurrence's date + start/end; create shows the day picker.
function _setSessionEditMode(on) {
  var edit = document.getElementById('editWhenBlock');
  var create = document.getElementById('createScheduleBlock');
  if (edit) edit.style.display = on ? '' : 'none';
  if (create) create.style.display = on ? 'none' : '';
}

function _minutesBetween(start, end) {
  if (!start || !end) return 0;
  var s = start.split(':'); var e = end.split(':');
  var mins = (parseInt(e[0],10)*60 + parseInt(e[1],10)) - (parseInt(s[0],10)*60 + parseInt(s[1],10));
  if (mins < 0) mins += 24 * 60;
  return mins;
}

// Cities keep the country exactly as typed in Settings → Cities ("SA",
// "KSA", "Saudi Arabia", "UK"…), while this form's Country list uses fixed
// keys. Compare on one canonical key so every city shows up under its
// country (founder 2026-10-18: Riyadh saved as "SA" never appeared under
// Saudi Arabia).
var COUNTRY_ALIASES = {
  UAE:     ['uae', 'ae', 'united arab emirates', 'emirates'],
  Oman:    ['oman', 'om'],
  KSA:     ['ksa', 'sa', 'saudi', 'saudi arabia', 'kingdom of saudi arabia'],
  Bahrain: ['bahrain', 'bh'],
  Qatar:   ['qatar', 'qa'],
  Kuwait:  ['kuwait', 'kw'],
  UK:      ['uk', 'gb', 'united kingdom', 'great britain', 'england']
};
var COUNTRY_LABELS = { UK: '🇬🇧 United Kingdom' };
function canonCountry(v) {
  var t = String(v || '').trim().toLowerCase().replace(/\./g, '');
  if (!t) return '';
  for (var k in COUNTRY_ALIASES) if (COUNTRY_ALIASES[k].indexOf(t) !== -1) return k;
  return String(v).trim();
}
// A city in a country the list doesn't have yet (e.g. London / UK) gets
// that country added, so it can still be picked.
function _ensureCountryOptions() {
  var sel = document.getElementById('sCountry');
  if (!sel) return;
  var have = {};
  Array.from(sel.options).forEach(function(o){ if (o.value) have[canonCountry(o.value)] = 1; });
  ALL_CITIES.forEach(function(c){
    var k = canonCountry(c.country || 'UAE');
    if (k && !have[k]) { have[k] = 1; sel.add(new Option(COUNTRY_LABELS[k] || k, k)); }
  });
}

function filterCitiesByCountry() {
  var country = canonCountry(document.getElementById('sCountry').value);
  var cityEl = document.getElementById('sCity');
  cityEl.innerHTML = '<option value="">Select City</option>';
  var filtered = ALL_CITIES.filter(function(c){ return !country || canonCountry(c.country || 'UAE') === country; });
  // Deduplicate by name - keep first occurrence
  var seen = {};
  filtered = filtered.filter(function(c){ if(seen[c.name]) return false; seen[c.name]=true; return true; });
  filtered.forEach(function(c){
    cityEl.innerHTML += '<option value="'+c.id+'">'+c.name+'</option>';
  });
  // Also update filter dropdown
  var filterEl = document.getElementById('filterCity');
  if (filterEl) {
    filterEl.innerHTML = '<option value="">All Cities</option>';
    ALL_CITIES.forEach(function(c){
      filterEl.innerHTML += '<option value="'+c.id+'">'+c.name+'</option>';
    });
  }
}

async function loadCities() {
  try {
    var data = await apiGet('/cities');
    ALL_CITIES = data.cities || [];
    _ensureCountryOptions();
    filterCitiesByCountry();
  } catch(e) { console.warn('Cities load error:', e.message); }
}

// Auto-suggest is_streamable=true when admin assigns a coach. Most
// coach-led sessions end up streamable anyway, so default the toggle
// on whenever a coach is picked — admin can still untick it. Doesn't
// fire if the toggle was already manually changed.
function autoSuggestStreamable() {
  var coach = document.getElementById('sCoach');
  var st    = document.getElementById('sIsStreamable');
  var det   = document.getElementById('sStreamingDetails');
  if (!coach || !st) return;
  // Skip if admin has explicitly touched the streamable toggle for this
  // session (the dataset flag is set by the change listener below).
  if (st.dataset.userTouched === '1') return;
  if (coach.value) {
    st.checked = true;
    if (det) det.style.display = '';
  }
}
// Remember when admin manually clicks the toggle so auto-suggest stops
// overriding their explicit choice.
document.addEventListener('change', function(ev) {
  if (ev.target && ev.target.id === 'sIsStreamable') {
    ev.target.dataset.userTouched = '1';
  }
});

async function loadCoaches() {
  try {
    // Only members explicitly flagged as coaches populate the session coach dropdown
    var data = await apiGet('/admin/members?is_coach=true&limit=200');
    var coachEl = document.getElementById('sCoach');
    if (!coachEl) return;
    coachEl.innerHTML = '<option value="">No coach assigned</option>';
    (data.members || []).forEach(function(m){
      coachEl.innerHTML += '<option value="'+m.id+'">'+m.first_name+' '+m.last_name+'</option>';
    });
  } catch(e) { console.warn('Coaches load error:', e.message); }
}

// Ambassadors picker for the session form. Loaded once per page session
// since the roster changes rarely. Always visible — admins assign
// ambassadors to ANY session (streamed or not) so they can scan members
// in at check-in. Streaming, when enabled, uses the same assigned set.
var ALL_AMBASSADORS = [];
var SESSION_AMBS_PICK = []; // mirror of currently picked ambassador ids
async function loadAmbassadorsForSession() {
  try {
    var data = await apiGet('/admin/members?is_ambassador=true&limit=500');
    ALL_AMBASSADORS = (data.members || []).slice();
    renderAmbassadorPicker();
  } catch(e) { console.warn('Ambassadors load error:', e.message); }
}
function renderAmbassadorPicker() {
  var sel = document.getElementById('sAmbassadorPicker');
  if (!sel) return;
  var pickedSet = new Set(SESSION_AMBS_PICK);
  sel.innerHTML = '<option value="">— Add ambassador —</option>' +
    ALL_AMBASSADORS
      .filter(function(m){ return !pickedSet.has(m.id); })
      .map(function(m){
        return '<option value="' + m.id + '">' + (m.first_name||'') + ' ' + (m.last_name||'') + (m.email ? ' · ' + m.email : '') + '</option>';
      }).join('');
  renderAmbassadorChips();
}
function renderAmbassadorChips() {
  var wrap = document.getElementById('sAmbassadorChips');
  if (!wrap) return;
  if (!SESSION_AMBS_PICK.length) {
    wrap.innerHTML = '<div style="font-size:11px;color:#666;padding:4px 0">No ambassadors nominated yet — the coach can still go live.</div>';
    return;
  }
  wrap.innerHTML = SESSION_AMBS_PICK.map(function(id){
    var m = ALL_AMBASSADORS.find(function(x){ return x.id === id; }) || { first_name:'Ambassador', last_name:'' };
    var name = ((m.first_name||'') + ' ' + (m.last_name||'')).trim() || 'Ambassador';
    return '<span style="display:inline-flex;align-items:center;gap:6px;padding:4px 10px;font-size:12px;background:rgba(168,255,0,.12);color:#A8FF00;border:1px solid rgba(168,255,0,.3);border-radius:20px">' +
      name.replace(/</g,'&lt;') +
      '<button type="button" onclick="removeSessionAmbassador(\'' + id + '\')" style="background:none;border:none;color:#A8FF00;cursor:pointer;font-size:14px;line-height:1;padding:0">×</button>' +
    '</span>';
  }).join('');
}
function addSessionAmbassador(id) {
  if (!id) return;
  if (SESSION_AMBS_PICK.indexOf(id) >= 0) return;
  SESSION_AMBS_PICK.push(id);
  renderAmbassadorPicker();
}
function removeSessionAmbassador(id) {
  SESSION_AMBS_PICK = SESSION_AMBS_PICK.filter(function(x){ return x !== id; });
  renderAmbassadorPicker();
}
// "Select all" / "Clear" next to the picker (founder 2026-10-18).
function selectAllSessionAmbassadors() {
  ALL_AMBASSADORS.forEach(function(m){ if (SESSION_AMBS_PICK.indexOf(m.id) < 0) SESSION_AMBS_PICK.push(m.id); });
  renderAmbassadorPicker();
}
function clearSessionAmbassadors() {
  SESSION_AMBS_PICK = [];
  renderAmbassadorPicker();
}

// Venue → Google Maps link (founder 2026-10-18). Typing (or picking from
// the suggestions) a venue used on an earlier session fills the Maps field
// with the link it had last time. A link the admin typed is never replaced;
// one this helper (or the session-name auto-fill) put there is.
var KNOWN_LOCATIONS = null;
function loadKnownLocations() {
  return apiGet('/sessions/admin/locations').then(function(d){
    KNOWN_LOCATIONS = (d && d.locations) || [];
    var dl = document.getElementById('sLocList');
    if (dl) dl.innerHTML = KNOWN_LOCATIONS.map(function(l){
      return '<option value="' + String(l.location).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;') + '"></option>';
    }).join('');
  }).catch(function(){ KNOWN_LOCATIONS = KNOWN_LOCATIONS || []; });
}
function autofillMapsFromLocation() {
  var loc = document.getElementById('sLoc'), maps = document.getElementById('sMaps'), hint = document.getElementById('sMapsHint');
  if (!loc || !maps || !KNOWN_LOCATIONS) return;
  var key = loc.value.trim().toLowerCase();
  var hit = key ? KNOWN_LOCATIONS.find(function(l){ return String(l.location).toLowerCase() === key; }) : null;
  var cur = maps.value.trim(), auto = maps.dataset.auto || '';
  var typedByAdmin = cur && cur !== auto;
  if (hit && !typedByAdmin) {
    maps.value = hit.maps_url; maps.dataset.auto = hit.maps_url;
    if (hint) hint.textContent = '📍 Filled from earlier sessions at this venue';
  } else if (hint && !(hit && cur === hit.maps_url)) {
    hint.textContent = '';
  }
}
(function bindVenueAutofill() {
  document.addEventListener('input', function(ev){
    if (!ev.target) return;
    if (ev.target.id === 'sLoc') autofillMapsFromLocation();
    if (ev.target.id === 'sMaps') { var h = document.getElementById('sMapsHint'); if (h) h.textContent = ''; }
  });
})();
// Wire the picker change once on first run.
(function bindAmbassadorPicker() {
  document.addEventListener('change', function(ev){
    if (ev.target && ev.target.id === 'sAmbassadorPicker') {
      var v = ev.target.value;
      if (v) { addSessionAmbassador(v); ev.target.value = ''; }
    }
    if (ev.target && ev.target.id === 'sIsStreamable') {
      var det = document.getElementById('sStreamingDetails');
      if (det) det.style.display = ev.target.checked ? '' : 'none';
    }
  });
})();

async function loadTribes() {
  try {
    var res = await fetch(ATP_API + '/sessions/tribes');
    var data = await res.json();
    var tribeEl = document.getElementById('sTribe');
    if (!tribeEl) return;
    tribeEl.innerHTML = '<option value="">No tribe</option>';
    (data.tribes || []).forEach(function(t){
      tribeEl.innerHTML += '<option value="'+t.id+'">'+t.name+' Tribe</option>';
    });
  } catch(e) { console.warn('Tribes load error:', e.message); }
}

// Activity catalogue cached per page-load. The session form's "Activity"
// select is populated on demand based on the chosen tribe.
var SESSION_ACTIVITIES_CACHE = null;
async function loadActivitiesForSession() {
  try {
    var res  = await fetch(ATP_API + '/activities');
    var data = await res.json();
    SESSION_ACTIVITIES_CACHE = (data && data.activities) || [];
    filterActivitiesByTribe(); // initial render uses currently selected tribe (or all)
  } catch(e) { console.warn('Activities load error:', e.message); SESSION_ACTIVITIES_CACHE = []; }
}

// Cascading filter: when tribe changes, narrow the Activity dropdown to
// activities tagged with that tribe. "No tribe" shows the full catalogue
// so admins can still pick a tribe-less activity. Preserves the current
// activity selection if it still matches.
function filterActivitiesByTribe() {
  var tribeSel = document.getElementById('sTribe');
  var actSel   = document.getElementById('sActivity');
  if (!actSel) return;
  if (!SESSION_ACTIVITIES_CACHE) {
    actSel.innerHTML = '<option value="">Loading activities…</option>';
    return;
  }
  var tribeId = tribeSel ? tribeSel.value : '';
  var keep    = actSel.value;
  var list    = SESSION_ACTIVITIES_CACHE.filter(function(a){
    return tribeId ? (a.tribe_id === tribeId) : true;
  });
  if (!list.length) {
    actSel.innerHTML = '<option value="">' + (tribeId ? 'No activities for this tribe yet' : 'No activities defined') + '</option>';
    return;
  }
  actSel.innerHTML = '<option value="">— Select activity —</option>' +
    list.map(function(a){
      var icon = a.icon ? a.icon + ' ' : '';
      return '<option value="' + a.id + '">' + icon + (a.name || '').replace(/</g,'&lt;') + '</option>';
    }).join('');
  // Restore selection if it still belongs to the visible list
  if (keep && list.some(function(a){ return a.id === keep; })) actSel.value = keep;
}

function updateSportLevels() {
  buildCourtsUI();
  updateRequiredLevelsUI();
}

// Required-levels gate (founder 2026-12-12): the registration flow
// rejects members whose stored sport level isn't in this list. Only
// shown for sports the member profile actually records a level for —
// padel + volleyball today. Legacy sessions with no required_levels
// stay open to all.
function updateRequiredLevelsUI() {
  var sport = (document.getElementById('sSport') || {}).value;
  var block = document.getElementById('requiredLevelsBlock');
  if (!block) return;
  var sportsWithLevels = ['padel', 'volleyball'];
  if (!sport || sportsWithLevels.indexOf(sport) === -1) {
    block.style.display = 'none';
    return;
  }
  block.style.display = 'block';
  var levels = SPORT_LEVELS[sport] || [];
  var saved = Array.isArray(window._ATP_EDIT_REQUIRED_LEVELS) ? window._ATP_EDIT_REQUIRED_LEVELS : [];
  var container = document.getElementById('requiredLevelsOptions');
  container.innerHTML = levels.map(function(l){
    var on = saved.some(function(x){ return String(x).toLowerCase() === l.toLowerCase(); });
    return '<label style="display:inline-flex;align-items:center;gap:6px;padding:6px 10px;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:6px;font-size:12px;cursor:pointer">' +
      '<input type="checkbox" class="required-level-opt" value="' + l + '" ' + (on ? 'checked' : '') + ' style="accent-color:#A8FF00">' +
      l + '</label>';
  }).join('');
}

function getRequiredLevels() {
  var block = document.getElementById('requiredLevelsBlock');
  if (!block || block.style.display === 'none') return null;
  var checked = Array.from(document.querySelectorAll('.required-level-opt:checked'));
  if (!checked.length) return null;
  return checked.map(function(cb){ return cb.value; });
}

function buildCourtsUI() {
  var sport = document.getElementById('sSport').value;
  var numCourts = parseInt(document.getElementById('sNumCourts').value) || 1;
  var levels = SPORT_LEVELS[sport] || ['Beginner','Intermediate','Advanced'];
  var container = document.getElementById('courtsContainer');
  container.innerHTML = '';
  // Existing courts (when editing) so a rebuild doesn't wipe the setup.
  var existing = Array.isArray(window._ATP_EDIT_COURTS) ? window._ATP_EDIT_COURTS : [];
  var html = '';
  for (var i = 1; i <= numCourts; i++) {
    var prev = existing[i - 1] || null;
    // Levels are MULTI-select now (founder 2026-08-30): one court may
    // take several levels, e.g. a C-/C+ court. Legacy sessions stored a
    // single `level` string — read it as a one-item list.
    var prevLevels = [];
    if (prev) {
      if (Array.isArray(prev.levels)) prevLevels = prev.levels;
      else if (prev.level) prevLevels = [prev.level];
    }
    var checks = levels.map(function(l){
      var on = prevLevels.some(function(x){ return String(x).toLowerCase() === l.toLowerCase(); });
      return '<label style="display:inline-flex;align-items:center;gap:6px;background:' +
        (on ? 'rgba(168,255,0,.12)' : '#111') + ';border:1px solid ' +
        (on ? 'rgba(168,255,0,.45)' : '#222') + ';border-radius:6px;padding:6px 10px;' +
        'font-size:12px;color:' + (on ? '#A8FF00' : '#aaa') + ';cursor:pointer;margin:0 6px 6px 0">' +
        '<input type="checkbox" class="court-level-cb-' + i + '" value="' + l + '"' +
        (on ? ' checked' : '') + ' onchange="_courtLevelToggle(this)" style="accent-color:#A8FF00;margin:0">' +
        l + '</label>';
    }).join('');
    html += '<div class="court-card">' +
      '<div class="court-card-header">Court '+ i +'</div>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
        '<div class="admin-form-group" style="flex:1;min-width:150px">' +
          '<label class="admin-form-label">Court Name</label>' +
          '<input class="admin-form-input" type="text" id="court-name-'+i+'" placeholder="e.g. Court '+i+'" value="' +
            String((prev && prev.name) || ('Court ' + i)).replace(/"/g, '&quot;') + '">' +
        '</div>' +
        '<div class="admin-form-group" style="flex:1;min-width:120px">' +
          '<label class="admin-form-label">Players per Court</label>' +
          '<input class="admin-form-input" type="number" id="court-players-'+i+'" value="' +
            ((prev && prev.max_players) || 4) + '" min="2" max="20">' +
        '</div>' +
      '</div>' +
      '<div class="admin-form-group" style="margin-top:6px">' +
        '<label class="admin-form-label">Levels allowed <span style="color:#666;font-weight:400;font-size:10px">' +
          '(tick every level that can play here \u00b7 none ticked = open to all)</span></label>' +
        '<div>' + checks + '</div>' +
      '</div>' +
    '</div>';
  }
  container.innerHTML = html;
}

// Repaint a level chip as it's ticked, so the selection is obvious.
function _courtLevelToggle(cb) {
  var lab = cb.parentNode;
  if (!lab) return;
  lab.style.background  = cb.checked ? 'rgba(168,255,0,.12)' : '#111';
  lab.style.borderColor = cb.checked ? 'rgba(168,255,0,.45)' : '#222';
  lab.style.color       = cb.checked ? '#A8FF00' : '#aaa';
}
window._courtLevelToggle = _courtLevelToggle;

function getCourtsData() {
  var sport = document.getElementById('sSport').value;
  var numCourts = parseInt(document.getElementById('sNumCourts').value) || 1;
  var courts = [];
  for (var i = 1; i <= numCourts; i++) {
    var picked = Array.prototype.map.call(
      document.querySelectorAll('.court-level-cb-' + i + ':checked'),
      function(cb){ return cb.value; }
    );
    courts.push({
      court_number: i,
      name: (document.getElementById('court-name-'+i) || {}).value || ('Court '+i),
      levels: picked,
      // Keep the legacy single-value field in step so anything still
      // reading `level` (older cached clients) sees the first level.
      level: picked[0] || null,
      max_players: parseInt((document.getElementById('court-players-'+i) || {}).value) || 4,
    });
  }
  return courts;
}

function buildRepeatDates(days, startDate, endDate, times) {
  if (!days.length || !startDate) return null;
  var dayMap = {Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6,Sun:0};
  var dates = [];
  var start = new Date(startDate);
  var end = endDate ? new Date(endDate) : new Date(startDate);
  // If no end date, just get next occurrence of each selected day
  if (!endDate) {
    days.forEach(function(day) {
      var d = new Date(start);
      var target = dayMap[day];
      var diff = (target - d.getDay() + 7) % 7;
      if (diff === 0) diff = 0;
      d.setDate(d.getDate() + diff);
      var time = times[day] || '06:30';
      d.setHours(parseInt(time.split(':')[0]), parseInt(time.split(':')[1]), 0, 0);
      dates.push(d.toISOString());
    });
  } else {
    // Iterate from start to end date
    var current = new Date(start);
    while (current <= end) {
      var dayName = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][current.getDay()];
      if (days.indexOf(dayName) !== -1) {
        var d = new Date(current);
        var time = times[dayName] || '06:30';
        d.setHours(parseInt(time.split(':')[0]), parseInt(time.split(':')[1]), 0, 0);
        dates.push(d.toISOString());
      }
      current.setDate(current.getDate() + 1);
    }
  }
  return dates;
}

function editSessionById(id) {
  var s = SESSIONS_CACHE[id];
  if (s) editSession(s);
}

// Pre-fill the create form from an existing session — same name, description,
// coach, tribe, activity, location, capacity, etc. — so the admin only has
// to pick new days/times. Stays in CREATE mode (SESSION_EDIT_ID = null) so
// hitting Save spawns a brand-new session row instead of overwriting the
// original.
async function duplicateSessionById(id) {
  var s = SESSIONS_CACHE[id];
  if (!s) return;

  // Founder 2026-08-07: "many details do not duplicate". Root cause —
  // this used to copy from the sessions LIST row, which lacks several
  // columns (duration, streaming, online link, corporate scope), and
  // the hand-written copy below it missed still more. Now: fetch the
  // FULL row, let editSession() populate EVERY field it knows about
  // (one source of truth, incl. assigned ambassadors), then flip the
  // form back into CREATE mode so Save spawns new rows.
  try {
    var full = await apiGet('/sessions/' + id);
    if (full && full.session) s = Object.assign({}, s, full.session);
    else if (full && full.id) s = Object.assign({}, s, full);
  } catch (e) { /* fall back to the cached row — better than nothing */ }

  await editSession(s);

  // Back to CREATE mode: clear identity + schedule, keep everything else.
  SESSION_EDIT_ID = null;
  var editIdEl = document.getElementById('sEditId'); if (editIdEl) editIdEl.value = '';
  document.getElementById('sStartDate').value = '';
  document.getElementById('sEndDate').value = '';
  document.querySelectorAll('.day-check-btn input').forEach(function(cb){ cb.checked = false; });
  var dtc = document.getElementById('dayTimesContainer'); if (dtc) dtc.innerHTML = '';
  _setSessionEditMode(false);

  var fTitle = document.getElementById('sessionFormTitle');
  if (fTitle) fTitle.textContent = 'Duplicate Session — pick new days & times';
  var subBtn = document.getElementById('sessionSubmitLabel');
  if (subBtn) subBtn.textContent = '✓ Create copy';
  var cancelBtn = document.getElementById('cancelEditBtn');
  if (cancelBtn) cancelBtn.style.display = 'none';
  var section = document.getElementById('sessionFormSection');
  if (section) section.scrollIntoView({behavior:'smooth'});
  if (typeof showToast === 'function') showToast('📋 Duplicated — pick days &amp; times; everything else is pre-filled');
}


async function cancelSessionById(id) {
  var s = SESSIONS_CACHE[id];
  if (!s) return;
  if (!confirm('Cancel "' + s.name + '"? All registered members will be notified.')) return;
  var reason = prompt('Reason (optional):', 'Session cancelled by admin') || '';
  try {
    var token = getToken();
    var res = await fetch(ATP_API + '/sessions/' + id + '/cancel', {
      method:'PATCH', headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
      body: JSON.stringify({reason})
    });
    var d = await res.json();
    if (d.session) { showToast('✅ Session cancelled'); loadSessionsList(); }
    else showToast('❌ '+(d.error||'Failed'), true);
  } catch(e) { showToast('❌ '+e.message, true); }
}

async function cancelSeriesByName() {
  var s = prompt('Enter exact session name to cancel ALL upcoming occurrences:');
  if (!s) return;
  if (!confirm('This will cancel ALL future "' + s + '" sessions. Continue?')) return;
  var reason = prompt('Reason:') || 'Series cancelled by admin';
  try {
    var token = getToken();
    var res = await fetch(ATP_API + '/sessions/series/cancel', {
      method:'PATCH', headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
      body: JSON.stringify({name: s, reason})
    });
    var d = await res.json();
    showToast('✅ Cancelled '+(d.cancelled||0)+' sessions');
    loadSessionsList();
  } catch(e) { showToast('❌ '+e.message, true); }
}

async function createSession() {
  var msgEl = document.getElementById('sessionFormMsg');
  var isEdit = !!SESSION_EDIT_ID;
  // If the "Same time for all days" toggle is on, materialise the
  // per-day time inputs first so the existing reader keeps working
  // unchanged. Safe no-op when the toggle is off.
  try { _expandSameTimeBulk(); } catch(e) {}

  var name      = document.getElementById('sName').value.trim();
  var city_id   = document.getElementById('sCity').value;
  var location  = document.getElementById('sLoc').value.trim();
  var duration  = parseInt(document.getElementById('sDuration').value) || 60;
  var capacity  = parseInt(document.getElementById('sCap').value) || 30;
  var points    = parseInt(document.getElementById('sPoints').value) || 10;
  var stype     = document.getElementById('sType').value;
  // Paid-session pricing — admin can set EITHER points OR currency OR
  // both. Backend determines payment options shown to the member.
  var price_currency_str = (document.getElementById('sPrice') || {}).value;
  var price_points_str   = (document.getElementById('sPricePoints') || {}).value;
  var price_currency = price_currency_str ? Number(price_currency_str) : 0;
  var price_points   = price_points_str ? parseInt(price_points_str, 10) : 0;
  var currency_code  = (document.getElementById('sCurrency') || {}).value || 'AED';
  var desc      = document.getElementById('sDesc').value.trim();
  var maps      = document.getElementById('sMaps').value.trim();
  // is_live_enabled is vestigial; mirror the real streaming flag so the
  // two columns can never disagree. Read below, after is_streamable.
  var coach_id    = document.getElementById('sCoach').value || null;
  var tribe_id    = document.getElementById('sTribe').value || null;
  var activity_id = (document.getElementById('sActivity') || {}).value || null;
  var cat       = (document.querySelector('.session-cat-btn.active') || {}).dataset?.cat || 'regular';
  var sport     = document.getElementById('sSport').value || null;

  if (cat === '30x30_challenge' && !((document.getElementById('sHubChallenge') || {}).value)) {
    msgEl.textContent = '⚠️ Pick which 30x30 Challenge this slot belongs to.';
    msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
    return;
  }
  if (!name || !city_id || !location) {
    msgEl.textContent = '⚠️ Session Name, City and Location are required.';
    msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
    return;
  }

  // Get selected days + times
  var days = Array.from(document.querySelectorAll('.day-check-btn input:checked')).map(function(i){ return i.value; });
  var startDate = document.getElementById('sStartDate').value;
  var endDate = document.getElementById('sEndDate').value;

  if (!days.length && !isEdit) {
    msgEl.textContent = '⚠️ Please select at least one day.';
    msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
    return;
  }

  var times = {};
  var endTimes = {};
  days.forEach(function(day) {
    var sEl = document.getElementById('time-'+day);
    var eEl = document.getElementById('endtime-'+day);
    times[day]    = sEl ? sEl.value : '06:30';
    endTimes[day] = eEl ? eEl.value : '07:30';
  });

  // Derive duration from the first selected day's start/end pair. All days
  // in a recurring set share the same duration here; if you want per-day
  // durations later, the `endTimes` map already has them.
  var firstDay = days[0];
  if (firstDay) {
    var derived = _minutesBetween(times[firstDay], endTimes[firstDay]);
    if (derived > 0) duration = derived;
  }

  var repeat_dates = null;
  if (!isEdit) {
    repeat_dates = buildRepeatDates(days, startDate || new Date().toISOString().split('T')[0], endDate, times);
    if (!repeat_dates || !repeat_dates.length) {
      msgEl.textContent = '⚠️ Please set a start date and select at least one day.';
      msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
      return;
    }
  }

  var courts = cat === 'team_sports' ? getCourtsData() : null;
  // CREATE: scheduled_at comes from the first day in the recurrence set.
  // EDIT: the Date / Start / End fields (Dubai time, +04:00) — the start
  // moves the session, start→end sets the duration. Left blank, the field
  // is omitted and the server keeps the existing time.
  var scheduled_at = repeat_dates ? repeat_dates[0] : undefined;
  var editTimeOfDay = null;
  if (isEdit) {
    var eDate  = (document.getElementById('sEditDate')  || {}).value || '';
    var eStart = (document.getElementById('sEditStart') || {}).value || '';
    var eEnd   = (document.getElementById('sEditEnd')   || {}).value || '';
    if (eDate && eStart) {
      scheduled_at = eDate + 'T' + eStart + ':00+04:00';
      editTimeOfDay = eStart;
    }
    if (eStart && eEnd) {
      var eMins = _minutesBetween(eStart, eEnd);
      if (eMins <= 0) {
        msgEl.textContent = '⚠️ The end time must be after the start time.';
        msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
        return;
      }
      duration = eMins;
    }
  }

  var intro_video_url = (document.getElementById('sIntroVideo') || {}).value || null;
  if (intro_video_url === 'Uploading…') intro_video_url = null;
  var is_streamable = !!(document.getElementById('sIsStreamable') || {}).checked;
  // Ambassador assignment is INDEPENDENT of streaming — admins assign
  // ambassadors to any session (streamed or not) so they can scan
  // check-ins. Always persist whatever was picked.
  var assigned_ambassador_ids = SESSION_AMBS_PICK.slice();
  // Corporate-exclusive + online session fields (Phase 3)
  var is_corporate_only = !!(document.getElementById('sIsCorporateOnly') || {}).checked;
  var corporate_account_id = (document.getElementById('sCorporateAccountId') || {}).value || null;
  var is_online = !!(document.getElementById('sIsOnline') || {}).checked;
  var stream_url = (document.getElementById('sStreamUrl') || {}).value || null;
  // Sponsor "Powered by" (partnership packages)
  var sponsor_name = ((document.getElementById('sSponsorName') || {}).value || '').trim() || null;
  var sponsor_logo_url = ((document.getElementById('sSponsorLogo') || {}).value || '').trim() || null;
  if (sponsor_logo_url === 'Uploading…') sponsor_logo_url = null;
  var sponsor_url = ((document.getElementById('sSponsorUrl') || {}).value || '').trim() || null;
  if (is_corporate_only && !corporate_account_id) {
    msgEl.textContent = '❌ Pick a company for corporate-exclusive sessions';
    msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
    return;
  }
  var payload = {
    name, tribe_id, activity_id, city_id, description: desc, coach_id, location,
    intro_video_url,
    location_maps_url: maps, session_type: stype, capacity,
    scheduled_at, duration_mins: duration, points_reward: points,
    is_live_enabled: is_streamable, session_category: cat,
    hub_challenge_id: cat === '30x30_challenge' ? ((document.getElementById('sHubChallenge') || {}).value || null) : null,
    hub_challenge_stage: cat === '30x30_challenge' ? ((document.getElementById('sHubStage') || {}).value || 'qualifier') : null,
    sport_type: sport, courts,
    // Registration gate by level (founder 2026-12-12). Empty/null means
    // open to all. Only present for sports with member levels (padel,
    // volleyball) — getRequiredLevels() returns null otherwise.
    required_levels: getRequiredLevels(),
    // Paid-session pricing (Theme 11)
    price:          price_currency || 0,
    price_points:   price_points || 0,
    currency_code:  currency_code || 'AED',
    repeat_dates: repeat_dates && repeat_dates.length > 1 ? repeat_dates : null,
    // Live streaming wiring
    is_streamable: is_streamable,
    assigned_ambassador_ids: assigned_ambassador_ids,
    // Corporate / online (Phase 3)
    is_corporate_only: is_corporate_only,
    corporate_account_id: is_corporate_only ? corporate_account_id : null,
    is_online: is_online,
    stream_url: is_online ? stream_url : null,
    // Sponsor "Powered by"
    sponsor_name: sponsor_name,
    sponsor_logo_url: sponsor_logo_url,
    sponsor_url: sponsor_url,
  };

  var btnLabel = document.getElementById('sessionSubmitLabel');
  var origLabel = btnLabel.textContent;
  btnLabel.textContent = '⏳ Saving...';

  try {
    var token = getToken();
    if (!token) {
      msgEl.textContent = '🔒 Your admin session expired. Reload the page and sign in again, then re-open the duplicate.';
      msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
      return;
    }
    var url = isEdit
      ? '/api/sessions/' + SESSION_EDIT_ID
      : '/api/sessions';
    var method = isEdit ? 'PUT' : 'POST';

    var res = await fetch(url, {
      method, headers: {'Content-Type':'application/json','Authorization':'Bearer '+token},
      body: JSON.stringify(payload)
    });
    if (res.status === 401) {
      msgEl.textContent = '🔒 Your admin session expired. Reload the page and sign in again — your form values are still here.';
      msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
      return;
    }
    var data = await res.json();

    if (data.sessions || data.session) {
      var count = data.sessions ? data.sessions.length : 1;

      // Founder 2026-08-07: after editing one occurrence, offer to apply
      // the same changes to the WHOLE series (other upcoming sessions
      // with the same name in the same city). The single session is
      // already saved at this point — this only propagates.
      if (isEdit) {
        try {
          var orig = SESSIONS_CACHE[SESSION_EDIT_ID] || {};
          var seriesName = orig.name || name;         // match on the ORIGINAL name
          var cRes = await fetch('/api/sessions/admin/series-count?name=' + encodeURIComponent(seriesName)
            + (orig.city_id ? '&city_id=' + encodeURIComponent(orig.city_id) : '')
            + '&exclude_id=' + encodeURIComponent(SESSION_EDIT_ID), {
            headers: { 'Authorization': 'Bearer ' + token }
          });
          var cData = cRes.ok ? await cRes.json() : null;
          var others = (cData && cData.count) || 0;
          // Say it loudly when the CATEGORY is about to change on the whole
          // series — one OK on this moved every Reebok challenge slot into
          // the 30x30 Hub (founder 2026-10-21).
          var CAT_NAMES = { regular: 'Regular', social: 'Social', team_sports: 'Team Sports', '30x30_hub': '30x30 Hub', '30x30_challenge': '30x30 Challenge' };
          var origCat = orig.session_category || 'regular';
          var catWarn = origCat !== cat
            ? '\n\n⚠️ CATEGORY CHANGE: ' + (CAT_NAMES[origCat] || origCat) + ' → ' + (CAT_NAMES[cat] || cat) + ' on ALL of them.'
              + (origCat === '30x30_challenge' ? ' They will leave the challenge calendar.' : '')
            : '';
          if (others > 0 && confirm(
            'This session is part of a series — there ' + (others === 1 ? 'is 1 other upcoming "' : 'are ' + others + ' other upcoming "')
            + seriesName + '" session' + (others === 1 ? '' : 's') + '.' + catWarn + '\n\n'
            + 'OK  = apply these changes to the WHOLE series\n'
            + 'Cancel = save only this one session')) {
            var seriesPayload = Object.assign({}, payload, {
              match_name: seriesName,
              match_city_id: orig.city_id || null,
              exclude_id: SESSION_EDIT_ID,
            });
            // Per-occurrence fields must never propagate — except a new
            // START TIME, which moves every session to that clock time on
            // its own date (server: time_of_day).
            delete seriesPayload.scheduled_at;
            if (editTimeOfDay && editTimeOfDay !== _dubaiParts(orig.scheduled_at).time) {
              seriesPayload.time_of_day = editTimeOfDay;
            }
            delete seriesPayload.repeat_dates;
            delete seriesPayload.assigned_ambassador_ids;
            var sRes = await fetch('/api/sessions/admin/series-update', {
              method: 'PATCH',
              headers: {'Content-Type':'application/json','Authorization':'Bearer '+token},
              body: JSON.stringify(seriesPayload)
            });
            var sData = await sRes.json();
            if (sRes.ok && sData && typeof sData.updated === 'number') {
              showToast('✅ Applied to ' + (sData.updated + 1) + ' sessions in the series');
            } else {
              showToast('⚠️ This session saved, but series apply failed: ' + ((sData && sData.error) || 'unknown error'), true);
            }
          }
        } catch (e) {
          showToast('⚠️ This session saved, but series apply failed: ' + (e && e.message || e), true);
        }
      }

      msgEl.textContent = isEdit ? '✅ Session updated!' : '✅ '+count+' session(s) created!';
      msgEl.style.cssText = 'display:block;background:#0d1a0a;color:#A8FF00;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
      resetSessionForm();
      setTimeout(function(){ loadSessionsList(); loadDashboardAPI(); loadKnownLocations(); }, 800);
    } else {
      throw new Error(data.error || 'Failed to save session');
    }
  } catch(e) {
    msgEl.textContent = '❌ '+e.message;
    msgEl.style.cssText = 'display:block;background:#2a1010;color:#f87171;padding:10px 14px;border-radius:8px;margin-bottom:16px;font-size:13px';
  } finally {
    btnLabel.textContent = origLabel;
  }
}

function resetSessionForm() {
  SESSION_EDIT_ID = null;
  // Drop any courts carried over from an edit, so a NEW session starts
  // with fresh default courts rather than the last one's setup.
  window._ATP_EDIT_COURTS = [];
  window._ATP_EDIT_REQUIRED_LEVELS = [];
  document.getElementById('sEditId').value = '';
  document.getElementById('sName').value = '';
  document.getElementById('sDesc').value = '';
  document.getElementById('sLoc').value = '';
  document.getElementById('sMaps').value = '';
  document.getElementById('sMaps').dataset.auto = '';
  if (document.getElementById('sMapsHint')) document.getElementById('sMapsHint').textContent = '';
  document.getElementById('sCity').value = '';
  document.getElementById('sCountry').value = '';
  document.getElementById('sStartDate').value = '';
  document.getElementById('sEndDate').value = '';
  if (document.getElementById('sPrice'))       document.getElementById('sPrice').value = '';
  if (document.getElementById('sPricePoints')) document.getElementById('sPricePoints').value = '';
  if (document.getElementById('sCurrency'))    document.getElementById('sCurrency').value = 'AED';
  document.querySelectorAll('.day-check-btn input').forEach(function(cb){ cb.checked = false; });
  document.getElementById('dayTimesContainer').innerHTML = '';
  selectCategory('regular');
  // Reset live-streaming controls.
  var st = document.getElementById('sIsStreamable');
  if (st) { st.checked = false; delete st.dataset.userTouched; }
  var det = document.getElementById('sStreamingDetails'); if (det) det.style.display = 'none';
  // Reset corporate / online controls (Phase 3).
  ['sIsCorporateOnly','sIsOnline'].forEach(function(id){
    var el = document.getElementById(id); if (el) el.checked = false;
  });
  var corpDet = document.getElementById('sCorporateDetails'); if (corpDet) corpDet.style.display = 'none';
  var onlineDet = document.getElementById('sOnlineDetails'); if (onlineDet) onlineDet.style.display = 'none';
  var corpSel = document.getElementById('sCorporateAccountId'); if (corpSel) corpSel.value = '';
  var streamEl = document.getElementById('sStreamUrl'); if (streamEl) streamEl.value = '';
  // Reset sponsor "Powered by" fields.
  ['sSponsorName','sSponsorLogo','sSponsorUrl'].forEach(function(id){
    var el = document.getElementById(id); if (el) el.value = '';
  });
  SESSION_AMBS_PICK = [];
  if (typeof renderAmbassadorPicker === 'function') renderAmbassadorPicker();
  ['sEditDate','sEditStart','sEditEnd'].forEach(function(id){
    var el = document.getElementById(id); if (el) el.value = '';
  });
  _setSessionEditMode(false);
  document.getElementById('sessionFormTitle').textContent = 'Create New Session';
  document.getElementById('sessionSubmitLabel').textContent = '＋ Create Session';
  document.getElementById('cancelEditBtn').style.display = 'none';
}

function cancelEditSession() { resetSessionForm(); }

async function editSession(s) {
  SESSION_EDIT_ID = s.id;
  // Make sure the dependent dropdowns (coach / tribe / city) are
  // populated BEFORE we try to pre-select their values. Without this,
  // a quick edit click after a section reload would race the loaders
  // and silently fail to set the dropdown values.
  try {
    await Promise.all([
      (typeof loadCoaches === 'function' ? loadCoaches() : Promise.resolve()),
      (typeof loadTribes === 'function' ? loadTribes() : Promise.resolve()),
      (typeof loadCities === 'function' ? loadCities() : Promise.resolve()),
    ]);
  } catch (e) { /* partial loads still better than nothing */ }
  // sName is now a SELECT — reload templates and make sure the
  // current session's name exists as an option (as legacy if it
  // isn't in the active template list).
  if (typeof loadSessionTemplates === 'function') loadSessionTemplates(s.name);
  var nameEl = document.getElementById('sName');
  if (nameEl) {
    if (nameEl.tagName === 'SELECT') {
      var present = Array.from(nameEl.options).some(function(o){ return o.value === (s.name || ''); });
      if (!present && s.name) {
        var o = document.createElement('option');
        o.value = s.name; o.textContent = s.name + ' (legacy)';
        nameEl.appendChild(o);
      }
    }
    nameEl.value = s.name || '';
  }
  document.getElementById('sDesc').value = s.description || '';
  document.getElementById('sLoc').value = s.location || '';
  document.getElementById('sMaps').value = s.location_maps_url || '';
  document.getElementById('sDuration').value = s.duration_mins || 60;
  document.getElementById('sCap').value = s.capacity || 30;
  document.getElementById('sPoints').value = s.points_reward || 10;
  document.getElementById('sType').value = s.session_type || 'free';
  // Paid-session pricing — load existing values; the form fields are
  // optional in the markup so editing legacy sessions still works.
  if (document.getElementById('sPrice'))       document.getElementById('sPrice').value       = (s.price != null && s.price !== '0' && s.price !== 0) ? Number(s.price).toFixed(2) : '';
  if (document.getElementById('sPricePoints')) document.getElementById('sPricePoints').value = s.price_points || '';
  if (document.getElementById('sCurrency'))    document.getElementById('sCurrency').value    = s.currency_code || 'AED';
  if (s.coach_id) document.getElementById('sCoach').value = s.coach_id;
  if (s.tribe_id) document.getElementById('sTribe').value = s.tribe_id;
  var introEl = document.getElementById('sIntroVideo');
  if (introEl) introEl.value = s.intro_video_url || '';
  // Sponsor "Powered by" fields
  if (document.getElementById('sSponsorName')) document.getElementById('sSponsorName').value = s.sponsor_name || '';
  if (document.getElementById('sSponsorLogo')) document.getElementById('sSponsorLogo').value = s.sponsor_logo_url || '';
  if (document.getElementById('sSponsorUrl'))  document.getElementById('sSponsorUrl').value  = s.sponsor_url || '';
  // Activity: re-filter the dropdown to the selected tribe, then pick the
  // saved activity. Wrapped in setTimeout so it runs after the activities
  // catalogue resolves on first edit-open.
  setTimeout(function(){
    if (typeof filterActivitiesByTribe === 'function') filterActivitiesByTribe();
    var actEl = document.getElementById('sActivity');
    if (actEl && s.activity_id) actEl.value = s.activity_id;
  }, 50);
  // Set city + country
  var cityObj = ALL_CITIES.find(function(c){ return c.id === s.city_id; });
  if (cityObj) {
    document.getElementById('sCountry').value = canonCountry(cityObj.country || 'UAE');
    filterCitiesByCountry();
    document.getElementById('sCity').value = s.city_id;
  }
  selectCategory(s.session_category || 'regular');
  if (s.session_category === '30x30_challenge') {
    loadHubChallengeOptions(s.hub_challenge_id);
    var stEl2 = document.getElementById('sHubStage'); if (stEl2) stEl2.value = s.hub_challenge_stage || 'qualifier';
  }
  if (s.sport_type) document.getElementById('sSport').value = s.sport_type;
  // Court prefill — hand the saved courts to buildCourtsUI so names,
  // player counts and ticked levels all come back on edit (they were
  // reset to defaults before; founder 2026-08-30).
  var editCourts = s.courts;
  if (typeof editCourts === 'string') {
    try { editCourts = JSON.parse(editCourts); } catch (e) { editCourts = null; }
  }
  window._ATP_EDIT_COURTS = Array.isArray(editCourts) ? editCourts : [];
  if (window._ATP_EDIT_COURTS.length) {
    document.getElementById('sNumCourts').value = window._ATP_EDIT_COURTS.length;
  }
  // Required-levels prefill (founder 2026-12-12). Stored as JSONB array.
  var editReq = s.required_levels;
  if (typeof editReq === 'string') {
    try { editReq = JSON.parse(editReq); } catch (e) { editReq = null; }
  }
  window._ATP_EDIT_REQUIRED_LEVELS = Array.isArray(editReq) ? editReq : [];
  buildCourtsUI();
  updateRequiredLevelsUI();
  // Live streaming prefill — the cached session row already carries
  // is_streamable when present; the assigned ambassadors come from a
  // dedicated GET (since they live in a join table).
  var stEl  = document.getElementById('sIsStreamable');
  var detEl = document.getElementById('sStreamingDetails');
  if (stEl) {
    stEl.checked = !!s.is_streamable;
    if (detEl) detEl.style.display = stEl.checked ? '' : 'none';
  }
  SESSION_AMBS_PICK = [];
  if (typeof renderAmbassadorPicker === 'function') renderAmbassadorPicker();
  if (s.id) {
    apiGet('/sessions/' + s.id).then(function(d){
      var amb = (d && d.assigned_ambassadors) || [];
      SESSION_AMBS_PICK = amb.map(function(a){ return a.ambassador_id; });
      renderAmbassadorPicker();
    }).catch(function(){});
  }

  // Corporate / online fields (Phase 3) — prefill from cached session row.
  var corpEl = document.getElementById('sIsCorporateOnly');
  var onlineEl = document.getElementById('sIsOnline');
  if (corpEl) corpEl.checked = !!s.is_corporate_only;
  if (onlineEl) onlineEl.checked = !!s.is_online;
  var streamEl = document.getElementById('sStreamUrl');
  if (streamEl) streamEl.value = s.stream_url || '';
  // Populate company dropdown — may load async; set value when ready.
  if (s.is_corporate_only) {
    loadCorporateAccountsForSession();
    var corpSel = document.getElementById('sCorporateAccountId');
    if (corpSel) {
      var setVal = function(){
        if (s.corporate_account_id) corpSel.value = s.corporate_account_id;
      };
      setVal();
      setTimeout(setVal, 300);
      setTimeout(setVal, 1000);
    }
  }
  toggleCorporateSessionFields();

  // Date + start/end of THIS occurrence, in Dubai time.
  var startP = _dubaiParts(s.scheduled_at);
  var endAt = s.ends_at || (s.scheduled_at ? new Date(new Date(s.scheduled_at).getTime() + (Number(s.duration_mins) || 60) * 60000) : null);
  var endP = _dubaiParts(endAt);
  var dEl = document.getElementById('sEditDate');  if (dEl) dEl.value = startP.date;
  var stEl2 = document.getElementById('sEditStart'); if (stEl2) stEl2.value = startP.time;
  var enEl = document.getElementById('sEditEnd');   if (enEl) enEl.value = endP.time;
  _setSessionEditMode(true);

  document.getElementById('sessionFormTitle').textContent = 'Edit Session';
  document.getElementById('sessionSubmitLabel').textContent = '✓ Save Changes';
  document.getElementById('cancelEditBtn').style.display = 'inline-block';
  document.getElementById('sessionFormSection').scrollIntoView({behavior:'smooth'});
}

async function loadSessionsList() {
  var tbody = document.getElementById('sessionsTbody');
  var countEl = document.getElementById('sessionsCountLabel');
  if (!tbody) return;

  var cityF = (document.getElementById('filterCity') || {}).value || '';
  var catF = (document.getElementById('filterCategory') || {}).value || '';
  var statusF = (document.getElementById('filterStatus') || {}).value || 'upcoming';
  var searchF = (document.getElementById('filterSearch') || {}).value || '';

  tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#444;padding:24px">Loading...</td></tr>';

  try {
    // Founder 2026-10-22: "I'm not able to save more sessions" — they WERE
    // saved; the list only loaded the first 100 upcoming (soonest first),
    // so with 138 upcoming everything after 18 Nov never showed, and the
    // category/search filters only searched those 100. Load them all (up to
    // LIST_MAX) and say so if that's ever hit. Completed → newest first.
    var LIST_MAX = 1000;
    var params = 'limit=' + LIST_MAX;
    if (cityF) params += '&city_id='+cityF;
    if (statusF) params += '&status='+statusF;
    if (statusF === 'completed') params += '&order=recent';
    var data = await apiGet('/sessions?'+params);
    var sessions = (data.sessions || []);
    var truncated = sessions.length >= LIST_MAX;

    // Client-side filter for category + search
    if (catF) sessions = sessions.filter(function(s){ return s.session_category === catF; });
    if (searchF) {
      var q = searchF.toLowerCase();
      sessions = sessions.filter(function(s){ return (s.name||'').toLowerCase().includes(q) || (s.location||'').toLowerCase().includes(q); });
    }

    if (countEl) countEl.textContent = sessions.length + ' sessions' + (truncated ? ' (first ' + LIST_MAX + ' — narrow with the filters)' : '');

    if (!sessions.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#444;padding:24px">No sessions found</td></tr>';
      return;
    }

    var catIcon = {regular:'🏃',social:'🎉',team_sports:'🏆','30x30_hub':'🔥','30x30_challenge':'🏁'};
    var catLabel = {regular:'Regular',social:'Social',team_sports:'Team Sports','30x30_hub':'30x30 Hub','30x30_challenge':'30x30 Challenge'};

    tbody.innerHTML = sessions.forEach(function(s){ SESSIONS_CACHE[s.id]=s; });
    tbody.innerHTML = sessions.map(function(s) {
      var dt = s.scheduled_at ? new Date(s.scheduled_at) : null;
      var dateStr = dt ? dt.toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}) + ' ' + dt.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'}) : '—';
      var cat = s.session_category || 'regular';
      var sportIcons = {padel:'🎾', football:'⚽', volleyball:'🏐', badminton:'🏸', basketball:'🏀'};
      var sportBadge = '';
      if (cat === 'team_sports' && s.sport_type) {
        var courtsArr = s.courts;
        if (typeof courtsArr === 'string') { try { courtsArr = JSON.parse(courtsArr); } catch(e){ courtsArr = []; } }
        var courtCount = Array.isArray(courtsArr) ? courtsArr.length : 0;
        sportBadge = '<div style="font-size:11px;color:#A8FF00;margin-top:3px;font-weight:600">'+(sportIcons[s.sport_type]||'🏆')+' '+s.sport_type.charAt(0).toUpperCase()+s.sport_type.slice(1);
        if (courtCount) sportBadge += ' · '+courtCount+' court'+(courtCount>1?'s':'');
        sportBadge += '</div>';
      }
      var statusBadge = s.status === 'completed'
        ? '<span class="badge badge-grey">Completed</span>'
        : '<span class="badge badge-green">Upcoming</span>';
      return '<tr>' +
        '<td><div class="admin-member-name">'+s.name+'</div><div class="admin-member-email">'+(s.location||'')+'</div>'+sportBadge+'</td>' +
        '<td><span style="font-size:16px">'+catIcon[cat]+'</span> <span style="font-size:12px;color:#888">'+catLabel[cat]+'</span></td>' +
        '<td style="font-size:12px;color:#888">'+(s.city_name||'—')+'</td>' +
        '<td style="font-size:12px">'+dateStr+'</td>' +
        '<td style="font-size:13px">'+(s.checkins_count||0)+' / '+(s.capacity||'?')+'</td>' +
        '<td style="font-size:12px;color:#888">'+(s.coach_name||'—')+'</td>' +
        '<td style="white-space:nowrap">' +
          '<button class="admin-btn" style="font-size:11px;padding:4px 8px;margin-right:3px" onclick="editSessionById(\'' + s.id + '\')" title="Edit">✏️</button>' +
          '<button class="admin-btn" style="font-size:11px;padding:4px 8px;margin-right:3px" onclick="duplicateSessionById(\'' + s.id + '\')" title="Duplicate session">📋</button>' +
          '<button class="admin-btn" style="font-size:11px;padding:4px 8px;margin-right:3px" onclick="viewRegistrations(\'' + s.id + '\')" title="Registrations">' +
          '👥 ' + (s.registrations_count || 0) +
          '</button>' +
          (s.status !== 'cancelled' ? '<button class="admin-btn" style="font-size:11px;padding:4px 8px;color:#f87171;border-color:#3a1a1a" onclick="cancelSession(\'' + s.id + '\',\'' + (s.name||'session').replace(/\'/g,'') + '\')" title="Cancel session">✕</button>' : '<span class="badge badge-grey">Cancelled</span>') +
        '</td>' +
        '</tr>';
    }).join('');

  } catch(e) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#f87171;padding:24px">Error: '+e.message+'</td></tr>';
  }
}

// Attendees + admin check-in (founder 2026-11-02): an admin can check a
// member in at ANY time — before, during or after the session, completed
// sessions included — and add a member who never booked (walk-in).
// Cancelled / unpaid bookings ask first. POST /api/sessions/:id/admin-checkin.
var _REGS = { sessionId: null, list: [] };
function _escReg(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function _regWhen(iso) {
  return new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Dubai', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

async function viewRegistrations(sessionId) {
  var s = SESSIONS_CACHE[sessionId] || {};
  var sessionName = s.name || 'Session';
  var modal = document.getElementById('registrationsModal');
  var body = document.getElementById('regModalBody');
  var title = document.getElementById('regModalTitle');
  title.textContent = '👥 ' + sessionName;
  modal.style.display = 'flex';
  body.innerHTML = '<div style="text-align:center;color:#444;padding:24px">Loading...</div>';
  _REGS = { sessionId: sessionId, list: [] };
  await _loadRegistrations(sessionId);
}

async function _loadRegistrations(sessionId) {
  var s = SESSIONS_CACHE[sessionId] || {};
  var body = document.getElementById('regModalBody');
  try {
    var token = getToken();
    var res = await fetch('/api/sessions/'+sessionId+'/registrations', {
      headers:{'Authorization':'Bearer '+token}
    });
    var data = await res.json();
    var regs = data.registrations || [];
    if (_REGS.sessionId !== sessionId) return;   // another session opened meanwhile
    _REGS.list = regs;
    var courtsSummary = '';
    var courtsArr = s ? s.courts : null;
    if (typeof courtsArr === 'string') { try { courtsArr = JSON.parse(courtsArr); } catch(e) { courtsArr = []; } }
    if (s && s.session_category === 'team_sports' && Array.isArray(courtsArr) && courtsArr.length) {
      var grouped = {};
      regs.forEach(function(r){
        var court = r.court_name || 'Unassigned';
        if (!grouped[court]) grouped[court] = 0;
        grouped[court]++;
      });
      courtsSummary = '<div style="background:#111;border-radius:10px;padding:12px;margin-bottom:14px;display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px">';
      courtsArr.forEach(function(ct){
        var count = grouped[ct.name] || 0;
        var pct = Math.round((count/(ct.max_players||4))*100);
        courtsSummary += '<div style="padding:10px;background:#1a1a1a;border-radius:8px;border-left:3px solid #A8FF00">'+
          '<div style="font-size:12px;font-weight:700;color:#fff">'+ct.name+'</div>'+
          '<div style="font-size:10px;color:#A8FF00;margin-top:2px">'+ct.level+'</div>'+
          '<div style="font-size:14px;color:#fff;margin-top:6px;font-weight:700">'+count+' / '+ct.max_players+'</div>'+
          '<div style="height:3px;background:#2a2a2a;border-radius:2px;margin-top:4px"><div style="width:'+pct+'%;height:100%;background:#A8FF00;border-radius:2px"></div></div>'+
        '</div>';
      });
      courtsSummary += '</div>';
    }
    var attended = regs.filter(function(r){ return r.status === 'attended'; }).length;
    var padel = regs.some(function(r){ return r.padel_level || r.court_name; });
    var tools =
      '<div style="background:#0d0d0d;border:1px solid #222;border-radius:10px;padding:12px;margin-bottom:14px">' +
        '<div style="font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#A8FF00;margin-bottom:8px">Admin check-in · any time</div>' +
        '<div style="position:relative">' +
          '<input class="admin-form-input" id="regAddInput" type="search" autocomplete="off" placeholder="Add &amp; check in a member — name, email, phone or member #" oninput="_regSearch(this.value)" style="width:100%;padding:8px 12px;font-size:13px" aria-label="Find a member to add and check in">' +
          '<div id="regAddResults" style="display:none;position:absolute;left:0;right:0;top:100%;margin-top:4px;background:#161616;border:1px solid #2a2a2a;border-radius:8px;z-index:5;max-height:260px;overflow-y:auto"></div>' +
        '</div>' +
        '<div style="font-size:11px;color:#666;margin-top:6px">Works before, during or after the session. Members who did not book are added on the spot.</div>' +
      '</div>';
    if (!regs.length) {
      body.innerHTML = tools + '<div style="text-align:center;color:#444;padding:24px">No registrations yet</div>';
      return;
    }
    body.innerHTML = tools + courtsSummary + '<div style="font-size:12px;color:#888;margin-bottom:12px">'+regs.length+' registered · <span style="color:#A8FF00">'+attended+' checked in</span></div>' +
      '<table class="admin-table" style="width:100%"><thead><tr><th>Member</th><th>Member #</th>' + (padel ? '<th>Level</th><th>Court</th>' : '') + '<th>Status</th><th>Check-in</th></tr></thead><tbody>' +
      regs.map(function(r){
        var ci = r.status === 'attended'
          ? '<span style="font-size:12px;color:#A8FF00;white-space:nowrap">✓ ' + (r.checked_in_at ? _regWhen(r.checked_in_at) : 'Checked in') + '</span>'
          : '<button class="admin-btn" style="font-size:11px;padding:5px 12px;background:#A8FF00;color:#000;border-color:#A8FF00;font-weight:700;white-space:nowrap" onclick="adminCheckinBooking(\'' + r.id + '\', this)">Check in</button>';
        return '<tr>'+
          '<td><div class="admin-member-name">'+_escReg(r.first_name)+' '+_escReg(r.last_name)+'</div><div class="admin-member-email">'+_escReg(r.email)+'</div></td>'+
          '<td style="font-size:12px;color:#888">'+_escReg(r.member_number)+'</td>'+
          (padel ? '<td style="font-size:12px;color:#888">'+_escReg(r.padel_level||'—')+'</td>'+
                   '<td style="font-size:12px;color:#A8FF00">'+_escReg(r.court_name||'—')+'</td>' : '')+
          '<td><span class="badge '+(r.status==='attended'?'badge-green':'badge-grey')+'">'+_escReg(r.status)+'</span></td>'+
          '<td>'+ci+'</td>'+
          '</tr>';
      }).join('')+'</tbody></table>';
  } catch(e) {
    body.innerHTML = '<div style="text-align:center;color:#f87171;padding:24px">Error: '+_escReg(e.message)+'</div>';
  }
}

async function _adminCheckin(payload) {
  var sid = _REGS.sessionId;
  var res = await fetch('/api/sessions/' + sid + '/admin-checkin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + getToken() },
    body: JSON.stringify(payload)
  });
  var j = await res.json().catch(function(){ return {}; });
  if (res.ok) {
    var name = j.member ? (j.member.first_name + ' ' + (j.member.last_name || '')).trim() : 'Member';
    showToast('✓ ' + name + (j.walk_in ? ' added and checked in' : ' checked in'));
  } else {
    showToast(j.error || 'Check-in failed', res.status !== 409);
  }
  await _loadRegistrations(sid);
  return res.ok;
}

async function adminCheckinBooking(bookingId, btn) {
  var r = _REGS.list.filter(function(x){ return x.id === bookingId; })[0];
  if (!r) return;
  var name = (r.first_name + ' ' + (r.last_name || '')).trim();
  var warn = r.status === 'cancelled' ? name + "'s booking is cancelled."
    : r.status === 'pending_payment' ? name + ' has not paid for this session yet.'
    : (r.status !== 'confirmed' && r.status !== 'in_progress') ? name + "'s booking is " + r.status + '.'
    : '';
  if (warn && !confirm(warn + '\n\nCheck them in anyway?')) return;
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  await _adminCheckin({ booking_id: bookingId });
}

var _regSearchT = null, _regFound = [];
function _regSearch(q) {
  clearTimeout(_regSearchT);
  var box = document.getElementById('regAddResults');
  q = String(q || '').trim();
  if (q.length < 2) { if (box) box.style.display = 'none'; return; }
  _regSearchT = setTimeout(async function(){
    try {
      var res = await fetch(ATP_API + '/admin/members?search=' + encodeURIComponent(q) + '&status=active&limit=8', {
        headers: { 'Authorization': 'Bearer ' + getToken() }
      });
      var d = await res.json();
      var input = document.getElementById('regAddInput');
      if (!input || input.value.trim() !== q) return;   // typed on meanwhile
      _regFound = d.members || [];
      var booked = {};
      _REGS.list.forEach(function(r){ booked[r.member_id] = r; });
      box = document.getElementById('regAddResults');
      box.innerHTML = !_regFound.length
        ? '<div style="padding:10px 12px;font-size:12px;color:#666">No members found</div>'
        : _regFound.map(function(m){
            var b = booked[m.id];
            var tag = b ? (b.status === 'attended' ? '<span style="color:#A8FF00">✓ checked in</span>' : '<span style="color:#888">booked · ' + _escReg(b.status) + '</span>') : '<span style="color:#666">not booked</span>';
            return '<button type="button" onclick="adminCheckinMember(\'' + m.id + '\')" style="display:flex;justify-content:space-between;align-items:center;gap:10px;width:100%;text-align:left;background:none;border:0;border-bottom:1px solid #222;padding:9px 12px;color:#fff;cursor:pointer;font:inherit">' +
              '<span><b style="font-size:13px">' + _escReg(m.first_name) + ' ' + _escReg(m.last_name) + '</b><br><small style="color:#777;font-size:11px">' + _escReg(m.member_number || '') + ' · ' + _escReg(m.email || '') + '</small></span>' +
              '<small style="font-size:11px;white-space:nowrap">' + tag + '</small></button>';
          }).join('');
      box.style.display = 'block';
    } catch (e) { /* search is best-effort */ }
  }, 250);
}

async function adminCheckinMember(memberId) {
  var m = _regFound.filter(function(x){ return x.id === memberId; })[0];
  if (!m) return;
  var name = (m.first_name + ' ' + (m.last_name || '')).trim();
  var b = _REGS.list.filter(function(r){ return r.member_id === memberId; })[0];
  if (b && b.status === 'attended') { showToast(name + ' is already checked in'); return; }
  var s = SESSIONS_CACHE[_REGS.sessionId] || {};
  if (!confirm((b ? 'Check in ' + name : 'Add ' + name + ' to ' + (s.name || 'this session') + ' and check them in') + '?')) return;
  await _adminCheckin(b ? { booking_id: b.id } : { member_id: memberId });
}

function closeRegistrations() {
  document.getElementById('registrationsModal').style.display = 'none';
}

async function setAmbassadorAPI(memberId, enabled) {
  if (!window.ATP || !window.ATP.isLoggedIn()) return;
  try {
    await window.ATP.admin.setAmbassador(memberId, enabled);
    console.log('Ambassador updated:', memberId, enabled);
  } catch(e) { console.warn('Ambassador API:', e.message); }
}


/* ──────────────────────────────────────────────────────────────────
 * (block boundary — was the second <script> tag in admin.html)
 * ────────────────────────────────────────────────────────────── */

var LOGO_SRC = "/atp-logo-transparent.png";
document.getElementById('adminLogo').src = LOGO_SRC;
document.getElementById('adminLogoNav').src = LOGO_SRC;

// ── Phase 3: Corporate-exclusive session toggles ───────────────
// Show/hide the company dropdown + stream URL depending on the
// is_corporate_only / is_online checkboxes. Populate the dropdown
// from /api/corporate/admin/accounts on first toggle.
function toggleCorporateSessionFields() {
  var corpOnly = !!(document.getElementById('sIsCorporateOnly') || {}).checked;
  var online   = !!(document.getElementById('sIsOnline') || {}).checked;
  var corpBox  = document.getElementById('sCorporateDetails');
  var onlineBox= document.getElementById('sOnlineDetails');
  if (corpBox)   corpBox.style.display   = corpOnly ? 'block' : 'none';
  if (onlineBox) onlineBox.style.display = online   ? 'block' : 'none';
  if (corpOnly) loadCorporateAccountsForSession();
}
window.toggleCorporateSessionFields = toggleCorporateSessionFields;

var CORP_ACCOUNTS_CACHE = null;
function loadCorporateAccountsForSession() {
  var sel = document.getElementById('sCorporateAccountId');
  if (!sel) return;
  if (CORP_ACCOUNTS_CACHE) { _populateCorpSelect(sel, CORP_ACCOUNTS_CACHE); return; }
  var token = getToken();
  if (!token) return;
  fetch('/api/corporate/admin/accounts', { headers: { 'Authorization': 'Bearer ' + token } })
    .then(function(r){ return r.json(); })
    .then(function(d){
      var accounts = ((d && d.accounts) || []).filter(function(a){ return a.status === 'active'; });
      CORP_ACCOUNTS_CACHE = accounts;
      _populateCorpSelect(sel, accounts);
    })
    .catch(function(){ /* silent — leave the placeholder option */ });
}
function _populateCorpSelect(sel, accounts) {
  var current = sel.value;
  sel.innerHTML = '<option value="">— Select an active company —</option>';
  accounts.forEach(function(a){
    var opt = document.createElement('option');
    opt.value = a.id;
    opt.textContent = a.company_name + (a.tier ? ' · ' + a.tier : '');
    if (current === a.id) opt.selected = true;
    sel.appendChild(opt);
  });
}

// ── SESSION NAME TEMPLATES ─────────────────────────────────────
// Populate the #sName dropdown from /api/sessions/templates so admin
// picks from a curated list. On change, fetch the last session created
// with that name and auto-populate description/duration/etc.
function loadSessionTemplates(preserveValue) {
  var sel = document.getElementById('sName');
  if (!sel || sel.tagName !== 'SELECT') return;
  var current = preserveValue || sel.value || '';
  fetch('/api/sessions/templates')
    .then(function(r){ return r.json(); })
    .then(function(d){
      var templates = (d && d.templates) || [];
      sel.innerHTML = '<option value="">— Pick a session name —</option>' +
        templates.map(function(t){
          var safeName = String(t.name).replace(/"/g, '&quot;');
          return '<option value="' + safeName + '">' + safeName + '</option>';
        }).join('');
      // Restore prior selection if it still exists in the new list
      if (current) {
        var match = Array.from(sel.options).find(function(o){ return o.value === current; });
        if (match) sel.value = current;
        else {
          // Old name no longer in templates — add it as a one-off so
          // editing existing sessions still works.
          var legacyOpt = document.createElement('option');
          legacyOpt.value = current; legacyOpt.textContent = current + ' (legacy)';
          legacyOpt.selected = true;
          sel.appendChild(legacyOpt);
        }
      }
    })
    .catch(function(){
      // Was silent — an empty name dropdown with no explanation. Give
      // the admin something to act on (founder 2026-08-30).
      sel.innerHTML = '<option value="">— Couldn\'t load session names —</option>';
    });
}
window.loadSessionTemplates = loadSessionTemplates;

// onChange handler — called from the sName <select> in admin.html.
// Fetches last-known details for the picked name and pre-fills the form.
async function onSessionTemplateChange() {
  var sel = document.getElementById('sName');
  if (!sel) return;
  var name = sel.value;
  if (!name) return;
  // Only auto-populate on CREATE, not EDIT (editing an existing session
  // shouldn't get its fields stomped when the user clicks the select).
  if (typeof SESSION_EDIT_ID !== 'undefined' && SESSION_EDIT_ID) return;
  try {
    var token = getToken();
    var res = await fetch('/api/sessions/admin/templates/last-details?name=' + encodeURIComponent(name), {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (!res.ok) {
      // Founder 2026-08-07: this used to fail SILENTLY, which read as
      // "the feature is not coming". Every path now says something —
      // including the server's actual error text, so a screenshot of
      // the toast is enough to diagnose (added after an opaque 500,
      // 2026-08-24).
      var errBody = null;
      try { errBody = await res.json(); } catch (e) {}
      var detail = (errBody && errBody.error) ? errBody.error : ('HTTP ' + res.status + ' — reload the page and try again');
      if (typeof showToast === 'function') showToast('❌ Auto-fill failed: ' + detail, true);
      return;
    }
    var data = await res.json();
    if (!data || !data.defaults) {
      if (typeof showToast === 'function') showToast('ℹ️ First "' + name + '" session — fill in the details once and they will auto-fill next time');
      return;
    }
    var d = data.defaults;
    var setVal = function(id, v){ var el = document.getElementById(id); if (el && (v != null)) el.value = v; };
    setVal('sDesc',     d.description);
    setVal('sLoc',      d.location);
    setVal('sMaps',     d.location_maps_url);
    var mapsEl = document.getElementById('sMaps');
    if (mapsEl) mapsEl.dataset.auto = d.location_maps_url || '';
    setVal('sDuration', d.duration_mins || 60);
    setVal('sCap',      d.capacity || 30);
    setVal('sPoints',   d.points_reward || 10);
    setVal('sType',     d.session_type || 'free');
    if (d.city_id)   { var c = document.getElementById('sCity');     if (c) c.value = d.city_id; }
    if (d.tribe_id)  { var t = document.getElementById('sTribe');    if (t) t.value = d.tribe_id; }
    if (d.activity_id){ var a = document.getElementById('sActivity');if (a) a.value = d.activity_id; }
    if (d.coach_id)  { var co = document.getElementById('sCoach');   if (co) co.value = d.coach_id; }
    if (d.price)        setVal('sPrice',       Number(d.price).toFixed(2));
    if (d.price_points) setVal('sPricePoints', d.price_points);
    if (d.currency_code)setVal('sCurrency',    d.currency_code);
    // Category + 30x30 challenge link come along too (founder 2026-10-21):
    // a second set of Reebok slots was created under the wrong category
    // because the template left it on whatever was clicked.
    if (d.session_category) {
      selectCategory(d.session_category);
      if (d.session_category === '30x30_challenge') {
        loadHubChallengeOptions(d.hub_challenge_id);
        // Always back to "Qualifier slot" (founder 2026-10-28): copying the
        // stage turned ten weekday Relay slots into Finals — the last slot
        // created under that name was the Final, and Finals can't be
        // booked. A Final is a one-off you pick on purpose.
        var stT = document.getElementById('sHubStage'); if (stT) stT.value = 'qualifier';
      }
    }
    // The previous session's ambassadors come along (founder 2026-10-18),
    // added to any already picked; ones no longer ambassadors are skipped.
    var ambIds = (data.assigned_ambassador_ids || []).filter(function(id){
      return !ALL_AMBASSADORS.length || ALL_AMBASSADORS.some(function(m){ return m.id === id; });
    });
    ambIds.forEach(function(id){ if (SESSION_AMBS_PICK.indexOf(id) < 0) SESSION_AMBS_PICK.push(id); });
    if (ambIds.length) renderAmbassadorPicker();
    // Visual confirmation
    if (typeof showToast === 'function') showToast('✅ Auto-populated from last "' + name + '"' + (ambIds.length ? ' · ' + ambIds.length + ' ambassador' + (ambIds.length === 1 ? '' : 's') : ''));
  } catch (e) {
    if (typeof showToast === 'function') showToast('❌ Auto-fill failed: ' + (e && e.message || e), true);
  }
}
window.onSessionTemplateChange = onSessionTemplateChange;


