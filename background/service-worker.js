// ─────────────────────────────────────────────
//  X List Monitor — Background Service Worker
// ─────────────────────────────────────────────
// All state lives in chrome.storage.local.
// Service workers are ephemeral — no global vars for state.

const ALARM_NAME = 'x-list-refresh-tick';
const ALARM_PERIOD_MINUTES = 3;
const GROUP_NAME = 'X-pro';
const BADGE_COLOR = '#E0245E'; // Twitter-red

// ── Lifecycle ────────────────────────────────

chrome.runtime.onInstalled.addListener(setupAlarm);
chrome.runtime.onStartup.addListener(setupAlarm);

async function setupAlarm() {
  await chrome.alarms.clear(ALARM_NAME);
  // Fire 5 s after install/startup so the popup shows data quickly,
  // then repeat every ALARM_PERIOD_MINUTES.
  chrome.alarms.create(ALARM_NAME, {
    when: Date.now() + 5_000,
    periodInMinutes: ALARM_PERIOD_MINUTES,
  });
}

// ── Main tick ────────────────────────────────

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  await refreshNextTab();
});

async function refreshNextTab() {
  // 1. Find the X-pro tab group
  const groups = await chrome.tabGroups.query({ title: GROUP_NAME });
  if (!groups.length) {
    await chrome.storage.local.set({ groupMissing: true });
    return;
  }
  await chrome.storage.local.set({ groupMissing: false });
  const groupId = groups[0].id;

  // 2. Get all X tabs in that group
  const allTabs = await chrome.tabs.query({ groupId });
  const xTabs = allTabs.filter(
    (t) => t.url && (t.url.includes('x.com') || t.url.includes('twitter.com'))
  );
  if (!xTabs.length) return;

  // 3. Advance the round-robin pointer
  const { currentTabIndex = 0 } = await chrome.storage.local.get('currentTabIndex');
  const index = currentTabIndex % xTabs.length;
  const tab = xTabs[index];

  await chrome.storage.local.set({ currentTabIndex: index + 1 });

  // 4. Ensure this tab has a slot in tabState
  const { tabState = {} } = await chrome.storage.local.get('tabState');
  if (!tabState[tab.id]) {
    tabState[tab.id] = makeTabEntry(tab);
    await chrome.storage.local.set({ tabState });
  }

  // 5. Reload the tab — content script fires automatically on load
  await chrome.tabs.reload(tab.id);
}

function makeTabEntry(tab) {
  return {
    url: tab.url,
    title: cleanTitle(tab.title),
    lastTweetId: null,
    lastChecked: null,
    hasChanged: false,
  };
}

function cleanTitle(raw = '') {
  // X tab titles look like "AI / X" — strip the suffix
  return raw.replace(/\s*[\/|]\s*(X|Twitter)\s*$/i, '').trim() || raw;
}

// ── Handle tweet ID from content script ──────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action !== 'tweetId') return;

  (async () => {
    const tabId = sender.tab?.id;
    if (tabId == null) { sendResponse({ ok: false }); return; }

    // Only track tabs that are in the X-pro group
    const groups = await chrome.tabGroups.query({ title: GROUP_NAME });
    if (!groups.length) { sendResponse({ ok: false }); return; }

    const tabInfo = await chrome.tabs.get(tabId);
    if (tabInfo.groupId !== groups[0].id) { sendResponse({ ok: false }); return; }

    const { tabState = {} } = await chrome.storage.local.get('tabState');
    const prev = tabState[tabId] ?? makeTabEntry(tabInfo);

    const newId = message.id;   // may be null if page had no tweets yet
    const oldId = prev.lastTweetId;

    // A change is: we had a previous ID, we got a new ID, and they differ
    const changed = !!(oldId && newId && newId !== oldId);

    tabState[tabId] = {
      url: tabInfo.url,
      title: cleanTitle(tabInfo.title),
      lastTweetId: newId ?? oldId, // preserve old if new is null
      lastChecked: Date.now(),
      hasChanged: changed || prev.hasChanged,
    };
    await chrome.storage.local.set({ tabState });

    if (changed) {
      // Per-tab red badge
      await chrome.action.setBadgeText({ text: '●', tabId });
      await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR, tabId });

      // Desktop notification (if user enabled it)
      const { notificationsEnabled = false } = await chrome.storage.local.get(
        'notificationsEnabled'
      );
      if (notificationsEnabled) {
        await sendChangeNotification(tabId, tabState[tabId].title);
      }
    }

    sendResponse({ ok: true });
  })();

  return true; // keep channel open for async sendResponse
});

// ── Auto-clear badge on tab activation ───────

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const { tabState = {} } = await chrome.storage.local.get('tabState');
  if (!tabState[tabId]?.hasChanged) return;

  tabState[tabId].hasChanged = false;
  await chrome.storage.local.set({ tabState });
  await chrome.action.setBadgeText({ text: '', tabId });
});

// ── Notification helper ───────────────────────

async function sendChangeNotification(tabId, listName) {
  const iconUrl = await buildIconDataUrl();
  chrome.notifications.create(`xlm-${tabId}-${Date.now()}`, {
    type: 'basic',
    iconUrl,
    title: 'X List Updated',
    message: `${listName || 'A list'} has new tweets`,
    silent: false,
  });
}

// Build a small 128×128 PNG icon at runtime (no file needed).
// Uses OffscreenCanvas + arrayBuffer — both available in service workers.
async function buildIconDataUrl() {
  const SIZE = 128;
  const canvas = new OffscreenCanvas(SIZE, SIZE);
  const ctx = canvas.getContext('2d');

  // Black circle background
  ctx.fillStyle = '#000000';
  ctx.beginPath();
  ctx.arc(SIZE / 2, SIZE / 2, SIZE / 2, 0, Math.PI * 2);
  ctx.fill();

  // White "X" text
  ctx.fillStyle = '#FFFFFF';
  ctx.font = `bold ${SIZE * 0.6}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('X', SIZE / 2, SIZE / 2 + 2);

  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const buffer = await blob.arrayBuffer();
  const uint8 = new Uint8Array(buffer);

  // Convert to base64 in safe chunks
  let binary = '';
  const CHUNK = 8192;
  for (let i = 0; i < uint8.length; i += CHUNK) {
    binary += String.fromCharCode(...uint8.subarray(i, i + CHUNK));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}
