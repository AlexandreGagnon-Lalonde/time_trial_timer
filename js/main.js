// Entry point: screens, lobby, rooms, stamping, spectate and the edit/lookup
// sheets. Pure logic (formatting, athlete pairing, CSV) lives in the sibling
// modules; this file owns the DOM and the Firebase wiring.
import { db, firebaseConfig } from './firebase-db.js';
import { state } from './state.js';
import { escapeHtml, formatStamp, formatElapsed, stampTime, stampDate } from './format.js';
import { normAthlete, byName, getFinishedAthletes, getAthleteIndex, getSplits } from './results.js';
import { connectDb, disconnectDb, syncedNow } from './clock.js';
import { enableWakeLock, disableWakeLock } from './wake-lock.js';
import { downloadCSV } from './csv.js';
import { parseNames, rosterKey, matchRoster } from './roster.js';

const ROOM_KEY = 'ttt_room_code';
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // excludes O/0 and I/1 to avoid confusion

// Code lengths. Open rooms keep 4 characters because people type them. The
// database rules make knowing a code the only barrier to reading a team, so
// team codes (typed once, then remembered) are 6, and rooms inside a team,
// reached by tapping rather than typing, are 8: too many to guess.
const ROOM_CODE_LEN = 4;
const TEAM_CODE_LEN = 6;
const TEAM_ROOM_CODE_LEN = 8;

const $ = id => document.getElementById(id);

// ── In-app browser detection ────────────────────────────────────────────────
// Messenger/Instagram/Facebook webviews (WKWebView) don't reliably honor
// text-selection suppression or fire VisualViewport keyboard events, so
// buttons select text and the edit sheet won't lift. Nudge users to open the
// page in a real browser, where the fixes work.
function isInAppBrowser() {
  const ua = navigator.userAgent || '';
  return /FBAN|FBAV|FB_IAB|Messenger|Instagram|Line\/|MicroMessenger|Twitter/i.test(ua);
}

// ── Utility ────────────────────────────────────────────────────────────────

function generateCode(len = ROOM_CODE_LEN) {
  let code = '';
  for (let i = 0; i < len; i++) code += CHARS[Math.floor(Math.random() * CHARS.length)];
  return code;
}

// Where the current room's lobby-facing summary lives: team rooms inside their
// team, open rooms in the public index under their public id, never the code.
// null for an open room with no public id (older rooms nobody backfilled).
function indexPath() {
  if (state.roomTeam) return `teams/${state.roomTeam}/rooms/${state.room}`;
  return state.roomWatch ? `roomIndex/${state.roomWatch}` : null;
}

// After a one-off write from the lobby or a team page, drop the live
// connection again (one of the free plan's 100) unless a room was entered.
function releaseDb() {
  if (!state.room) disconnectDb();
}

// The database fills this in with its own clock when the write lands. Used for
// lastActivityAt, which the rules accept only as server time, so nobody can
// backdate a room out of the lobby.
const SERVER_NOW = { '.sv': 'timestamp' };

// A multi-path update entry that only exists when its path does.
const maybe = (path, value) => (path ? { [path]: value } : {});

// ── Clock display ──────────────────────────────────────────────────────────

// Runs every frame, but only the timer screen (clock, hold overlay) and the
// spectate screen (on-course timers) have anything to redraw.
function tick() {
  requestAnimationFrame(tick);
  if (!state.room && !state.spectateCode) return;
  const now = new Date(syncedNow());
  if (state.room) {
    const t = formatStamp(now);
    $('clock-time').textContent = t;
    const holdEl = $('hold-clock');
    if (holdEl.parentElement.classList.contains('showing')) holdEl.textContent = t;
  }
  if (state.spectateCode) {
    document.querySelectorAll('.oncourse-time').forEach(el => {
      const start = Number(el.dataset.start);
      if (start) el.textContent = formatElapsed(now.getTime() - start);
    });
  }
}

// ── Hold / armed overlay ─────────────────────────────────────────────────
let holdCancelActive = false; // finger currently over the cancel zone

function showHold(type) {
  const o = $('hold-overlay');
  if (!o) return;
  holdCancelActive = false;
  o.classList.remove('start', 'finish', 'split', 'in-cancel');
  o.classList.add(type === 'START' ? 'start' : type === 'SPLIT' ? 'split' : 'finish', 'showing');
  $('hold-type').textContent = type;
  const athlete = $('athlete').value.trim();
  $('hold-athlete').textContent = athlete ? '#' + athlete : '';
  if (navigator.vibrate) navigator.vibrate(20); // Android tactile confirm; iOS ignores
}

function hideHold() {
  const o = $('hold-overlay');
  if (o) o.classList.remove('showing', 'in-cancel');
}

// While armed, light up the cancel zone when the finger is over it and flag
// that releasing there should discard the time instead of recording it.
function updateHoldCancel(clientY) {
  const o = $('hold-overlay');
  const zone = $('hold-cancel');
  if (!o || !zone || !o.classList.contains('showing')) return;
  const inZone = clientY >= zone.getBoundingClientRect().top;
  if (inZone !== holdCancelActive) {
    holdCancelActive = inZone;
    o.classList.toggle('in-cancel', inZone);
    if (inZone && navigator.vibrate) navigator.vibrate(15);
  }
}

// ── Screen management ──────────────────────────────────────────────────────

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(el => el.classList.add('hidden'));
  $(id).classList.remove('hidden');
}

// ── History ────────────────────────────────────────────────────────────────
// Every screen below the lobby gets a browser history entry, so the system
// back gesture (iOS edge swipe, Android back button, the browser's own back)
// returns to the previous screen instead of leaving the page. Only the depth
// is tracked: the exit functions already know where each screen returns to.

let navDepth = 0; // entries this page has pushed on top of its own

// How deep the current screen sits: lobby 0, team 1, a room or spectate 1
// or 2 depending on whether it was opened from a team.
function screenDepth() {
  if (state.room || state.spectateCode) return state.team ? 2 : 1;
  return state.team ? 1 : 0;
}

// Called at the end of every forward move so the new screen can be backed
// out of. A back-driven move lands at or below navDepth and pushes nothing.
function syncHistory() {
  const depth = screenDepth();
  // One entry per level: a team room joined by code from the lobby jumps two
  // levels at once, and back must still stop at the team in between.
  while (navDepth < depth) history.pushState({ depth: ++navDepth }, '');
}

// Navigate one level up from whatever screen is showing.
function exitScreen() {
  if (state.spectateCode) exitSpectate();
  else if (state.room) exitRoom();
  else if (state.team) goToLobby();
}

// In-app back buttons go through history so the entry stack stays in step;
// popstate then does the navigation. Without an entry (nothing was pushed),
// navigate directly.
function goBack() {
  if (navDepth > 0) history.back();
  else exitScreen();
}

function bindHistory() {
  window.addEventListener('popstate', e => {
    const depth = e.state?.depth ?? 0;
    if (depth === navDepth) return;
    // Browser forward: there's nothing ahead to show, so undo it.
    if (depth > navDepth) { history.back(); return; }
    // Mid-hold, switching screens would drop the press; put the entry back.
    if ($('hold-overlay').classList.contains('showing')) {
      history.pushState({ depth: navDepth }, '');
      return;
    }
    const levels = navDepth - depth;
    navDepth = depth;
    for (let i = 0; i < levels; i++) exitScreen();
  });
}

function goToLobby() {
  detachFirebaseListeners();
  stopTeamPolling();
  state.room = null;
  state.roomTeam = null;
  state.team = null;
  state.teamName = '';
  state.stamps = [];
  hideMenu();
  setEntryMode('screen-lobby', 'join');
  disableWakeLock();
  disconnectDb(); // free the live connection; the lobby polls over HTTPS
  const saved = localStorage.getItem(ROOM_KEY);
  if (saved) $('join-code').value = saved;
  renderTeamList();
  startLobbyPolling();
  showScreen('screen-lobby');
}

// Small clipboard glyph for the copy button inside a badge
const COPY_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
  + '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/>'
  + '<path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" fill="none" stroke="currentColor" stroke-width="1.5"/>'
  + '</svg>';
const COPIED_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
  + '<path d="M3 8.5l3.2 3.2L13 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
  + '</svg>';

function updateBadge(name, code, badgeId = 'room-badge') {
  const badge = $(badgeId);
  const safeCode = escapeHtml(code);
  const copyBtn = `<button type="button" class="badge-copy" data-code="${safeCode}" title="Copy code" aria-label="Copy code">${COPY_ICON}</button>`;
  badge.innerHTML = name
    ? `<span class="badge-name">${escapeHtml(name)}</span><span class="badge-code">${safeCode}</span>${copyBtn}`
    : `${safeCode}${copyBtn}`;
}

// Copy a badge's code to the clipboard and flash a check mark on the button.
function copyBadgeCode(btn) {
  const code = btn.dataset.code;
  const done = () => {
    btn.innerHTML = COPIED_ICON;
    btn.classList.add('copied');
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.innerHTML = COPY_ICON;
      btn.classList.remove('copied');
    }, 1200);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(code).then(done).catch(() => legacyCopy(code) && done());
  } else if (legacyCopy(code)) {
    done();
  }
}

// Fallback for browsers without the async clipboard API (or non-secure origins)
function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

function updateRoomBadge() {
  updateBadge(state.roomName, state.room);
}

