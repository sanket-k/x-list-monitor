// ─────────────────────────────────────────────
//  X List Monitor — Popup Script
// ─────────────────────────────────────────────
// Reads directly from chrome.storage and chrome.alarms.
// No messaging needed for display — the SW keeps storage fresh.

const GROUP_NAME = 'X-pro';
const ALARM_NAME = 'x-list-refresh-tick';

// ── DOM references ────────────────────────────

const groupSubtitle   = document.getElementById('group-subtitle');
const groupWarning    = document.getElementById('group-warning');
const statusIndicator = document.getElementById('status-indicator');
const tabListEl       = document.getElementById('tab-list');
const emptyStateEl    = document.getElementById('empty-state');
const notifToggle     = document.getElementById('notif-toggle');
const toggleStateText = document.getElementById('toggle-state-text');
const countdownEl     = document.getElementById('countdown');

// ── Initialization ────────────────────────────

(async function init() {
  await renderAll();
  startCountdown();
})();

// ── Render everything ─────────────────────────

async function renderAll() {
  const [storageData, groups] = await Promise.all([
    chrome.storage.local.get(['tabState', 'groupMissing', 'notificationsEnabled']),
    chrome.tabGroups.query({ title: GROUP_NAME }),
  ]);

  const {
    tabState = {},
    groupMissing = false,
    notificationsEnabled = false,
  } = storageData;

  // ── Group status ──

  if (groupMissing || !groups.length) {
    groupWarning.hidden = false;
    statusIndicator.classList.add('inactive');
    tabListEl.innerHTML = '';
    emptyStateEl.hidden = true;
    renderNotifToggle(notificationsEnabled);
    return;
  }

  groupWarning.hidden = true;
  statusIndicator.classList.remove('inactive');

  // ── Gather tabs in the X-pro group ──

  const groupId = groups[0].id;
  const allTabs = await chrome.tabs.query({ groupId });
  const xTabs = allTabs.filter(
    (t) => t.url && (t.url.includes('x.com') || t.url.includes('twitter.com'))
  );

  groupSubtitle.textContent = `X-pro · ${xTabs.length} tab${xTabs.length !== 1 ? 's' : ''}`;

  if (!xTabs.length) {
    emptyStateEl.hidden = false;
    tabListEl.innerHTML = '';
    renderNotifToggle(notificationsEnabled);
    return;
  }

  emptyStateEl.hidden = true;

  // ── Render tab rows ──

  tabListEl.innerHTML = '';
  for (const tab of xTabs) {
    const state = tabState[tab.id];
    const row = buildTabRow(tab, state);
    tabListEl.appendChild(row);
  }

  renderNotifToggle(notificationsEnabled);
}

// ── Build a single tab row ─────────────────────

function buildTabRow(tab, state) {
  const changed    = state?.hasChanged ?? false;
  const lastChecked = state?.lastChecked ?? null;
  const title      = state?.title || cleanTitle(tab.title) || 'Untitled';

  const row = document.createElement('div');
  row.className = `tab-row${changed ? ' has-change' : ''}`;
  row.setAttribute('role', 'button');
  row.setAttribute('tabindex', '0');
  row.setAttribute('aria-label', `${title}${changed ? ', has new tweets' : ''}`);
  row.dataset.tabId = String(tab.id);
  row.dataset.windowId = String(tab.windowId);

  row.innerHTML = `
    <div class="tab-indicator ${changed ? 'changed' : 'unchanged'}"></div>
    <span class="tab-name">${escHtml(title)}</span>
    ${changed ? '<span class="tab-badge">NEW</span>' : ''}
    <span class="tab-time">${timeAgo(lastChecked)}</span>
    <span class="tab-arrow">›</span>
  `;

  row.addEventListener('click', () => activateTab(tab.id, tab.windowId, changed));
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') activateTab(tab.id, tab.windowId, changed);
  });

  return row;
}

// ── Navigate to tab and clear badge ───────────

async function activateTab(tabId, windowId, wasChanged) {
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(windowId, { focused: true });

  // The service worker's onActivated listener will clear the storage flag
  // and badge. We also update the UI immediately for instant feedback.
  if (wasChanged) {
    const row = tabListEl.querySelector(`[data-tab-id="${tabId}"]`);
    if (row) {
      row.classList.remove('has-change');
      const indicator = row.querySelector('.tab-indicator');
      if (indicator) { indicator.className = 'tab-indicator unchanged'; }
      const badge = row.querySelector('.tab-badge');
      if (badge) badge.remove();
    }
  }

  window.close(); // close popup after navigation
}

// ── Notification toggle ───────────────────────

function renderNotifToggle(enabled) {
  notifToggle.setAttribute('aria-checked', String(enabled));
  toggleStateText.textContent = enabled ? 'ON' : 'OFF';
}

notifToggle.addEventListener('click', async () => {
  const { notificationsEnabled = false } = await chrome.storage.local.get(
    'notificationsEnabled'
  );
  const next = !notificationsEnabled;
  await chrome.storage.local.set({ notificationsEnabled: next });
  renderNotifToggle(next);
});

// ── Countdown to next refresh ─────────────────

function startCountdown() {
  updateCountdown();
  setInterval(updateCountdown, 1_000);
}

async function updateCountdown() {
  const alarm = await chrome.alarms.get(ALARM_NAME);
  if (!alarm) { countdownEl.textContent = '—'; return; }

  const remainMs = alarm.scheduledTime - Date.now();
  if (remainMs <= 0) { countdownEl.textContent = 'Refreshing…'; return; }

  const totalSec = Math.ceil(remainMs / 1_000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  countdownEl.textContent = m > 0
    ? `${m}m ${String(s).padStart(2, '0')}s`
    : `${s}s`;
}

// ── Utilities ─────────────────────────────────

function cleanTitle(raw = '') {
  return raw.replace(/\s*[\/|]\s*(X|Twitter)\s*$/i, '').trim() || raw;
}

function timeAgo(ts) {
  if (!ts) return 'Never';
  const diff = Date.now() - ts;
  const sec  = Math.floor(diff / 1_000);
  if (sec < 10)  return 'Just now';
  if (sec < 60)  return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60)  return `${min}m ago`;
  const hr  = Math.floor(min / 60);
  return `${hr}h ago`;
}

function escHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
