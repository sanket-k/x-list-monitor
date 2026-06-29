// ─────────────────────────────────────────────
//  X List Monitor — Background Service Worker
//  v3: SPA-safe navigation + error-state recovery
// ─────────────────────────────────────────────
//
//  KEY DESIGN DECISIONS (from code-review):
//
//  1. Re-entrant one-shot alarm instead of periodInMinutes.
//     Chrome clamps periodInMinutes to ≥ 1 min in prod but
//     silently allows sub-minute in dev, so periodic alarms
//     are a hidden footgun. We schedule the next alarm at the
//     END of each tick instead.
//
//  2. State keyed by LIST ID (from URL), not tabId.
//     tabIds are reassigned on every browser restart, which
//     would cause a false-positive storm ("everything changed!")
//     every morning. The list ID from x.com/i/lists/<id> is stable.
//
//  3. document.title prefix for the TAB STRIP indicator.
//     chrome.action.setBadgeText({ tabId }) only shows on the
//     EXTENSION icon, not on the tab strip, and only when that
//     tab is active — useless for monitoring background tabs.
//     We prefix "🔴 " to document.title via the content script
//     so the user sees it in the actual tab strip.
//     The extension icon gets a numeric count badge instead.
//
//  4. Implicit timeout: if no content-script reply arrives
//     before the next alarm tick, pendingListId is still set →
//     we mark lastChecked and move on. No stuck cycles.
//
//  5. Auto-detect all x.com/i/lists/* tabs.
//     Tab groups are per-window and name-sensitive. v1 targets
//     all list tabs; group scoping is an opt-in popup filter.
//
//  6. Skip the currently active tab — avoids a jarring reload
//     while the user is reading a list.
//
//  7. Notify only on the false→true transition to prevent
//     re-pinging on every newer tweet while already flagged.
//     Summary notification collapses multiple lists into one.

'use strict';

const ALARM_NAME       = 'x-list-tick';
const INTERVAL_MINUTES = 3;       // delay between each tab refresh
const BADGE_COLOR      = '#E0245E';

// ── Lifecycle ────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(onStartup);
chrome.runtime.onStartup.addListener(onStartup);

async function onStartup() {
  // Re-entrant pattern: clear then schedule the very first one-shot.
  // Chrome MV3 minimum one-shot delay is 30 s, so we use exactly that.
  await chrome.alarms.clear(ALARM_NAME);
  chrome.alarms.create(ALARM_NAME, { when: Date.now() + 30_000 });

  // Restore 🔴 title prefixes for lists that were changed before restart.
  await reapplyTitleMarks();
}

// ── Alarm: re-entrant one-shot ───────────────────────────────

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;

  await tick();

  // Read interval from storage on every tick so popup changes take effect
  // on the very next cycle — no extension reload required.
  const { intervalMinutes = INTERVAL_MINUTES } =
    await chrome.storage.local.get('intervalMinutes');
  chrome.alarms.create(ALARM_NAME, { delayInMinutes: Math.max(1, intervalMinutes) });
});

async function tick() {
  // ── 1. Handle previous tab timeout ──────────────────────────
  // If the last reloaded tab's content script never replied,
  // pendingListId is still set. Mark it checked and clear it.
  const { pendingListId } = await chrome.storage.local.get('pendingListId');
  if (pendingListId) {
    const { listState = {} } = await chrome.storage.local.get('listState');
    if (listState[pendingListId]) {
      listState[pendingListId].lastChecked = Date.now(); // record that we tried
      await chrome.storage.local.set({ listState });
    }
    await chrome.storage.local.remove('pendingListId');
  }

  // ── 2. Refresh next tab ──────────────────────────────────────
  await refreshNextTab();
}

// ── Tab discovery ────────────────────────────────────────────