function goToTimer(code, name = '', team = null) {
  connectDb();
  stopLobbyPolling();
  stopTeamPolling();
  state.room = code;
  state.roomName = name;
  state.roomTeam = team;
  state.roomWatch = null; // filled in by the meta listener
  localStorage.setItem(ROOM_KEY, code);
  updateRoomBadge();
  $('deleted-banner').classList.add('hidden');
  applySplitsEnabled(false); // until the room's meta listener says otherwise
  applyResultsHidden(false);
  // Team rooms are private already; hiding results only means something for
  // rooms listed in the public lobby.
  $('menu-hide').classList.toggle('hidden', !!team);
  hideMenu();
  enableWakeLock();
  showScreen('screen-timer');
  subscribeToRoom(code);
  syncHistory();
}

// Leaving a room returns to wherever it was entered from: its team's room
// list, the team page an open room was joined from, or the public lobby.
function exitRoom() {
  if (state.roomTeam) goToTeam(state.roomTeam, state.team === state.roomTeam ? state.teamName : '');
  else if (state.team) goToTeam(state.team, state.teamName);
  else goToLobby();
}

// ── Firebase listeners ─────────────────────────────────────────────────────

function detachFirebaseListeners() {
  if (!state.room) return;
  db.ref(`rooms/${state.room}/stamps`).off();
  db.ref(`rooms/${state.room}/meta/deleted`).off();
  db.ref(`rooms/${state.room}/meta/splitsEnabled`).off();
  db.ref(`rooms/${state.room}/meta/resultsHidden`).off();
  db.ref(`rooms/${state.room}/meta/watchId`).off();
  db.ref(`rooms/${state.room}/roster`).off();
}

function subscribeToRoom(code) {
  state.stamps = [];
  state.roster = [];
  applyRoster();

  db.ref(`rooms/${code}/stamps`).on('value', snap => {
    const stamps = [];
    snap.forEach(child => { stamps.push({ _key: child.key, ...child.val() }); });
    stamps.sort((a, b) => a.epoch_ms - b.epoch_ms);
    state.stamps = stamps;
    render();
    renderActiveRacers();
    refreshSuggestions();
  });

  db.ref(`rooms/${code}/meta/deleted`).on('value', snap => {
    if (snap.val() === true) showDeletedBanner();
  });

  db.ref(`rooms/${code}/meta/splitsEnabled`).on('value', snap => {
    applySplitsEnabled(snap.val() === true);
  });

  db.ref(`rooms/${code}/meta/resultsHidden`).on('value', snap => {
    applyResultsHidden(snap.val() === true);
  });

  // The open room's public id: where its lobby entry and spectator copy live.
  db.ref(`rooms/${code}/meta/watchId`).on('value', snap => {
    state.roomWatch = snap.val();
  });

  db.ref(`rooms/${code}/roster`).on('value', snap => {
    const names = Object.values(snap.val() || {}).filter(v => typeof v === 'string' && v.trim());
    names.sort(byName); // matchRoster relies on this order
    state.roster = names;
    applyRoster();
  });
}

// The flag only controls whether the SPLIT button renders — stamps already
// recorded stay visible everywhere no matter what it says.
function applySplitsEnabled(enabled) {
  state.splitsEnabled = enabled;
  // Scoped to the button row: the hold overlay also carries a type class
  // ('split') after a press, and a bare .split query would match it first.
  document.querySelector('.buttons .split').classList.toggle('hidden', !enabled);
  $('menu-split').setAttribute('aria-checked', String(enabled));
}

function toggleSplits() {
  if (!state.room) return;
  db.ref(`rooms/${state.room}/meta/splitsEnabled`).set(!state.splitsEnabled).catch(notSaved('The split timer change'));
  hideMenu();
}

// Hiding results locks the room from the outside: the lobby entry goes grey
// and unclickable, and the database stops serving the spectator copy. People
// who have the 4-character code can still join as operators.
function applyResultsHidden(hidden) {
  state.resultsHidden = hidden;
  $('menu-hide').setAttribute('aria-checked', String(hidden));
}

function toggleResultsHidden() {
  if (!state.room) return;
  const hidden = !state.resultsHidden;
  // Atomic write so the room and the lobby index can't diverge
  db.ref().update({
    [`rooms/${state.room}/meta/resultsHidden`]: hidden,
    ...maybe(state.roomWatch && `roomIndex/${state.roomWatch}/resultsHidden`, hidden),
  }).catch(notSaved('The hide results change'));
  hideMenu();
}

// ── Room index (lobby list) ────────────────────────────────────────────────
// roomIndex is keyed by each open room's public id (meta.watchId), never its
// code: watchCode links the two where only the database rules can read it.

// The lobby list is fetched over plain HTTPS on an interval instead of a live
// listener, so people browsing the lobby never hold a Firebase connection.
let lobbyPollTimer = null;

const IDLE_CUTOFF_MS = 3 * 24 * 60 * 60 * 1000;

function fetchRoomList() {
  // Skip while the Rooms tab isn't showing; switching to it fetches at once.
  if (document.hidden || $('lobby-rooms').classList.contains('hidden')) return;
  // Idle rooms (no stamp, edit or creation within the cutoff) drop off the
  // lobby; the data stays and joining by code still works. The database does
  // the cutting (indexed on lastActivityAt, which creation sets too), so the
  // download is only the rooms in use, however many rooms ever existed.
  const idleSince = Date.now() - IDLE_CUTOFF_MS;
  fetch(`${firebaseConfig.databaseURL}/roomIndex.json?orderBy=%22lastActivityAt%22&startAt=${idleSince}`)
    .then(r => r.json())
    .then(data => {
      const rooms = Object.entries(data || {})
        .filter(([, r]) => r && !r.deleted)
        .map(([watch, r]) => ({ watch, ...r }));
      rooms.sort((a, b) => b.createdAt - a.createdAt);
      renderRoomList(rooms);
    })
    .catch(() => {}); // keep showing the last list if a poll fails
}

// The lobby has a Rooms tab (open rooms) and a Teams tab. The last tab used is
// remembered; a first visit opens Teams if this device already knows a team.
const LOBBY_TAB_KEY = 'ttt_lobby_tab';

const LOBBY_TABS = ['rooms', 'teams'];

// `animate` slides the incoming panel in from the side it sits on, so the
// switch reads as moving between two pages laid side by side.
function setLobbyTab(tab, animate = false) {
  const current = LOBBY_TABS.find(t => !$(`lobby-${t}`).classList.contains('hidden'));
  LOBBY_TABS.forEach(t => {
    $(`tab-${t}`).setAttribute('aria-selected', String(t === tab));
    $(`lobby-${t}`).classList.toggle('hidden', t !== tab);
  });
  localStorage.setItem(LOBBY_TAB_KEY, tab);
  if (current && current !== tab) setEntryMode('screen-lobby', 'join');
  if (lobbyPollTimer) pollLobby();
  if (animate && current && current !== tab) {
    const panel = $(`lobby-${tab}`);
    const cls = LOBBY_TABS.indexOf(tab) > LOBBY_TABS.indexOf(current) ? 'slide-from-right' : 'slide-from-left';
    panel.classList.remove('slide-from-right', 'slide-from-left');
    void panel.offsetWidth; // restart the animation if it's still running
    panel.classList.add(cls);
  }
}

// Swipe left/right anywhere on the lobby to switch tabs. Only a clearly
// horizontal, quick flick counts, so vertical scrolling and taps are left
// alone; swipes starting in a text field are ignored (cursor dragging).
function bindLobbySwipe() {
  let start = null;
  const lobby = $('screen-lobby');
  lobby.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || e.target.closest('input')) { start = null; return; }
    const t = e.touches[0];
    start = { x: t.clientX, y: t.clientY, time: Date.now() };
  }, { passive: true });
  lobby.addEventListener('touchend', e => {
    if (!start) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    const quick = Date.now() - start.time < 600;
    start = null;
    if (!quick || Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    const current = LOBBY_TABS.find(t => !$(`lobby-${t}`).classList.contains('hidden'));
    const next = LOBBY_TABS[LOBBY_TABS.indexOf(current) + (dx < 0 ? 1 : -1)];
    if (next) setLobbyTab(next, true);
  }, { passive: true });
}

function initialLobbyTab() {
  const saved = localStorage.getItem(LOBBY_TAB_KEY);
  if (saved === 'rooms' || saved === 'teams') return saved;
  return getKnownTeams().length ? 'teams' : 'rooms';
}

// Each fetch skips itself unless its tab is showing.
function pollLobby() {
  fetchRoomList();
  fetchTeamIndex();
}

function startLobbyPolling() {
  stopLobbyPolling();
  pollLobby();
  lobbyPollTimer = setInterval(pollLobby, 20000);
}

function stopLobbyPolling() {
  clearInterval(lobbyPollTimer);
  lobbyPollTimer = null;
}

function renderRoomList(rooms) {
  const el = $('room-list');
  if (!el) return;
  if (!rooms.length) {
    el.innerHTML = '<p class="no-rooms">No active rooms yet.</p>';
    return;
  }
  el.innerHTML = rooms.map(r => r.resultsHidden ? `
    <button type="button" class="room-list-item room-list-locked" disabled>
      <span class="room-list-name">${escapeHtml(r.name)}</span>
      <span class="room-list-view">Hidden</span>
    </button>
  ` : `
    <button type="button" class="room-list-item" data-watch="${escapeHtml(r.watch)}" data-name="${escapeHtml(r.name)}">
      <span class="room-list-name">${escapeHtml(r.name)}</span>
      <span class="room-list-view">Results ›</span>
    </button>
  `).join('');
}

