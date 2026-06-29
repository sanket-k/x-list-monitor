// ─────────────────────────────────────────────
//  X List Monitor — Popup Script  v3
// ─────────────────────────────────────────────

'use strict';

const ALARM_NAME = 'x-list-tick';

// ── DOM refs ─────────────────────────────────

const subtitleEl    = document.getElementById('subtitle');
const statusDot     = document.getElementById('status-dot');
const tabListEl     = document.getElementById('tab-list');
const emptyStateEl  = document.getElementById('empty-state');
const countdownEl   = document.getElementById('countdown');

// Settings panel
const settingsBtn   = document.getElementById('settings-btn');
const settingsPanel = document.getElementById('settings-panel');
const intervalInput = document.getElementById('interval-input');
const groupInput    = document.getElementById('group-input');
const notifToggle   = document.getElementById('notif-toggle');
const notifText     = document.getElementById('notif-text');
const skipToggle    = document.getElementById('skip-toggle');
const skipText      = document.getElementById('skip-text');

// ── Boot ─────────────────────────────────────

(async function init() {
  await loadSettings();
  await renderTabList();
  startCountdown();
  bindSettingsListeners();
})();

// ── Settings: load & render ───────────────────

async function loadSettings() {
  const {
    intervalMinutes    = 3,
    groupFilter        = '',
    notificationsEnabled = false,
    skipActiveTabs     = true,
  } = await chrome.storage.local.get([
    'intervalMinutes',
    'groupFilter',
    'notificationsEnabled',
    'skipActiveTabs',
  ]);

  intervalInput.value = intervalMinutes;
  groupInput.value    = groupFilter;
  setToggle(notifToggle, notifText,  notificationsEnabled);
  setToggle(skipToggle,  skipText,   skipActiveTabs);
}

// ── Settings: bind all listeners ─────────────

function bindSettingsListeners() {
  // Gear button — toggle settings panel open/close
  settingsBtn.addEventListener('click', () => {
    const isOpen = settingsPanel.classList.toggle('open');
    settingsBtn.setAttribute('aria-expanded', String(isOpen));
    settingsBtn.classList.toggle('active', isOpen);
  });

  // Interval — debounce, validate, save, reschedule
  intervalInput.addEventListener('input', debounce(async () => {
    const raw = parseInt(intervalInput.value, 10);
    const val = Math.max(1, Math.min(60, isNaN(raw) ? 3 : raw));
    if (intervalInput.value !== String(val)) intervalInput.value = val; // clamp display
    await chrome.storage.local.set({ intervalMinutes: val });
    // Tell the SW to reschedule immediately (don't wait for next natural tick)
    chrome.runtime.sendMessage({ action: 'reschedule' }).catch(() => {});
  }, 400));

  // Group filter — debounce, save, re-render list
  groupInput.addEventListener('input', debounce(async () => {
    const val = groupInput.value.trim();
    await chrome.storage.local.set({ groupFilter: val });
    await renderTabList();
  }, 400));

  // Notifications toggle
  notifToggle.addEventListener('click', async () => {
    const { notificationsEnabled = false } =
      await chrome.storage.local.get('notificationsEnabled');
    const next = !notificationsEnabled;
    await chrome.storage.local.set({ notificationsEnabled: next });
    setToggle(notifToggle, notifText, next);
  });

  // Skip-active toggle
  skipToggle.addEventListener('click', async () => {
    const { skipActiveTabs = true } =
      await chrome.storage.local.get('skipActiveTabs');
    const next = !skipActiveTabs;
    await chrome.storage.local.set({ skipActiveTabs: next });
    setToggle(skipToggle, skipText, next);
  });
}

// ── Tab list render ───────────────────────────

async function renderTabList() {
  const { listState = {}, groupFilter = '' } =
    await chrome.storage.local.get(['listState', 'groupFilter']);

  // Query all x.com tabs and filter to those containing a list ID.
  // Covers x.com/i/lists/<id> AND x.com/search?q=list:<id>…
  const xTabs  = await chrome.tabs.query({ url: 'https://x.com/*' });
  const allTabs = xTabs.filter((t) => extractListId(t.url) !== null);
  const activeTabs = await chrome.tabs.query({ active: true });
  const activeIds  = new Set(activeTabs.map((t) => t.id));

  // Apply optional group filter
  let displayTabs = allTabs;
  if (groupFilter) {
    try {
      const groups = await chrome.tabGroups.query({ title: groupFilter });
      if (groups.length) {
        const scoped = allTabs.filter((t) => t.groupId === groups[0].id);
        if (scoped.length) displayTabs = scoped;
      }
    } catch { /* tabGroups API unavailable — show all */ }
  }

  subtitleEl.textContent = displayTabs.length
    ? `${displayTabs.length} list${displayTabs.length !== 1 ? 's' : ''} monitored`
    : 'No lists found';

  statusDot.classList.toggle('inactive', displayTabs.length === 0);

  tabListEl.innerHTML = '';

  if (!displayTabs.length) {
    emptyStateEl.hidden = false;
    return;
  }

  emptyStateEl.hidden = true;

  for (const tab of displayTabs) {
    const listId = extractListId(tab.url);
    const state  = listId ? listState[listId] : null;
    tabListEl.appendChild(buildRow(tab, state, activeIds.has(tab.id)));
  }
}