async function getMonitoredTabs() {
  // Query ALL x.com tabs, then keep only those that contain a list ID.
  // This covers both URL patterns in the wild:
  //   • x.com/i/lists/<id>          — native X List pages
  //   • x.com/search?q=list:<id>…   — search-filtered list view (user's setup)
  const xTabs = await chrome.tabs.query({ url: 'https://x.com/*' });
  const all   = xTabs.filter((t) => extractListId(t.url) !== null);

  // Optional: filter by a named tab group stored in settings
  const { groupFilter } = await chrome.storage.local.get('groupFilter');
  if (!groupFilter) return all;

  try {
    const groups = await chrome.tabGroups.query({ title: groupFilter });
    if (!groups.length) return all; // group not found → fall back to all
    const gid = groups[0].id;
    const filtered = all.filter((t) => t.groupId === gid);
    return filtered.length ? filtered : all; // safety: don't return empty
  } catch {
    return all; // tabGroups API error → graceful fallback
  }
}

// ── Round-robin refresh ──────────────────────────────────────

async function refreshNextTab() {
  const tabs = await getMonitoredTabs();
  if (!tabs.length) return;

  // Optionally skip tabs the user is actively reading (configurable in settings).
  // IMPORTANT: Only skip if there are OTHER list tabs available to refresh.
  // If all list tabs are active (e.g. single-list setup), fall through and
  // refresh anyway — skipping forever would stall the monitor completely.
  const { skipActiveTabs = true } = await chrome.storage.local.get('skipActiveTabs');
  let eligible = tabs;
  if (skipActiveTabs) {
    const activeTabs = await chrome.tabs.query({ active: true });
    const activeIds  = new Set(activeTabs.map((t) => t.id));
    const nonActive = tabs.filter((t) => !activeIds.has(t.id));
    // Only honour the skip preference if there are background tabs to fall back to
    if (nonActive.length > 0) eligible = nonActive;
    // else: all list tabs are active → fall through and refresh all of them anyway
  }

  // Build stable list IDs from URLs for round-robin ordering
  const { listState: stateForOrder = {} } = await chrome.storage.local.get('listState');
  const allListIds = eligible
    .map((t) => extractListId(t.url))
    .filter(Boolean);

  // Deprioritise persistently-erroring tabs (3+ consecutive null reports).
  // Put healthy tabs first; error tabs form a fallback pool.
  // If ALL tabs are erroring, use all of them so monitoring doesn't stall.
  const MAX_CONSEC_ERRORS = 3;
  const healthyIds = allListIds.filter(
    (id) => (stateForOrder[id]?.consecutiveNulls ?? 0) < MAX_CONSEC_ERRORS
  );
  const listIds = healthyIds.length > 0 ? healthyIds : allListIds;

  // Pick the next list ID after the last one we refreshed
  const { lastRefreshedListId } = await chrome.storage.local.get('lastRefreshedListId');
  const lastIdx = lastRefreshedListId ? listIds.indexOf(lastRefreshedListId) : -1;
  const nextIdx  = (lastIdx + 1) % listIds.length;
  const nextListId = listIds[nextIdx];

  const tab = eligible.find((t) => extractListId(t.url) === nextListId);
  if (!tab) return;

  // Seed state entry if this list has never been seen before
  const { listState = {} } = await chrome.storage.local.get('listState');
  if (!listState[nextListId]) {
    listState[nextListId] = makeListEntry(tab, nextListId);
    await chrome.storage.local.set({ listState });
  }

  // Record what we're about to reload (for timeout detection next tick)
  await chrome.storage.local.set({
    lastRefreshedListId: nextListId,
    pendingListId:       nextListId,
  });

  // Navigate to the same URL instead of a hard reload.
  //
  // WHY: chrome.tabs.reload() sends an HTTP-level reload (like pressing F5).
  // For X's React SPA, this destroys all client-side state and triggers
  // X's server-side rendering path — which often fails with "Something went
  // wrong" because the SPA shell and the SSR state get out of sync.
  //
  // chrome.tabs.update({ url }) instead sends a proper navigation request,
  // which X handles through its client-side router — the same path taken
  // when you click a link inside X. This is far more reliable.
  try {
    await chrome.tabs.update(tab.id, { url: tab.url });
  } catch {
    // Tab was closed between our query and now — clean up and move on
    await chrome.storage.local.remove('pendingListId');
  }
}