// ── Join / Create toggle ───────────────────────────────────────────────────

// The lobby and the team page each show one entry field at a time: a code
// field in Join mode, a name field in Create mode. Join is the default, so
// creating is always a deliberate tap on the text link under the field.
function setEntryMode(screenId, mode, focus = false) {
  const screen = $(screenId);
  screen.dataset.entry = mode;
  if (focus) {
    const input = [...screen.querySelectorAll(`.entry-${mode} input`)].find(i => i.offsetParent !== null);
    input?.focus();
  }
}

// Before creating, look the typed name up as a code. This is an exact
// lookup, not a guess: a real name is simply never found. If it is a live
// room or team, offer to join it instead. Resolves true to go ahead.
function confirmNameIsNotACode(name) {
  const code = name.toUpperCase();
  if (!/^[A-Z0-9]+$/.test(code)) return Promise.resolve(true);
  const lookups = [];
  if (code.length === ROOM_CODE_LEN || code.length === TEAM_ROOM_CODE_LEN) lookups.push(['room', `rooms/${code}/meta`]);
  if (code.length === TEAM_CODE_LEN) lookups.push(['team', `teams/${code}/meta`]);
  if (!lookups.length) return Promise.resolve(true);
  return Promise.all(lookups.map(([kind, path]) =>
    fetch(`${firebaseConfig.databaseURL}/${path}.json`)
      .then(r => r.json())
      .then(meta => (meta && !meta.deleted ? { kind, meta } : null))
      .catch(() => null)))
    .then(found => {
      const hit = found.find(Boolean);
      if (!hit) return true;
      const label = `${hit.kind} "${hit.meta.name || code}"`;
      if (confirm(`"${code}" is the code of the ${label}.\n\nOK creates a new ${hit.kind} named "${name}" anyway.\nCancel joins the ${label} instead.`)) return true;
      if (hit.kind === 'team') {
        clearTeamCodeHint();
        $('team-code').value = code;
        enterTeamFromInput();
      } else {
        $('join-code').value = code;
        joinRoomFromInput('join-code');
      }
      return false;
    });
}

// ── Room actions ───────────────────────────────────────────────────────────

function createRoom() {
  const name = $('room-name').value.trim();
  if (!name) {
    alert('Please give the room a name first.');
    $('room-name').focus();
    return;
  }
  confirmNameIsNotACode(name).then(ok => { if (ok) createRoomNamed(name); });
}

function createRoomNamed(name) {
  connectDb();
  const code = generateCode();
  db.ref(`rooms/${code}/meta`).get()
    .then(snap => {
      if (snap.exists()) { createRoomNamed(name); return; } // code already taken — roll a new one
      const createdAt = syncedNow();
      const entry = { name, createdAt, deleted: false };
      const watchId = db.ref('watch').push().key; // public id; the code stays secret
      // Single atomic write so the room, its secret link and the lobby entry
      // can't diverge
      return db.ref().update({
        [`rooms/${code}/meta`]: { ...entry, watchId },
        [`watchCode/${watchId}`]: code,
        // lastActivityAt from the start: the lobby query only sees entries with it
        [`roomIndex/${watchId}`]: { ...entry, lastActivityAt: SERVER_NOW },
      }).then(() => goToTimer(code, name));
    })
    .catch(err => { releaseDb(); alert('Could not create room: ' + err.message); });
}

// ── Wrong-code jail ────────────────────────────────────────────────────────

// Every code field shares one counter of codes that matched nothing. Each
// miss gets the next message; the fifth locks code entry for five minutes.
// The count clears five minutes after the first miss, or on a right code.
// Kept in localStorage so reloading the page doesn't get anyone out early.
const WRONG_CODE_KEY = 'ttt_wrong_codes';
const WRONG_CODE_WINDOW_MS = 5 * 60 * 1000;
const WRONG_CODE_MESSAGES = [
  "It's ok. You'll get it next time",
  "You're not that old",
  'You could try CTRLC + CTRLV',
  'One shot. One opportunity. To see everything you ever wanted',
  'Jail. 5 minutes',
];

function readWrongCodes() {
  try {
    const v = JSON.parse(localStorage.getItem(WRONG_CODE_KEY));
    if (v && Date.now() - v.since < WRONG_CODE_WINDOW_MS) return v;
  } catch (_) { /* unreadable: start over */ }
  return { count: 0, since: 0 };
}

// While locked out, the message to show instead of looking the code up.
function jailMessage() {
  const { count, since } = readWrongCodes();
  if (count < WRONG_CODE_MESSAGES.length) return null;
  const mins = Math.max(1, Math.ceil((since + WRONG_CODE_WINDOW_MS - Date.now()) / 60000));
  return `Jail. ${mins} minute${mins === 1 ? '' : 's'} left`;
}

function wrongCode(reason) {
  const prev = readWrongCodes();
  const count = prev.count + 1;
  // The window starts at the first miss; the fifth restarts it so jail
  // always lasts the full five minutes.
  const since = prev.count === 0 || count === WRONG_CODE_MESSAGES.length ? Date.now() : prev.since;
  try { localStorage.setItem(WRONG_CODE_KEY, JSON.stringify({ count, since })); } catch (_) {}
  alert(`${reason}\n\n${WRONG_CODE_MESSAGES[count - 1]}`);
}

function rightCode() {
  try { localStorage.removeItem(WRONG_CODE_KEY); } catch (_) {}
}

// Used by the lobby's Rooms tab and the team page, each with its own field.
function joinRoomFromInput(inputId = 'join-code') {
  const raw = $(inputId).value.trim().toUpperCase();
  const jailed = jailMessage();
  if (jailed) { alert(jailed); return; }
  // 4 for open rooms, 8 for a team room whose code a teammate passed along
  if (raw.length !== ROOM_CODE_LEN && raw.length !== TEAM_ROOM_CODE_LEN) {
    alert(`Please enter a ${ROOM_CODE_LEN}-character room code.`);
    return;
  }
  // Looked up over plain HTTPS: the live connection (one of the free plan's
  // 100) only opens once the code is right and goToTimer enters the room.
  const base = firebaseConfig.databaseURL;
  fetch(`${base}/rooms/${raw}/meta.json`)
    .then(r => r.json())
    .then(meta => {
      if (!meta) {
        // Fallback: trust a saved code we've been in before
        if (localStorage.getItem(ROOM_KEY) === raw) { goToTimer(raw); return; }
        wrongCode(`Room "${raw}" not found.`);
        return;
      }
      if (meta.deleted) { alert(`Room "${raw}" has been deleted.`); return; }
      rightCode();
      const { name = '', team = null } = meta;
      if (!team) { goToTimer(raw, name); return; }
      // A team room joined by code: pick up the team's name for the badge,
      // and adopt the team so leaving the room lands on its room list.
      return fetch(`${base}/teams/${team}/meta/name.json`).then(r => r.json()).then(teamName => {
        state.team = team;
        state.teamName = teamName || '';
        goToTimer(raw, name, team);
      });
    })
    .catch(() => {
      // Network error — allow re-joining a previously saved room
      if (localStorage.getItem(ROOM_KEY) === raw) { goToTimer(raw); return; }
      alert('Cannot connect. Check your connection and try again.');
    });
}

// ── Menu ───────────────────────────────────────────────────────────────────

// The timer and team screens each have a menu; only one screen is visible at
// a time, so closing every menu is always safe.
function toggleMenu(e) {
  e.currentTarget.closest('.menu-wrapper').classList.toggle('is-open');
}

function hideMenu() {
  document.querySelectorAll('.menu-wrapper').forEach(w => w.classList.remove('is-open'));
  $('rename-section').classList.add('hidden');
  $('team-rename-section').classList.add('hidden');
}

function toggleRenameField() {
  const section = $('rename-section');
  const isHidden = section.classList.toggle('hidden');
  if (!isHidden) {
    const input = $('rename-input');
    input.value = state.roomName;
    input.focus();
    input.select();
  }
}

function saveRoomName() {
  const name = $('rename-input').value.trim();
  if (!name || !state.room) return;
  state.roomName = name;
  db.ref().update({
    [`rooms/${state.room}/meta/name`]: name,
    ...maybe(indexPath() && `${indexPath()}/name`, name),
  }).catch(notSaved('The new room name'));
  updateRoomBadge();
  hideMenu();
}

function leaveRoom() {
  hideMenu();
  localStorage.removeItem(ROOM_KEY);
  goBack();
}

function deleteRoom() {
  hideMenu();
  const code = state.room;
  if (!confirm(`Delete room "${code}"?\n\nThe room will close for everyone in it.`)) return;

  // Soft delete: mark the room deleted (atomically, in both places) but keep
  // the data, so an accidental delete never destroys recorded times.
  db.ref().update({
    [`rooms/${code}/meta/deleted`]: true,
    ...maybe(indexPath() && `${indexPath()}/deleted`, true),
  }).catch(err => alert('Could not delete room: ' + err.message));

  localStorage.removeItem(ROOM_KEY);
  showDeletedBanner();
  // Only if nobody backed out of the deleted room in the meantime
  setTimeout(() => { if (state.room === code) goBack(); }, 6000);
}

