# X List Monitor

A Brave/Chrome extension that monitors your **X-pro** tab group, refreshes one tab every 3 minutes, and badges any list where new tweets appeared.

---

## Installation (Brave — unpacked extension)

1. Open Brave and go to `brave://extensions`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Select the `x-refresh/` folder (this directory)
5. The extension icon appears in the toolbar — pin it for easy access

---

## How it works

```
Alarm fires every 3 minutes
        ↓
Picks the next tab in the X-pro group (round-robin)
        ↓
chrome.tabs.reload(tabId)
        ↓
Page loads → content script runs automatically
        ↓
Reads first tweet's status ID from the DOM
        ↓
Sends ID to background service worker
        ↓
Same as last time?  → nothing
Different?          → 🔴 badge + optional desktop notification
        ↓
Clicking the tab clears the badge automatically
```

### Cycle time

| Tabs in X-pro | Full cycle (all tabs checked once) |
|---------------|------------------------------------|
| 5             | 15 minutes                         |
| 8             | 24 minutes                         |
| 10            | 30 minutes                         |
| 12            | 36 minutes                         |

---

## File structure

```
x-refresh/
├── manifest.json                  ← MV3, declares permissions
├── background/
│   └── service-worker.js          ← timer, change detection, badges
├── content/
│   └── tweet-reader.js            ← reads first tweet ID per page
└── popup/
    ├── popup.html                 ← dashboard UI
    ├── popup.js                   ← renders tabs, countdown, toggle
    └── popup.css                  ← dark theme styles
```

---

## Popup dashboard

Click the extension icon to see:

- **🔴 / ⚫ dot** per tab — pulsing red means new tweets
- **NEW badge** on changed tabs
- **Time since last check** per tab
- **Click any row** → jumps directly to that tab
- **Notification toggle** (off by default, persists across sessions)
- **Countdown** to the next refresh

---

## Permissions used

| Permission | Why |
|---|---|
| `tabs` | Read tab URLs/titles, reload tabs, activate a tab |
| `tabGroups` | Find the "X-pro" named group |
| `storage` | Persist tweet IDs and state across service worker restarts |
| `alarms` | Reliable 3-minute timer (survives SW sleep) |
| `notifications` | Desktop alert when a list updates (optional, off by default) |
| `host_permissions: x.com/*` | Inject content script to read tweet IDs |

---

## Troubleshooting

**The extension shows "No tab group named X-pro found"**
→ In Brave, right-click any tab → *Add tab to group* → name it exactly **X-pro** (case-sensitive).

**Tabs show "Never" for last checked**
→ The extension hasn't run a refresh cycle yet. Wait up to 5 seconds after loading (first tick is intentionally quick).

**I don't see a badge**
→ Make sure the tab's list actually loaded tweets. If X shows a loading spinner, the content script reports `null` and no comparison happens. Subsequent refreshes will work once the page loads cleanly.

**I want a faster refresh interval**
→ Edit `ALARM_PERIOD_MINUTES` in `background/service-worker.js`. Minimum is 1 minute (Chrome MV3 limit). After changing, go to `brave://extensions` → reload the extension.