// ── Receive tweet ID from content script ─────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // ── Immediately reschedule when popup changes the interval ───
  if (msg.action === 'reschedule') {
    (async () => {
      const { intervalMinutes = INTERVAL_MINUTES } =
        await chrome.storage.local.get('intervalMinutes');
      await chrome.alarms.clear(ALARM_NAME);
      chrome.alarms.create(ALARM_NAME, { delayInMinutes: Math.max(1, intervalMinutes) });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.action !== 'tweetId') return; // not for us

  (async () => {
    const tabId  = sender.tab?.id;
    const tabUrl = sender.tab?.url;
    if (tabId == null) { sendResponse({ ok: false }); return; }

    const listId = extractListId(tabUrl);
    if (!listId) { sendResponse({ ok: false }); return; }

    // Clear the pending-timeout marker for this list
    const { pendingListId } = await chrome.storage.local.get('pendingListId');
    if (pendingListId === listId) {
      await chrome.storage.local.remove('pendingListId');
    }

    const { listState = {} } = await chrome.storage.local.get('listState');
    const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
    const prev    = listState[listId] ?? makeListEntry(tabInfo, listId);

    const newId = msg.id;   // null if page had no tweets (login wall, error, etc.)
    const oldId = prev.lastTweetId;

    // Real change: had a known ID, got a new non-null ID, they differ
    const changed      = !!(oldId && newId && newId !== oldId);
    // Transition: was clean before → now changed (avoids re-notification spam)
    const newlyChanged = changed && !prev.hasChanged;

    // Track consecutive null reports (page errored or had no tweets).
    // After 3 consecutive null reports, the round-robin will deprioritise
    // this tab so a persistently broken list doesn't block all others.
    const consecutiveNulls = newId === null
      ? (prev.consecutiveNulls ?? 0) + 1
      : 0;

    listState[listId] = {
      ...prev,
      tabId,                           // update live tabId for messaging
      title:        cleanTitle(tabInfo?.title ?? prev.title),
      lastTweetId:  newId ?? oldId,    // keep old ID if new is null
      lastChecked:  Date.now(),
      hasChanged:   changed ? true : prev.hasChanged,
      consecutiveNulls,
    };
    await chrome.storage.local.set({ listState });

    if (newlyChanged) {
      // ① Prefix the tab-strip title via the content script
      chrome.tabs.sendMessage(tabId, { action: 'markChanged' }).catch(() => {});

      // ② Update the global numeric badge on the extension icon
      await updateGlobalBadge(listState);

      // ③ Desktop notification (transition-only, summarised)
      const { notificationsEnabled = false } =
        await chrome.storage.local.get('notificationsEnabled');
      if (notificationsEnabled) {
        await sendSummaryNotification(listState);
      }
    }

    sendResponse({ ok: true });
  })();

  return true; // keep message channel open for async sendResponse
});

// ── Auto-clear on tab activation ─────────────────────────────

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const { listState = {} } = await chrome.storage.local.get('listState');

  // Find whichever list this tabId currently belongs to
  const entry = Object.values(listState).find((s) => s.tabId === tabId);
  if (!entry?.hasChanged) return;

  const listId = entry.listId;
  listState[listId].hasChanged = false;
  await chrome.storage.local.set({ listState });

  // Strip 🔴 prefix from document.title via content script
  chrome.tabs.sendMessage(tabId, { action: 'clearMark' }).catch(() => {});

  // Recount and update the global badge
  await updateGlobalBadge(listState);
});

// ── Badge helpers ────────────────────────────────────────────

async function updateGlobalBadge(listState) {
  const count = Object.values(listState).filter((s) => s.hasChanged).length;
  await chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  if (count > 0) {
    await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  }
}

// ── Notification helper ──────────────────────────────────────