// ── Teams ──────────────────────────────────────────────────────────────────
// A team is a private group of rooms. The database rules only let a client
// read `teams/<code>` when it asks for that exact code, and team rooms never
// enter the public roomIndex, so knowing the team code is what grants access.
// The team screen polls over HTTPS like the lobby, holding no live connection.

let teamPollTimer = null;

// Every team this device has entered, most recent first, as
// [{ code, name, indexId }]. Lives only in this browser: these are the teams
// the lobby can open with one tap, without asking for the code.
const TEAMS_KEY = 'ttt_teams';

function getKnownTeams() {
  try {
    const list = JSON.parse(localStorage.getItem(TEAMS_KEY) || '[]');
    return Array.isArray(list) ? list.filter(t => t && typeof t.code === 'string') : [];
  } catch { return []; }
}

// Move the team to the front, keeping what's already known for anything not given.
function rememberTeam(code, name, indexId) {
  const known = getKnownTeams();
  const prev = known.find(t => t.code === code);
  const entry = { code, name: name || prev?.name || '', indexId: indexId || prev?.indexId || null };
  localStorage.setItem(TEAMS_KEY, JSON.stringify([entry, ...known.filter(t => t.code !== code)]));
}

function forgetTeam(code) {
  localStorage.setItem(TEAMS_KEY, JSON.stringify(getKnownTeams().filter(t => t.code !== code)));
}

// ── All teams (public names) ───────────────────────────────────────────────
// teamIndex/<id> holds each team's public name under a random id, never its
// code, so listing every team reveals nothing that opens one. A team links to
// its entry through meta.indexId. Teams this device knows open directly; any
// other asks for its code, which is checked against the team tapped.

let teamIndex = []; // last fetched [{ id, name }], kept while polls fail
let pendingTeam = null; // { id, name } tapped in the list, awaiting its code

function fetchTeamIndex() {
  if (document.hidden || $('lobby-teams').classList.contains('hidden')) return;
  fetch(`${firebaseConfig.databaseURL}/teamIndex.json`)
    .then(r => r.json())
    .then(data => {
      teamIndex = Object.entries(data || {})
        .filter(([, t]) => t && !t.deleted && t.name)
        .map(([id, t]) => ({ id, name: t.name }));
      renderTeamList();
    })
    .catch(() => {});
}

// This device's teams first (most recent first), then every other team by name.
function renderTeamList() {
  const known = getKnownTeams();
  const knownIds = new Set(known.map(t => t.indexId).filter(Boolean));
  const others = teamIndex
    .filter(t => !knownIds.has(t.id))
    .sort((a, b) => byName(a.name, b.name));
  if (!known.length && !others.length) {
    $('team-list').innerHTML = '<p class="no-rooms">No teams yet.</p>';
    return;
  }
  $('team-list').innerHTML = known.map(t => `
    <button type="button" class="room-list-item" data-code="${escapeHtml(t.code)}" data-name="${escapeHtml(t.name)}">
      <span class="room-list-name">${escapeHtml(t.name || t.code)}</span>
      <span class="room-list-view">Open ›</span>
    </button>
  `).join('') + others.map(t => `
    <button type="button" class="room-list-item" data-index-id="${escapeHtml(t.id)}" data-name="${escapeHtml(t.name)}">
      <span class="room-list-name">${escapeHtml(t.name)}</span>
      <span class="room-list-view team-list-locked">Code ›</span>
    </button>
  `).join('');
}

// A team that isn't on this device: point the code field at it.
function askTeamCode(id, name) {
  pendingTeam = { id, name };
  setEntryMode('screen-lobby', 'join');
  $('team-code-hint').textContent = `Enter the code for ${name}`;
  $('team-code-hint').classList.remove('hidden');
  $('team-code').value = '';
  $('screen-lobby').scrollTo({ top: 0, behavior: 'smooth' });
  $('team-code').focus();
}

function clearTeamCodeHint() {
  pendingTeam = null;
  $('team-code-hint').classList.add('hidden');
}

// Give a team made before the public list existed its entry. The transaction
// claims meta.indexId once, so two devices opening it together can't both add one.
function ensureTeamIndexed(code, meta) {
  if (meta.indexId || meta.deleted || !meta.name) return;
  connectDb();
  const id = db.ref('teamIndex').push().key;
  db.ref(`teams/${code}/meta/indexId`).transaction(cur => cur || id)
    .then(({ snapshot }) => {
      if (snapshot.val() !== id) return;
      return db.ref(`teamIndex/${id}`).set({ name: meta.name, createdAt: meta.createdAt || syncedNow(), deleted: false });
    })
    .then(() => {
      if (code === state.team) state.teamIndexId = state.teamIndexId || id;
      rememberTeam(code, meta.name, id);
    })
    .catch(() => {}) // retried on the next visit
    .finally(releaseDb);
}

function goToTeam(code, name = '') {
  detachFirebaseListeners();
  state.room = null;
  state.roomTeam = null;
  state.stamps = [];
  state.team = code;
  state.teamName = name;
  state.teamIndexId = null; // filled in by the first poll
  rememberTeam(code, name);
  hideMenu();
  disableWakeLock();
  disconnectDb();
  stopLobbyPolling();
  updateBadge(name, code, 'team-badge');
  $('team-room-name').value = '';
  $('team-room-code').value = '';
  setEntryMode('screen-team', 'join');
  startTeamPolling();
  showScreen('screen-team');
  syncHistory();
}

function createTeam() {
  const name = $('team-name').value.trim();
  if (!name) {
    alert('Please give the team a name first.');
    $('team-name').focus();
    return;
  }
  confirmNameIsNotACode(name).then(ok => { if (ok) createTeamNamed(name); });
}

function createTeamNamed(name) {
  connectDb();
  const code = generateCode(TEAM_CODE_LEN);
  db.ref(`teams/${code}/meta`).get()
    .then(snap => {
      if (snap.exists()) { createTeamNamed(name); return; } // code already taken — roll a new one
      const createdAt = syncedNow();
      const indexId = db.ref('teamIndex').push().key;
      // One atomic write: the private team and its public name entry
      return db.ref().update({
        [`teams/${code}/meta`]: { name, createdAt, deleted: false, indexId },
        [`teamIndex/${indexId}`]: { name, createdAt, deleted: false },
      })
        .then(() => {
          // Reset the form so the lobby doesn't still show it after leaving
          $('team-name').value = '';
          goToTeam(code, name);
        });
    })
    .catch(err => { releaseDb(); alert('Could not create team: ' + err.message); });
}

function enterTeamFromInput() {
  const raw = $('team-code').value.trim().toUpperCase();
  const jailed = jailMessage();
  if (jailed) { alert(jailed); return; }
  if (raw.length !== TEAM_CODE_LEN) { alert(`Please enter a ${TEAM_CODE_LEN}-character team code.`); return; }
  fetch(`${firebaseConfig.databaseURL}/teams/${raw}/meta.json`)
    .then(r => r.json())
    .then(meta => {
      if (!meta) { wrongCode(`Team "${raw}" not found.`); return; }
      if (meta.deleted) { alert(`Team "${raw}" has been deleted.`); return; }
      if (pendingTeam && meta.indexId && meta.indexId !== pendingTeam.id) {
        wrongCode(`That code isn't for ${pendingTeam.name}.`);
        return;
      }
      rightCode();
      clearTeamCodeHint();
      $('team-code').value = '';
      rememberTeam(raw, meta.name || '', meta.indexId);
      goToTeam(raw, meta.name || '');
    })
    .catch(() => alert('Cannot connect. Check your connection and try again.'));
}

function fetchTeam() {
  if (!state.team || document.hidden) return;
  const code = state.team;
  fetch(`${firebaseConfig.databaseURL}/teams/${code}.json`)
    .then(r => r.json())
    .then(data => {
      if (code !== state.team) return; // left the screen mid-fetch
      if (!data || !data.meta || data.meta.deleted) {
        alert('This team no longer exists.');
        leaveTeam();
        return;
      }
      if (data.meta.name && data.meta.name !== state.teamName) {
        state.teamName = data.meta.name;
        updateBadge(state.teamName, code, 'team-badge');
      }
      if (data.meta.indexId) state.teamIndexId = data.meta.indexId;
      rememberTeam(code, state.teamName, data.meta.indexId);
      ensureTeamIndexed(code, data.meta);
      // Every room the team has ever used stays listed (no idle cutoff), most
      // recently active first, so old results stay a tap away.
      const rooms = Object.entries(data.rooms || {})
        .filter(([, r]) => r && !r.deleted)
        .map(([roomCode, r]) => ({ code: roomCode, ...r, activeAt: Math.max(r.createdAt || 0, r.lastActivityAt || 0) }));
      rooms.sort((a, b) => b.activeAt - a.activeAt);
      renderTeamRoomList(rooms);
    })
    .catch(() => {}); // keep showing the last list if a poll fails
}

function startTeamPolling() {
  stopTeamPolling();
  fetchTeam();
  teamPollTimer = setInterval(fetchTeam, 20000);
}

function stopTeamPolling() {
  clearInterval(teamPollTimer);
  teamPollTimer = null;
}