// ── Tab row ───────────────────────────────────

function buildRow(tab, state, isActive) {
  const changed     = state?.hasChanged ?? false;
  const lastChecked = state?.lastChecked ?? null;
  const listId      = extractListId(tab.url);
  // Fall back to "List <id>" when X returns a generic 'Search' page title
  const rawTitle    = cleanTitle(state?.title || tab.title || '');
  const title       = rawTitle || (listId ? `List \u2026${listId.slice(-6)}` : 'Unknown');

  const row = document.createElement('div');
  row.className = `tab-row${changed ? ' has-change' : ''}${isActive ? ' is-active' : ''}`;
  row.setAttribute('role', 'button');
  row.setAttribute('tabindex', '0');
  row.setAttribute(
    'aria-label',
    `${title}${changed ? ', has new tweets' : ''}${isActive ? ', currently active' : ''}`
  );

  row.innerHTML = `
    <div class="tab-indicator ${changed ? 'changed' : 'unchanged'}"></div>
    <div class="tab-info">
      <span class="tab-name">${escHtml(title)}</span>
      ${isActive ? '<span class="active-pill">ACTIVE</span>' : ''}
    </div>
    ${changed ? '<span class="new-badge">NEW</span>' : ''}
    <span class="tab-time">${timeAgo(lastChecked)}</span>
    <span class="tab-arrow" aria-hidden="true">›</span>
  `;

  const go = () => activateTab(tab.id, tab.windowId);
  row.addEventListener('click', go);
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
  });

  return row;
}

async function activateTab(tabId, windowId) {
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(windowId, { focused: true });
  window.close();
}

// ── Countdown ─────────────────────────────────

function startCountdown() {
  tick();
  setInterval(tick, 1_000);
}

async function tick() {
  const alarm = await chrome.alarms.get(ALARM_NAME);
  if (!alarm) { countdownEl.textContent = '—'; return; }

  const ms = alarm.scheduledTime - Date.now();
  if (ms <= 0) { countdownEl.textContent = 'Refreshing…'; return; }

  const s = Math.ceil(ms / 1_000);
  const m = Math.floor(s / 60);
  countdownEl.textContent = m > 0
    ? `${m}m ${String(s % 60).padStart(2, '0')}s`
    : `${s}s`;
}

// ── Helpers ───────────────────────────────────

function setToggle(btn, textEl, on) {
  btn.setAttribute('aria-checked', String(on));
  textEl.textContent = on ? 'ON' : 'OFF';
}

function extractListId(url) {
  if (!url) return null;

  // Pattern A: x.com/i/lists/123456789
  const nativeListMatch = url.match(/x\.com\/i\/lists?\/(\d+)/i);
  if (nativeListMatch) return nativeListMatch[1];

  // Pattern B: x.com/i/communities/123456789
  const communityMatch = url.match(/x\.com\/i\/communities\/(\d+)/i);
  if (communityMatch) return communityMatch[1];

  // Pattern C: x.com/search?q=list%3A123456789…
  try {
    const q = new URL(url).searchParams.get('q') ?? '';
    const searchMatch = q.match(/\blist:(\d+)/i);
    if (searchMatch) return searchMatch[1];
  } catch {
    const rawMatch = url.match(/[?&]q=[^&]*list(?:%3A|:)(\d+)/i);
    if (rawMatch) return rawMatch[1];
  }

  return null;
}

function cleanTitle(raw = '') {
  return raw
    .replace(/^🔴\s+/, '')
    .replace(/\s*[\/|]\s*(X|Twitter)\s*$/i, '')
    // Strip generic search page titles X returns ("Search", "Latest")
    .replace(/^(Search|Latest|Top|People|Media|Lists)$/i, '')
    .trim();
}

function timeAgo(ts) {
  if (!ts) return 'Never';
  const diff = Date.now() - ts;
  const sec  = Math.floor(diff / 1_000);
  if (sec < 10)  return 'Just now';
  if (sec < 60)  return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60)  return `${min}m ago`;
  return `${Math.floor(min / 60)}h ago`;
}

function escHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