async function sendSummaryNotification(listState) {
  const changed = Object.values(listState).filter((s) => s.hasChanged);
  if (!changed.length) return;

  const iconUrl = await buildIconDataUrl();
  const message =
    changed.length === 1
      ? `${changed[0].title || 'A list'} has new tweets`
      : `${changed.map((s) => s.title || 'List').join(', ')} updated`;

  chrome.notifications.create(`xlm-${Date.now()}`, {
    type:    'basic',
    iconUrl,
    title:   'X List Monitor',
    message,
  });
}

// ── On startup: restore title marks ──────────────────────────
// After a browser restart, tabs that were marked 🔴 before shutdown
// will have lost their title prefix (browser resets titles on reload).
// We re-send the markChanged message to each tab that's still hasChanged.

async function reapplyTitleMarks() {
  const { listState = {} } = await chrome.storage.local.get('listState');
  for (const state of Object.values(listState)) {
    if (state.hasChanged && state.tabId) {
      chrome.tabs.sendMessage(state.tabId, { action: 'markChanged' }).catch(() => {});
    }
  }
}

// ── Utilities ────────────────────────────────────────────────

function extractListId(url) {
  if (!url) return null;

  // Pattern A: x.com/i/lists/123456789  (native X List page)
  const nativeListMatch = url.match(/x\.com\/i\/lists?\/(\d+)/i);
  if (nativeListMatch) return nativeListMatch[1];

  // Pattern B: x.com/i/communities/123456789  (X Community feed)
  // Matches the main page and any sub-tab (posts, media, members, …)
  const communityMatch = url.match(/x\.com\/i\/communities\/(\d+)/i);
  if (communityMatch) return communityMatch[1];

  // Pattern C: x.com/search?q=list%3A123456789…  (search-filtered list view)
  // The 'q' param decodes to "list:<id> -filter:replies …"
  try {
    const q = new URL(url).searchParams.get('q') ?? '';
    const searchMatch = q.match(/\blist:(\d+)/i);
    if (searchMatch) return searchMatch[1];
  } catch {
    // URL() failed — try raw regex on the encoded string as fallback
    const rawMatch = url.match(/[?&]q=[^&]*list(?:%3A|:)(\d+)/i);
    if (rawMatch) return rawMatch[1];
  }

  return null;
}

function makeListEntry(tab, listId) {
  return {
    listId,
    tabId:       tab?.id ?? null,
    title:       cleanTitle(tab?.title ?? ''),
    lastTweetId: null,
    lastChecked: null,
    hasChanged:  false,
  };
}

function cleanTitle(raw = '') {
  // Strip "🔴 " prefix (in case it leaked into stored title)
  // Strip " / X" or " | Twitter" suffix that X appends to tab titles
  return raw
    .replace(/^🔴\s+/, '')
    .replace(/\s*[\/|]\s*(X|Twitter)\s*$/i, '')
    .trim() || raw;
}

// ── Notification icon (runtime-generated, no file needed) ────
// OffscreenCanvas + arrayBuffer are both available in service workers.
// FileReader is NOT — hence the manual base64 loop.

async function buildIconDataUrl() {
  const SIZE = 128;
  const canvas = new OffscreenCanvas(SIZE, SIZE);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#000000';
  ctx.beginPath();
  ctx.arc(SIZE / 2, SIZE / 2, SIZE / 2, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle  = '#FFFFFF';
  ctx.font       = `bold ${Math.round(SIZE * 0.6)}px sans-serif`;
  ctx.textAlign  = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('X', SIZE / 2, SIZE / 2 + 2);

  const blob   = await canvas.convertToBlob({ type: 'image/png' });
  const buffer = await blob.arrayBuffer();
  const uint8  = new Uint8Array(buffer);

  let binary = '';
  const CHUNK = 8192;
  for (let i = 0; i < uint8.length; i += CHUNK) {
    binary += String.fromCharCode(...uint8.subarray(i, i + CHUNK));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}