// Like the lobby's live rooms: tapping a room watches its results. Timing in
// one goes through the code field, so nobody starts stamping by mis-tap.
function renderTeamRoomList(rooms) {
  const el = $('team-room-list');
  if (!rooms.length) {
    el.innerHTML = '<p class="no-rooms">No rooms yet.</p>';
    return;
  }
  el.innerHTML = rooms.map(r => `
    <button type="button" class="room-list-item" data-code="${escapeHtml(r.code)}" data-name="${escapeHtml(r.name)}">
      <span class="room-list-name">${escapeHtml(r.name)}</span>
      <span class="room-list-view">Results ›</span>
    </button>
  `).join('');
}

function createTeamRoom() {
  const name = $('team-room-name').value.trim();
  if (!name) {
    alert('Please give the room a name first.');
    $('team-room-name').focus();
    return;
  }
  const team = state.team;
  confirmNameIsNotACode(name).then(ok => {
    if (ok && team === state.team) createTeamRoomNamed(name, team);
  });
}

function createTeamRoomNamed(name, team) {
  connectDb();
  const code = generateCode(TEAM_ROOM_CODE_LEN);
  db.ref(`rooms/${code}/meta`).get()
    .then(snap => {
      if (snap.exists()) { createTeamRoomNamed(name, team); return; } // code already taken — roll a new one
      const createdAt = syncedNow();
      // One atomic write: the room itself (tagged with its team) and the
      // team's own index entry, so neither can exist without the other.
      return db.ref().update({
        [`rooms/${code}/meta`]: { name, createdAt, deleted: false, team },
        [`teams/${team}/rooms/${code}`]: { name, createdAt, deleted: false },
      }).then(() => goToTimer(code, name, team));
    })
    .catch(err => { releaseDb(); alert('Could not create room: ' + err.message); });
}

function toggleTeamRenameField() {
  const section = $('team-rename-section');
  const isHidden = section.classList.toggle('hidden');
  if (!isHidden) {
    const input = $('team-rename-input');
    input.value = state.teamName;
    input.focus();
    input.select();
  }
}

function saveTeamName() {
  const name = $('team-rename-input').value.trim();
  if (!name || !state.team) return;
  state.teamName = name;
  rememberTeam(state.team, name);
  connectDb();
  db.ref().update({
    [`teams/${state.team}/meta/name`]: name,
    ...(state.teamIndexId ? { [`teamIndex/${state.teamIndexId}/name`]: name } : {}),
  })
    .catch(err => alert('Could not rename team: ' + err.message))
    .finally(releaseDb);
  updateBadge(name, state.team, 'team-badge');
  hideMenu();
}

// Forget the team on this device and go back to the lobby.
function leaveTeam() {
  hideMenu();
  forgetTeam(state.team);
  goBack();
}

function deleteTeam() {
  hideMenu();
  const code = state.team;
  if (!confirm(`Delete team "${state.teamName || code}"?\n\nIts rooms will no longer be reachable from the team code.`)) return;
  // Soft delete, like rooms: the data stays, only the entry point closes.
  // Wait for the write before leaving, since leaving closes the connection.
  connectDb();
  db.ref().update({
    [`teams/${code}/meta/deleted`]: true,
    ...(state.teamIndexId ? { [`teamIndex/${state.teamIndexId}/deleted`]: true } : {}),
  })
    .then(() => leaveTeam())
    .catch(err => { disconnectDb(); alert('Could not delete team: ' + err.message); });
}

// ── Deleted banner ─────────────────────────────────────────────────────────

function showDeletedBanner() {
  $('deleted-banner').classList.remove('hidden');
  hideMenu();
}

// ── Stamp logging ──────────────────────────────────────────────────────────

function logStamp(type) {
  if (!state.room) return;
  const rec = {
    type,
    epoch_ms: syncedNow(),
    athlete: $('athlete').value.trim(),
    operator: $('operator').value.trim(),
    note: $('note').value.trim()
  };
  const key = db.ref(`rooms/${state.room}/stamps`).push().key;
  // One atomic write: the stamp, the lobby index's activity marker (keeps the
  // room from being filtered out as idle), and for open rooms the spectators'
  // copy, which holds names and times only.
  db.ref().update({
    [`rooms/${state.room}/stamps/${key}`]: rec,
    ...maybe(indexPath() && `${indexPath()}/lastActivityAt`, SERVER_NOW),
    ...maybe(state.roomWatch && `watch/${state.roomWatch}/stamps/${key}`, { type, epoch_ms: rec.epoch_ms, athlete: rec.athlete }),
  }).catch(() => {
    // Refused by the database: keep the time on screen so it can be noted by
    // hand. (Offline writes don't land here; they wait and sync later.)
    showLastStamp(rec, true);
    if (navigator.vibrate) navigator.vibrate([120, 80, 120, 80, 120]);
  });
  showLastStamp(rec);
  if (navigator.vibrate) navigator.vibrate(35);
}

// The strip under the stamp buttons; red with "Not saved" when refused.
function showLastStamp(rec, failed = false) {
  const el = $('last');
  el.dataset.type = failed ? 'failed' : rec.type.toLowerCase();
  if (failed) el.setAttribute('role', 'alert');
  else el.removeAttribute('role');
  el.innerHTML =
    `<span class="last-time">${stampTime(rec.epoch_ms)}</span><span class="last-athlete"><span class="last-type">${failed ? 'Not saved · ' : ''}${rec.type}</span>${escapeHtml(rec.athlete) || '—'}</span>`;
}

// For refused writes other than stamps, which can simply be retried.
const notSaved = what => err => alert(`${what} was not saved.\n\n${err.message}`);

// ── Active racers ───────────────────────────────────────────────────────────

function renderActiveRacers() {
  const el = $('active-racers');
  if (!el) return;

  // stamps are already sorted by epoch_ms ascending, so last write wins.
  // Key by normalized name so "214 " and "214" are the same racer. Splits
  // are ignored: a racer stays on course until a FINISH, period.
  const lastByKey = new Map();
  state.stamps.forEach(s => {
    if (s.type !== 'START' && s.type !== 'FINISH') return;
    const key = normAthlete(s.athlete);
    if (!key) return;
    lastByKey.set(key, { display: (s.athlete || '').trim(), type: s.type });
  });

  const active = [...lastByKey.values()]
    .filter(e => e.type === 'START')
    .map(e => e.display);

  if (!active.length) {
    el.classList.add('hidden');
    return;
  }

  el.classList.remove('hidden');
  el.innerHTML = '<span class="live-dot"></span>' +
    active.map(a => `<span class="active-racer-name" data-athlete="${escapeHtml(a)}">${escapeHtml(a)}</span>`).join(' · ');
  el.querySelectorAll('.active-racer-name').forEach(span => {
    span.onclick = () => {
      $('athlete').value = span.dataset.athlete;
    };
  });
}

// ── Render ─────────────────────────────────────────────────────────────────

function render() {
  const tbody = $('rows');
  if (!tbody) return;
  // Athletes who have a start, for flagging finishes that can't be paired.
  const startedKeys = new Set();
  state.stamps.forEach(s => { if (s.type === 'START') startedKeys.add(normAthlete(s.athlete)); });
  // Splits outside their athlete's start–finish window get the same flag.
  const splitUnmatched = new Set();
  getSplits(state.stamps).forEach(sp => { if (sp.unmatched) splitUnmatched.add(sp._key); });
  tbody.innerHTML = '';
  state.stamps.slice().reverse().forEach((r, i) => {
    const n = state.stamps.length - i;
    const unmatched =
      (r.type === 'FINISH' && !startedKeys.has(normAthlete(r.athlete))) ||
      (r.type === 'SPLIT' && splitUnmatched.has(r._key));
    const flagTitle = r.type === 'SPLIT' ? 'No matching start, or after the finish' : 'No matching start';
    const tr = document.createElement('tr');
    tr.className = 'row-clickable' + (unmatched ? ' row-unmatched' : '');
    tr.onclick = () => openEditSheet(r._key);
    tr.innerHTML = `
      <td>${n}${r.editedAt ? '<span class="edited-dot"></span>' : ''}</td>
      <td>${escapeHtml(r.type)}${unmatched ? `<span class="unmatched-dot" title="${flagTitle}"></span>` : ''}</td>
      <td class="cell-athlete">${escapeHtml(r.athlete)}</td>
      <td>${stampTime(r.epoch_ms)}</td>
      <td class="cell-date">${stampDate(r.epoch_ms)}</td>
      <td>${escapeHtml(r.operator)}</td>
      <td>${escapeHtml(r.note)}</td>`;
    tbody.appendChild(tr);
  });
}

// ── Athlete suggestions ────────────────────────────────────────────────────
// Custom suggestion dropdown shared by the timer's athlete field and the edit
// sheet's (a native <datalist> stacks with the browser's own autofill popup and
// behaves inconsistently). With a roster loaded it lists roster names whose
// start matches what's typed (the whole roster when the field is blank), each
// tagged with race status. Athletes on course who were typed ad hoc, outside
// the roster, are still offered by substring so a finish station never loses
// them. Typing a name that isn't in the roster adds a row to append it.
const SUGGEST_FIELDS = [['athlete', 'athlete-suggest'], ['edit-athlete', 'edit-athlete-suggest']];
const SUGGEST_MAX = 50;

function hideSuggest(box) {
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
}

function refreshSuggestions() {
  SUGGEST_FIELDS.forEach(([inputId, boxId]) => renderSuggestions($(inputId), $(boxId)));
}

function suggestBadge(entry) {
  if (!entry) return '';
  if (entry.finished) return '<span class="suggest-badge finished">finished</span>';
  if (entry.started) return '<span class="suggest-badge oncourse">on course</span>';
  return '';
}

function renderSuggestions(input, box) {
  if (!box || !input) return;
  if (document.activeElement !== input) return hideSuggest(box);
  const typed = input.value.trim();
  const q = normAthlete(typed);
  if (!q && !state.roster.length) return hideSuggest(box);

  const index = getAthleteIndex(state.stamps);
  const rosterKeys = new Set(state.roster.map(normAthlete));
  const items = matchRoster(state.roster, q)
    .map(name => ({ display: name, entry: index.get(normAthlete(name)) }));
  [...index.values()]
    .filter(e => e.started && !e.finished && !rosterKeys.has(e.key) && e.key.includes(q))
    .sort((a, b) => byName(a.display, b.display))
    .forEach(e => items.push({ display: e.display, entry: e }));

  // Only offer to add once a roster exists, so rooms that never import one
  // keep the plain on-course dropdown they had before.
  const canAdd = !!q && state.roster.length > 0 && !rosterKeys.has(q);
  const exact = items.some(it => normAthlete(it.display) === q);
  // Nothing to offer, or the field already holds the one name we'd show.
  if (!items.length && !canAdd) return hideSuggest(box);
  if (exact && items.length === 1 && !canAdd) return hideSuggest(box);

  // Drawing every match is the slow part with a big list, and nobody scrolls
  // past a few dozen names: show the first ones and ask to keep typing.
  let html = items.slice(0, SUGGEST_MAX)
    .map(it => `<button type="button" class="suggest-item" data-name="${escapeHtml(it.display)}">` +
               `<span>${escapeHtml(it.display)}</span>${suggestBadge(it.entry)}</button>`)
    .join('');
  const more = items.length - SUGGEST_MAX;
  if (more > 0) html += `<div class="suggest-more">${more} more · keep typing to narrow</div>`;
  if (canAdd) {
    html += `<button type="button" class="suggest-item suggest-add" data-name="${escapeHtml(typed)}">` +
            `+ Add "${escapeHtml(typed)}" to list</button>`;
  }
  box.innerHTML = html;
  box.classList.remove('hidden');
}

function bindSuggestField(inputId, boxId) {
  const input = $(inputId);
  const box = $(boxId);
  if (!input || !box) return;
  input.addEventListener('input', () => renderSuggestions(input, box));
  input.addEventListener('focus', () => renderSuggestions(input, box));
  input.addEventListener('blur', () => setTimeout(() => hideSuggest(box), 100));
  box.addEventListener('pointerdown', e => {
    const item = e.target.closest('.suggest-item');
    if (!item) return;
    e.preventDefault(); // keep focus; avoid a blur race hiding the list first
    const name = item.dataset.name;
    if (item.classList.contains('suggest-add')) addToRoster(name);
    input.value = name;
    hideSuggest(box);
  });
}

// ── Roster (imported athlete list) ─────────────────────────────────────────
// Names live under rooms/CODE/roster keyed by their normalized form, so every
// station in the room sees the same list and re-importing the same sheet is a
// no-op. Stamping never touches the roster: only Import and the Add row do.

function applyRoster() {
  const n = state.roster.length;
  $('menu-roster').textContent = n ? `Import Athletes (${n})` : 'Import Athletes';
  $('menu-clear-roster').classList.toggle('hidden', !n);
  refreshSuggestions();
  updateRosterPreview();
}

function addToRoster(name) {
  const display = (name || '').trim();
  if (!state.room || !display) return;
  db.ref(`rooms/${state.room}/roster/${rosterKey(display)}`).set(display).catch(notSaved(`"${display}"`));
}

function openRosterSheet() {
  hideMenu();
  $('roster-text').value = '';
  $('roster-file').value = '';
  updateRosterPreview();
  $('roster-overlay').classList.remove('hidden');
  $('roster-sheet').classList.remove('hidden');
  bindKeyboardTracking();
}

function closeRosterSheet() {
  $('roster-overlay').classList.add('hidden');
  $('roster-sheet').classList.add('hidden');
  unbindKeyboardTracking();
}

// Parsed names from the textarea, split into all of them and the ones the
// room doesn't have yet.
function pendingRosterNames() {
  const names = parseNames($('roster-text').value);
  const existing = new Set(state.roster.map(normAthlete));
  return { names, fresh: names.filter(n => !existing.has(normAthlete(n))) };
}

function updateRosterPreview() {
  const sheet = $('roster-sheet');
  if (!sheet || sheet.classList.contains('hidden')) return;
  const { names, fresh } = pendingRosterNames();
  const el = $('roster-preview');
  if (!names.length) {
    el.textContent = $('roster-text').value.trim() ? 'No names found' : '';
  } else {
    const dup = names.length - fresh.length;
    el.textContent = `${names.length} name${names.length === 1 ? '' : 's'}` +
      (dup ? ` · ${dup} already in list` : '');
  }
  $('roster-import').disabled = !fresh.length;
}

function loadRosterFile(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    $('roster-text').value = String(reader.result || '');
    updateRosterPreview();
  };
  reader.readAsText(file);
}

function importRoster() {
  if (!state.room) return;
  const { fresh } = pendingRosterNames();
  if (!fresh.length) return;
  // One multi-path write so the list lands atomically on every station.
  const updates = {};
  fresh.forEach(n => { updates[`rooms/${state.room}/roster/${rosterKey(n)}`] = n; });
  db.ref().update(updates).catch(notSaved('The athlete list'));
  closeRosterSheet();
}

function clearRoster() {
  hideMenu();
  if (!state.room || !state.roster.length) return;
  const n = state.roster.length;
  if (!confirm(`Remove all ${n} name${n === 1 ? '' : 's'} from this room's athlete list?`)) return;
  db.ref(`rooms/${state.room}/roster`).set(null).catch(notSaved('Clearing the athlete list'));
}

// ── Athlete lookup ─────────────────────────────────────────────────────────

function openLookup() {
  hideMenu();
  $('lookup-input').value = '';
  $('lookup-result').innerHTML = '';
  renderLookupOptions();
  $('lookup-overlay').classList.remove('hidden');
  $('lookup-sheet').classList.remove('hidden');
  bindKeyboardTracking();
}

function closeLookup() {
  $('lookup-overlay').classList.add('hidden');
  $('lookup-sheet').classList.add('hidden');
  unbindKeyboardTracking();
}

// Filter the finished-athlete list by what's typed; show an exact match's result.
function renderLookupOptions() {
  const q = $('lookup-input').value.trim().toLowerCase();
  const opts = $('lookup-options');
  const result = $('lookup-result');
  const finished = getFinishedAthletes(state.stamps);
  if (!finished.length) {
    opts.innerHTML = '<p class="lookup-empty">No athlete has both a start and a finish yet.</p>';
    result.innerHTML = '';
    return;
  }
  // Fastest first, ranked before filtering so a match keeps its overall place.
  const ranked = [...finished]
    .sort((a, b) => a.elapsedMs - b.elapsedMs)
    .map((f, i) => ({ ...f, rank: i + 1 }));
  const matches = q ? ranked.filter(f => f.athlete.toLowerCase().includes(q)) : ranked;
  opts.innerHTML = matches.length
    ? matches.map(f =>
        `<button type="button" class="lookup-option" data-athlete="${escapeHtml(f.athlete)}">` +
        `<span class="lookup-option-rank">${f.rank}</span>` +
        `<span class="lookup-option-name">${escapeHtml(f.athlete)}</span>` +
        `<span class="lookup-option-time">${formatElapsed(f.elapsedMs)}</span></button>`
      ).join('')
    : '<p class="lookup-empty">No match.</p>';
  const exact = finished.find(f => f.athlete.toLowerCase() === q);
  if (matches.length === 1) showLookupResult(matches[0].athlete);
  else if (exact) showLookupResult(exact.athlete);
  else result.innerHTML = '';
}

function selectLookupAthlete(name) {
  $('lookup-input').value = name;
  $('lookup-options').innerHTML = '';
  $('lookup-input').blur();
  showLookupResult(name);
}

function showLookupResult(athlete) {
  const el = $('lookup-result');
  const f = getFinishedAthletes(state.stamps).find(x => x.athlete === athlete);
  if (!f) { el.innerHTML = ''; return; }
  const parts = [];
  if (f.multiStart) parts.push('starts');
  if (f.multiFinish) parts.push('finishes');
  const warn = parts.length
    ? `<p class="lookup-warn">Multiple ${parts.join(' & ')} recorded — using the earliest start and the first finish after it.</p>`
    : '';
  // Every split for this athlete, in time order, labelled by its checkpoint
  // (the operator/station field). Elapsed is from the start; a split with no
  // usable start falls back to its wall-clock time. Flagged splits keep the
  // same red treatment as the stamps table.
  const splitRows = getSplits(state.stamps)
    .filter(sp => normAthlete(sp.athlete) === normAthlete(athlete))
    .map(sp => {
      const label = sp.checkpoint || 'Split';
      const value = sp.elapsedMs !== null ? formatElapsed(sp.elapsedMs) : formatStamp(new Date(sp.splitMs));
      return `<span class="lookup-split${sp.unmatched ? ' lookup-split-flagged' : ''}">${escapeHtml(label)}</span>` +
             `<strong class="${sp.unmatched ? 'lookup-split-flagged' : ''}">${value}</strong>`;
    }).join('');
  el.innerHTML = `
    <div class="lookup-elapsed">${formatElapsed(f.elapsedMs)}</div>
    <div class="lookup-detail">
      <span>Start</span><strong>${formatStamp(new Date(f.startMs))}</strong>
      ${splitRows}
      <span>Finish</span><strong>${formatStamp(new Date(f.finishMs))}</strong>
    </div>
    ${warn}
  `;
}

// ── Spectate (read-only results, polled over HTTPS) ───────────────────────

let spectatePollTimer = null;
let spectateBusy = false; // a poll is still in flight: skip ticks, don't stack them
let spectateLast = null;  // { key, data } from the last download of results

// `key` is an open room's public id (watch = true) or a team room's code.
function enterSpectate(key, name, watch = false) {
  state.spectateCode = key;
  state.spectateWatch = watch;
  stopLobbyPolling();
  stopTeamPolling(); // state.team stays set so ✕ returns to the team screen
  updateSpectateBadge(name || 'Live results');
  $('spectate-updated').textContent = 'Loading…';
  $('spectate-content').innerHTML = '';
  spectateLast = null;
  showScreen('screen-spectate');
  fetchSpectate();
  clearInterval(spectatePollTimer);
  spectatePollTimer = setInterval(fetchSpectate, 1000);
  syncHistory();
}

function leaveSpectate() {
  goBack();
}

function exitSpectate() {
  state.spectateCode = null;
  state.spectateWatch = false;
  spectateLast = null;
  clearInterval(spectatePollTimer);
  spectatePollTimer = null;
  if (state.team) goToTeam(state.team, state.teamName);
  else goToLobby();
}

// Spectators only see the room name — never the join code, so someone
// watching results can't use it to enter the room as an operator.
function updateSpectateBadge(name) {
  $('spectate-badge').innerHTML = escapeHtml(name);
}

// Every second, read only the room's small summary (about 100 bytes): its
// lobby entry, or for a team room the team's entry for it. Every stamp, edit,
// rename, hide or delete changes that summary, and only then are the results
// downloaded again. So new finishes show within a second at almost no cost.
function fetchSpectate() {
  if (!state.spectateCode || document.hidden || spectateBusy) return;
  const code = state.spectateCode;
  const watch = state.spectateWatch;
  const base = firebaseConfig.databaseURL;
  const summaryUrl = watch ? `${base}/roomIndex/${code}.json` : `${base}/teams/${state.team}/rooms/${code}.json`;
  spectateBusy = true;
  fetch(summaryUrl)
    .then(r => r.json())
    .then(summary => {
      const key = JSON.stringify(summary);
      if (spectateLast?.key === key) return null; // nothing new since last time
      // Open rooms: names and times from the public copy, skipped while hidden
      // (the database would refuse it anyway). Team rooms: the room by code,
      // which team members already have.
      const results = watch
        ? (summary && !summary.deleted && !summary.resultsHidden
            ? fetch(`${base}/watch/${code}/stamps.json`).then(r => (r.ok ? r.json() : null)).then(stamps => ({ meta: summary, stamps }))
            : Promise.resolve({ meta: summary, stamps: null }))
        : fetch(`${base}/rooms/${code}.json`).then(r => r.json());
      return results.then(data => ({ key, data }));
    })
    .then(fresh => {
      if (code !== state.spectateCode) return; // left the screen mid-fetch
      if (fresh) {
        spectateLast = fresh;
        renderSpectate(fresh.data, code);
      }
      $('spectate-updated').textContent =
        `Updated ${formatStamp(new Date()).slice(0, 8)} · refreshes automatically`;
    })
    .catch(() => {
      if (code !== state.spectateCode) return;
      $('spectate-updated').textContent = 'Offline — retrying…';
    })
    .finally(() => { spectateBusy = false; });
}

function renderSpectate(data, code) {
  const content = $('spectate-content');
  if (!data || !data.meta || data.meta.deleted) {
    content.innerHTML = '<p class="spectate-empty">This room is no longer available.</p>';
    return;
  }
  updateSpectateBadge(data.meta.name || 'Live results');
  // Also covers spectators already on this screen when the room flips hidden.
  if (data.meta.resultsHidden) {
    content.innerHTML = '<p class="spectate-empty">Results for this room are hidden.</p>';
    return;
  }

  const list = Object.values(data.stamps || {})
    .filter(s => s && typeof s.epoch_ms === 'number')
    .sort((a, b) => a.epoch_ms - b.epoch_ms);

  const results = getFinishedAthletes(list).sort((a, b) => a.elapsedMs - b.elapsedMs);
  const onCourse = [...getAthleteIndex(list).values()]
    .filter(e => e.started && !e.finished)
    .sort((a, b) => (a.startMs || 0) - (b.startMs || 0));

  const resultRows = results.map((f, i) => `
    <div class="spectate-row">
      <span class="spectate-rank">${i + 1}</span>
      <span class="spectate-name">${escapeHtml(f.athlete)}</span>
      <span class="spectate-time">${formatElapsed(f.elapsedMs)}</span>
    </div>`).join('');

  const onCourseRows = onCourse.map(e => `
    <div class="spectate-row oncourse">
      <span class="spectate-rank"><span class="live-dot"></span></span>
      <span class="spectate-name">${escapeHtml(e.display)}</span>
      <span class="spectate-time oncourse-time" data-start="${e.startMs}">—</span>
    </div>`).join('');

  content.innerHTML = `
    <div class="spectate-section-title">On course</div>
    ${onCourse.length ? onCourseRows : '<p class="spectate-empty">Nobody is on course right now.</p>'}
    <div class="spectate-section-title">Results</div>
    ${results.length ? resultRows : '<p class="spectate-empty">No finished athletes yet.</p>'}
  `;
}

// ── Edit sheet ─────────────────────────────────────────────────────────────

function openEditSheet(key) {
  const stamp = state.stamps.find(s => s._key === key);
  if (!stamp) return;
  state.editingKey = key;
  $('edit-sheet-title').textContent = `${stamp.type} · ${stampTime(stamp.epoch_ms)}`;
  $('edit-athlete').value = stamp.athlete || '';
  $('edit-operator').value = stamp.operator || '';
  $('edit-note').value = stamp.note || '';
  // What the stamp said before its first edit; the database never lets it change.
  const o = stamp.original;
  const was = o && [['Athlete', o.athlete], ['Operator', o.operator], ['Note', o.note]]
    .filter(([, v]) => v).map(([label, v]) => `${label}: ${v}`).join(' · ');
  $('edit-original').textContent = o ? `Before the first edit: ${was || 'all fields empty'}` : '';
  $('edit-original').classList.toggle('hidden', !o);
  $('edit-overlay').classList.remove('hidden');
  $('edit-sheet').classList.remove('hidden');
  bindKeyboardTracking();
  $('edit-note').focus();
}

function closeEditSheet() {
  state.editingKey = null;
  hideSuggest($('edit-athlete-suggest'));
  $('edit-overlay').classList.add('hidden');
  $('edit-sheet').classList.add('hidden');
  unbindKeyboardTracking();
}

// Lift the edit sheet above the on-screen keyboard. On mobile (notably iOS
// Safari) the keyboard overlays the viewport instead of resizing it, so a
// `bottom: 0` fixed element ends up hidden behind it. The VisualViewport API
// reports the un-obscured area; translate the sheet up by the covered height.
function updateSheetForKeyboard() {
  const vv = window.visualViewport;
  const sheet = document.querySelector('.edit-sheet:not(.hidden)');
  if (!vv || !sheet) return;
  const keyboardHeight = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
  sheet.style.transform = keyboardHeight ? `translateY(-${keyboardHeight}px)` : '';
}

function bindKeyboardTracking() {
  if (!window.visualViewport) return;
  window.visualViewport.addEventListener('resize', updateSheetForKeyboard);
  window.visualViewport.addEventListener('scroll', updateSheetForKeyboard);
}

function unbindKeyboardTracking() {
  document.querySelectorAll('.edit-sheet').forEach(s => { s.style.transform = ''; });
  if (!window.visualViewport) return;
  window.visualViewport.removeEventListener('resize', updateSheetForKeyboard);
  window.visualViewport.removeEventListener('scroll', updateSheetForKeyboard);
}

const EDITABLE = ['athlete', 'operator', 'note'];

function saveEdit() {
  const key = state.editingKey;
  const stamp = state.stamps.find(s => s._key === key);
  if (!stamp || !state.room) return;
  const edit = {
    athlete:  $('edit-athlete').value.trim(),
    operator: $('edit-operator').value.trim(),
    note:     $('edit-note').value.trim(),
  };
  const editedAt = syncedNow();
  const path = `rooms/${state.room}/stamps/${key}`;
  // The first real change also stores the values it replaces, once; the rules
  // refuse any change to a recorded field without that original in place.
  const changed = EDITABLE.some(f => typeof stamp[f] === 'string' && stamp[f] !== edit[f]);
  const original = Object.fromEntries(EDITABLE.filter(f => typeof stamp[f] === 'string').map(f => [f, stamp[f]]));
  db.ref().update({
    ...Object.fromEntries(EDITABLE.map(f => [`${path}/${f}`, edit[f]])),
    [`${path}/editedAt`]: editedAt,
    ...maybe(changed && !stamp.original && `${path}/original`, original),
    ...maybe(state.roomWatch && `watch/${state.roomWatch}/stamps/${key}`, { type: stamp.type, epoch_ms: stamp.epoch_ms, athlete: edit.athlete }),
  }).catch(notSaved('The edit'));
  if (indexPath()) db.ref(`${indexPath()}/lastActivityAt`).set(SERVER_NOW).catch(() => {}); // lobby ordering only
  closeEditSheet();
}

// ── Init ───────────────────────────────────────────────────────────────────

function init() {
  disconnectDb(); // no live connection until someone joins a room as operator
  bindHistory();
  tick();
  startLobbyPolling();
  const saved = localStorage.getItem(ROOM_KEY);
  if (saved) $('join-code').value = saved;
  // Always start in the lobby; a device's teams are listed first on the
  // Teams tab, which opens by default once it has any.
  renderTeamList();
  setLobbyTab(initialLobbyTab());
  showScreen('screen-lobby');

  if (isInAppBrowser()) $('inapp-banner').classList.remove('hidden');
  $('inapp-close').addEventListener('click', () => $('inapp-banner').classList.add('hidden'));

  // Copy buttons live inside badges that are re-rendered, so delegate
  document.addEventListener('click', e => {
    const btn = e.target.closest('.badge-copy');
    if (btn) copyBadgeCode(btn);
  });

  // Lobby
  $('btn-create').addEventListener('click', createRoom);
  document.querySelectorAll('.entry-link').forEach(btn =>
    btn.addEventListener('click', () => setEntryMode(btn.closest('.screen').id, btn.dataset.entry, true)));
  $('btn-join').addEventListener('click', () => joinRoomFromInput());
  $('btn-team-join').addEventListener('click', enterTeamFromInput);
  $('btn-team-create').addEventListener('click', createTeam);
  document.querySelectorAll('.lobby-tab').forEach(tab =>
    tab.addEventListener('click', () => setLobbyTab(tab.dataset.tab, true)));
  bindLobbySwipe();

  // Tap a live room to watch its results (read-only)
  $('room-list').addEventListener('click', e => {
    const item = e.target.closest('.room-list-item');
    if (item) enterSpectate(item.dataset.watch, item.dataset.name || '', true);
  });

  // Lobby: tap one of this device's teams to open it
  // Teams tab: open a team this device knows, or ask for another team's code
  $('team-list').addEventListener('click', e => {
    const item = e.target.closest('.room-list-item');
    if (!item) return;
    if (item.dataset.code) goToTeam(item.dataset.code, item.dataset.name || '');
    else askTeamCode(item.dataset.indexId, item.dataset.name || '');
  });

  // Team screen: tap a room to watch its results (read-only), as in the lobby
  $('team-room-list').addEventListener('click', e => {
    const item = e.target.closest('.room-list-item');
    if (item) enterSpectate(item.dataset.code, item.dataset.name || '');
  });
  $('btn-team-room-create').addEventListener('click', createTeamRoom);
  $('btn-team-room-join').addEventListener('click', () => joinRoomFromInput('team-room-code'));
  $('team-menu-btn').addEventListener('click', toggleMenu);
  $('team-menu-close').addEventListener('click', hideMenu);
  $('team-menu-rename').addEventListener('click', toggleTeamRenameField);
  $('team-rename-save').addEventListener('click', saveTeamName);
  $('team-menu-leave').addEventListener('click', leaveTeam);
  $('team-menu-delete').addEventListener('click', deleteTeam);

  // Spectate
  $('spectate-back').addEventListener('click', leaveSpectate);

  // Menu
  $('menu-btn').addEventListener('click', toggleMenu);
  $('menu-close').addEventListener('click', hideMenu);
  $('menu-lookup').addEventListener('click', openLookup);
  $('menu-roster').addEventListener('click', openRosterSheet);
  $('menu-clear-roster').addEventListener('click', clearRoster);
  $('menu-csv').addEventListener('click', downloadCSV);
  $('menu-split').addEventListener('click', toggleSplits);
  $('menu-hide').addEventListener('click', toggleResultsHidden);
  $('menu-rename').addEventListener('click', toggleRenameField);
  $('rename-save').addEventListener('click', saveRoomName);
  $('menu-leave').addEventListener('click', leaveRoom);
  $('menu-delete').addEventListener('click', deleteRoom);

  // Deleted-room banner
  $('deleted-export').addEventListener('click', downloadCSV);
  $('deleted-lobby').addEventListener('click', goBack);

  // Edit sheet
  $('edit-overlay').addEventListener('click', closeEditSheet);
  $('edit-close').addEventListener('click', closeEditSheet);
  $('edit-cancel').addEventListener('click', closeEditSheet);
  $('edit-save').addEventListener('click', saveEdit);

  // Roster import sheet
  $('roster-overlay').addEventListener('click', closeRosterSheet);
  $('roster-close').addEventListener('click', closeRosterSheet);
  $('roster-cancel').addEventListener('click', closeRosterSheet);
  $('roster-import').addEventListener('click', importRoster);
  $('roster-text').addEventListener('input', updateRosterPreview);
  $('roster-file').addEventListener('change', loadRosterFile);

  // ✕ inside a field: clear it and keep typing there
  document.addEventListener('pointerdown', e => {
    // keep focus (and the mobile keyboard) on the field
    if (e.target.closest('.input-clear')) e.preventDefault();
  });
  document.addEventListener('click', e => {
    const btn = e.target.closest('.input-clear');
    if (!btn) return;
    const input = btn.parentElement.querySelector('input');
    input.value = '';
    input.dispatchEvent(new Event('input'));
    input.focus();
  });

  // Operator is set once per session: after it's typed, the field folds into a
  // chip in the header and gives the table its space back.
  const operator = $('operator');
  const showOperatorChip = () => {
    const v = operator.value.trim();
    if (!v) return;
    $('operator-chip').textContent = v;
    $('operator-chip').classList.remove('hidden');
    $('operator-field').classList.add('hidden');
  };
  // blur, not change: leaving the field untouched must fold it too
  operator.addEventListener('blur', showOperatorChip);
  operator.addEventListener('keydown', e => { if (e.key === 'Enter') operator.blur(); });
  $('operator-chip').addEventListener('click', () => {
    $('operator-chip').classList.add('hidden');
    $('operator-field').classList.remove('hidden');
    operator.focus();
  });

  // Lookup sheet
  $('lookup-overlay').addEventListener('click', closeLookup);
  $('lookup-close').addEventListener('click', closeLookup);
  $('lookup-input').addEventListener('input', renderLookupOptions);

  // Refresh polled data as soon as the tab becomes visible again
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (state.spectateCode) fetchSpectate();
    else if (teamPollTimer) fetchTeam();
    else if (lobbyPollTimer) pollLobby();
  });

  // Close menus on outside click
  document.addEventListener('click', e => {
    if (!e.target.closest('.menu-wrapper')) hideMenu();
  });

  // Allow pressing Enter to join / enter a team
  $('join-code').addEventListener('keydown', e => {
    if (e.key === 'Enter') joinRoomFromInput();
  });
  $('team-room-code').addEventListener('keydown', e => {
    if (e.key === 'Enter') joinRoomFromInput('team-room-code');
  });
  $('team-code').addEventListener('keydown', e => {
    if (e.key === 'Enter') enterTeamFromInput();
  });

  // Allow pressing Enter in a name field to create
  [['room-name', createRoom], ['team-name', createTeam], ['team-room-name', createTeamRoom]]
    .forEach(([id, create]) => $(id).addEventListener('keydown', e => {
      if (e.key === 'Enter') create();
    }));

  // Allow pressing Enter to save renames
  $('rename-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') saveRoomName();
  });
  $('team-rename-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') saveTeamName();
  });

  // Athlete suggestion dropdowns (timer field and edit sheet field)
  SUGGEST_FIELDS.forEach(([inputId, boxId]) => bindSuggestField(inputId, boxId));

  // Lookup: pick a filtered athlete (delegated so it survives re-renders)
  $('lookup-options').addEventListener('click', e => {
    const btn = e.target.closest('.lookup-option');
    if (btn) selectLookupAthlete(btn.dataset.athlete);
  });

  // Stamp buttons: fire on release, primary pointer only, no context menu
  [['start', 'START'], ['finish', 'FINISH'], ['split', 'SPLIT']].forEach(([cls, type]) => {
    const btn = document.querySelector(`.${cls}`);
    btn.addEventListener('pointerdown',  e => {
      if (!e.isPrimary || btn.disabled) return;
      // Capture so the gesture stays bound to the button even if the finger
      // slides off it — release anywhere on screen still records the time.
      try { btn.setPointerCapture(e.pointerId); } catch {}
      btn.classList.add('is-pressed');
      showHold(type);
    });
    btn.addEventListener('pointermove',  e => { if (e.isPrimary) updateHoldCancel(e.clientY); });
    btn.addEventListener('pointerup',    e => {
      btn.classList.remove('is-pressed');
      const cancelled = holdCancelActive;
      hideHold();
      if (e.isPrimary && e.button === 0 && !btn.disabled && !cancelled) logStamp(type);
    });
    btn.addEventListener('pointercancel',() => { btn.classList.remove('is-pressed'); hideHold(); });
    btn.addEventListener('contextmenu',  e => e.preventDefault());
  });
}

init();
