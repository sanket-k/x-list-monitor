# 𝕏 List Monitor

> A Brave/Chrome extension that silently watches your X (Twitter) list tabs in the background, refreshes them one at a time, and marks the ones where new tweets appeared — directly in the tab title.

No Tampermonkey. No per-tab timers. One central background worker, one alarm, zero CPU when idle.

---

## Table of Contents

1. [What it does](#what-it-does)
2. [Architecture overview](#architecture-overview)
3. [How the refresh cycle works](#how-the-refresh-cycle-works)
4. [Message flow between components](#message-flow-between-components)
5. [List state machine](#list-state-machine)
6. [File structure](#file-structure)
7. [Installation](#installation)
8. [The popup dashboard](#the-popup-dashboard)
9. [Settings reference](#settings-reference)
10. [Technical design decisions](#technical-design-decisions)
11. [Memory and performance](#memory-and-performance)
12. [Troubleshooting](#troubleshooting)

---

## What it does

You have 5–15 X list tabs sitting in the background. Normally you'd have to click each one to check if anything new appeared. This extension does that for you:

- Refreshes one tab every **3 minutes** (configurable), round-robin
- After each reload, reads the newest tweet's ID from the page
- If the ID changed → prefixes `🔴` to the tab title so you can see it in the tab strip
- The extension icon shows a **count badge** of how many lists have updates
- Clicking a marked tab clears the mark automatically

```
Before:  AI   Founders   Crypto   ML   VC
After:  🔴 AI  Founders  🔴 Crypto  ML  VC
```

---

## Architecture overview

Three components talk to each other. The service worker is the brain; it sleeps between ticks and uses zero memory when idle.

```mermaid
graph TD
    SW["🧠 Background Service Worker\nbackground/service-worker.js"]
    CS["📄 Content Script\ncontent/tweet-reader.js"]
    PU["🖥 Popup Dashboard\npopup/popup.html + js + css"]
    ST[("💾 chrome.storage.local\nlistState · settings")]
    AL["⏰ chrome.alarms\none-shot · re-entrant"]
    TB["🗂 X List Tabs\nx.com/i/lists/*"]

    SW <-->|"sendMessage / onMessage"| CS
    SW -->|"reads + writes"| ST
    PU -->|"reads directly"| ST
    PU -->|"reads scheduledTime"| AL
    PU -->|"reschedule message"| SW
    AL -->|"fires tick"| SW
    SW -->|"tabs.reload"| TB
    TB -->|"page loads"| CS
    CS -->|"tweetId message"| SW
    CS <-->|"markChanged / clearMark"| TB
```

---

## How the refresh cycle works

Every alarm tick, the service worker picks the next tab, reloads it, and the content script automatically reads the tweet ID after the page finishes rendering.

```mermaid
flowchart TD
    A(["⏰ Alarm fires"]) --> B["Service Worker wakes"]
    B --> C{"pendingListId set?\nMeans last tab timed out"}
    C -->|"Yes"| D["Mark lastChecked · Clear pendingListId"]
    C -->|"No"| E
    D --> E["Query all x.com/i/lists tabs"]
    E --> F{"groupFilter\nconfigured?"}
    F -->|"Yes"| G["Filter to named tab group"]
    F -->|"No"| H["Use all list tabs"]
    G --> H
    H --> I{"skipActiveTabs\nenabled?"}
    I -->|"Yes"| J["Remove currently active tabs"]
    I -->|"No"| K
    J --> K["Round-robin: find next list ID\nafter lastRefreshedListId"]
    K --> L["chrome.tabs.reload tab"]
    L --> M["Store pendingListId for timeout detection"]
    M --> N["Schedule next one-shot alarm — 3 min"]
    N --> O(["😴 Service Worker sleeps · 0 MB"])
    O -.->|"3 min later"| A
    L --> P["X tab reloads in background"]
    P --> Q["React SPA boots · GraphQL fetches"]
    Q --> R["content script fires at document_idle"]
    R --> S{"Tweets rendered\nin DOM yet?"}
    S -->|"Yes"| U
    S -->|"No"| T["MutationObserver waits\nup to 12 seconds"]
    T --> U["Skip promoted and pinned articles\nRequire data-testid=tweet"]
    U --> V["Extract ID from timestamp permalink"]
    V --> W["sendMessage tweetId to SW"]
    W --> X["SW compares new ID vs stored ID"]
    X --> Y{"ID changed AND\nwas previously clean?"}
    Y -->|"Same"| Z["Update lastChecked only"]
    Y -->|"Different"| AA["sendMessage markChanged to tab"]
    AA --> AB["document.title prefixed with red dot"]
    AA --> AC["Extension icon badge count increments"]
    AC --> AD{"Notifications\nenabled?"}
    AD -->|"Yes"| AE["Send desktop notification\ntransition-only summary"]
    AD -->|"No"| AF(["Done"])
    AE --> AF
    Z --> AF
```

---

## Message flow between components

This sequence shows exactly what happens from the moment a tab reloads to the moment the user sees `🔴` in the tab strip.

```mermaid
sequenceDiagram
    participant AL as chrome.alarms
    participant SW as Service Worker
    participant ST as chrome.storage
    participant BR as Brave Tab
    participant CS as Content Script
    participant PU as Popup

    AL->>SW: alarm fires "x-list-tick"
    SW->>ST: get pendingListId · intervalMinutes · skipActiveTabs
    SW->>SW: handle timeout from previous tick if needed
    SW->>BR: chrome.tabs.reload(tabId)
    SW->>ST: set pendingListId = listId
    SW->>AL: create next one-shot alarm in 3 min
    Note over SW: Service Worker terminates — 0 MB
    BR->>BR: X SPA boots · GraphQL fetches timeline
    BR->>CS: document_idle fires · script injected
    CS->>CS: MutationObserver waits for article with data-testid=tweet
    CS->>CS: Filter promoted and pinned tweets
    CS->>SW: sendMessage — action tweetId · id 194012345
    SW->>ST: get listState for listId
    ST-->>SW: lastTweetId 194000000 · hasChanged false

    alt Tweet ID is different AND list was clean
        SW->>CS: sendMessage — action markChanged
        CS->>BR: document.title = "🔴 AI"
        SW->>SW: chrome.action.setBadgeText text 1
        SW->>ST: set listState hasChanged = true
        opt Notifications enabled
            SW->>SW: chrome.notifications.create summary
        end
    else Tweet ID is same
        SW->>ST: update lastChecked only
    end

    Note over PU: User opens popup
    PU->>ST: get listState and settings — direct read
    ST-->>PU: render tab rows with indicators

    Note over BR: User clicks the marked tab
    BR->>SW: tabs.onActivated fires
    SW->>ST: set hasChanged = false
    SW->>CS: sendMessage — action clearMark
    CS->>BR: document.title = "AI" — prefix removed
    SW->>SW: chrome.action.setBadgeText text empty
```

---

## List state machine

Each list independently moves through these states. The key insight: **we only notify on the false → true transition**, so a list that stays updated across multiple cycles does not spam you.

```mermaid
stateDiagram-v2
    direction LR

    [*] --> Untracked : Tab first seen\nno lastTweetId stored yet
    Untracked --> Clean : First refresh done\nID stored · no comparison yet
    Clean --> Clean : Same tweet ID on next refresh\nlastChecked updated silently
    Clean --> Changed : New tweet ID detected\nhasChanged was false
    Changed --> Changed : Even newer tweet ID arrives\nno re-notification · ID updated
    Changed --> Clean : User activates the tab\ntabs.onActivated fires\ntitle prefix stripped
```

> State is keyed by the list ID parsed from the URL (`x.com/i/lists/<id>`), not the tab ID. Tab IDs reset on every browser restart; list IDs are permanent. Your detection history survives restarts with zero false positives.

---

## File structure

```mermaid
graph LR
    ROOT["📁 x-refresh/"]
    ROOT --> MAN["📄 manifest.json\nMV3 · permissions · wiring"]
    ROOT --> BG["📁 background/"]
    ROOT --> CT["📁 content/"]
    ROOT --> PO["📁 popup/"]
    ROOT --> RE["📄 README.md"]
    BG --> SW["⚙️ service-worker.js\nAlarm · round-robin · detection\nbadge · title messaging"]
    CT --> TR["🔍 tweet-reader.js\nMutationObserver · promoted filter\nbidirectional title marking"]
    PO --> PH["🖼 popup.html\nDashboard · settings panel"]
    PO --> PJ["📜 popup.js\nTab rows · settings · countdown"]
    PO --> PC["🎨 popup.css\nDark theme · gear animation\ngrid slide · pulse dots"]
```

| File | Job |
|------|-----|
| `manifest.json` | Declares permissions, content script targets, popup path |
| `background/service-worker.js` | Alarm, reload logic, change comparison, badge, title messaging |
| `content/tweet-reader.js` | Reads newest tweet ID; marks and unmarks the tab title |
| `popup/popup.html` | Dashboard shell and settings panel markup |
| `popup/popup.js` | Renders rows, handles all settings, live countdown |
| `popup/popup.css` | Dark theme, animated collapsible panel, pulsing dots |

---

## Installation

### Step 1 — Open the extensions page

In Brave, navigate to:

```
brave://extensions
```

### Step 2 — Enable Developer mode

Toggle **Developer mode** ON in the top-right corner. Three buttons appear: Load unpacked, Pack extension, Update.

### Step 3 — Load the folder

Click **Load unpacked** and select the `x-refresh/` folder.

```
✅ Select:   /Users/yourname/projects/x-refresh/
❌ Not:      /Users/yourname/projects/x-refresh/manifest.json
❌ Not:      /Users/yourname/projects/
```

Brave must see `manifest.json` directly inside the folder you select.

### Step 4 — Pin the icon

Click the puzzle piece 🧩 in the toolbar → X List Monitor → pin icon. The 𝕏 icon will always be visible.

### Step 5 — Open your X List tabs

The extension monitors tabs with URLs matching `x.com/i/lists/*`.

1. Go to `x.com`
2. Click **Lists** in the left sidebar
3. Open each list — URL looks like `x.com/i/lists/123456789`
4. Leave them open in the background

### Step 6 — Optional: scope to a tab group

To monitor only a specific group of tabs:

1. Right-click a list tab → **Add tab to new group** → name it `X-pro`
2. Drag other list tabs into the group
3. Open the popup → click ⚙ → set **Tab group scope** to `X-pro`

### Step 7 — Verify

Click the 𝕏 icon. You should see your list tabs with "Never" as last-checked time. After ~30 seconds the first tab refreshes and times start filling in.

### Reloading after edits

```
brave://extensions  →  X List Monitor  →  click ↺
```

You only need "Load unpacked" once. After that, ↺ is enough.

---

## The popup dashboard

```
┌──────────────────────────────────────────┐
│  𝕏  List Monitor          [⚙]  ●         │  ← gear opens settings
│     5 lists monitored                    │
├──────────────────────────────────────────┤
│  ┌ Settings ──────────────────────────┐  │
│  │  Refresh interval    [ 3 ] min     │  │
│  │  Tab group scope  [ X-pro       ]  │  │
│  │  Desktop notifications    ◉ OFF    │  │
│  │  Skip active tab          ◉ ON     │  │
│  └────────────────────────────────────┘  │
├──────────────────────────────────────────┤
│  🔴  AI            NEW    2m ago    ›    │  ← pulsing red dot
│  ⚫  Founders             5m ago    ›    │
│  🔴  Crypto        NEW    8m ago    ›    │
│  ⚫  ML                  11m ago    ›    │
│  ⚫  VC                  14m ago    ›    │
├──────────────────────────────────────────┤
│  Next refresh                  1m 47s    │
└──────────────────────────────────────────┘
```

- **Click any row** → jumps to that tab and clears any 🔴 mark
- **Click ⚙** → settings panel slides in/out
- All settings are saved instantly to `chrome.storage.local`

---

## Settings reference

| Setting | Key | Default | What it does |
|---------|-----|---------|--------------|
| Refresh interval | `intervalMinutes` | `3` | Minutes between each tab refresh. Minimum 1 (Chrome limit). Changes reschedule the alarm immediately. |
| Tab group scope | `groupFilter` | `""` | If set, only monitors tabs inside a tab group with this exact name. Falls back to all list tabs if group not found. Case-sensitive. |
| Desktop notifications | `notificationsEnabled` | `false` | Sends a desktop notification only on the first change detection per list (false → true transition). Multiple lists collapse into one summary. |
| Skip active tab | `skipActiveTabs` | `true` | Prevents reloading the tab you are currently reading. Recommended on. |

---

## Technical design decisions

### Re-entrant one-shot alarm

`chrome.alarms` clamps `periodInMinutes` to ≥ 1 minute in production but silently accepts smaller values in dev — so it looks fine while testing, then quietly runs at 60s once packaged. The re-entrant pattern schedules the **next** alarm at the **end** of each tick, making the interval both reliable and dynamically configurable without reloading the extension.

### `document.title` prefix instead of per-tab badge

`chrome.action.setBadgeText({ tabId })` only renders on the extension icon, and only when that tab is the active foreground tab — useless for scanning background tabs. Prefixing `🔴 ` to `document.title` is the only way to mark a tab in the tab strip itself. The extension icon shows a numeric count (`2`) instead.

### State keyed by list ID, not tab ID

Tab IDs reset on browser restart. Keying by `tabId` causes a false-positive storm every morning. The list ID from `x.com/i/lists/<id>` is permanent. A `tabId` field is kept per entry only for live messaging, updated on each cycle.

### MutationObserver in the content script

`document_idle` means the HTML parser finished, not that React has rendered the timeline. X fetches tweets via GraphQL 1–4 seconds after load. Without a `MutationObserver` + 12-second timeout, the script would query an empty DOM most of the time and report `null`.

### Promoted and pinned tweet filtering

The first article in an X list is frequently a promoted tweet whose ID rotates on every page load — triggering a false "new tweets" on every cycle. Requiring `article[data-testid="tweet"]` and skipping `[data-testid="promotedIndicator"]` eliminates this. The timestamp permalink (`<a><time></a>`) is used as the canonical ID source rather than the first `/status/` href anywhere in the article.

### Implicit timeout via next tick

A 15-second timeout alarm runs into Chrome's 30-second minimum. Instead: `pendingListId` is set when reloading. If it's still set at the start of the next tick (3 minutes later), the content script timed out — we record `lastChecked` and move on. One broken tab delays the cycle by at most one interval.

### Reload vs GraphQL poll

Reload is dumb and robust — X changes their internal API query hashes with every deploy, breaking any GraphQL polling silently. The reload approach works as long as the website exists. It is heavier (~100 MB SPA boot per check) but at 3-minute intervals that is acceptable. The content script is designed as a swappable "fetch latest ID" interface; a GraphQL backend could replace it later.

---

## Memory and performance

| Component | Active | Idle |
|-----------|--------|------|
| Service Worker | ~4 MB | **0 MB** — Chrome terminates it between ticks |
| Content script per tab | ~2 MB | ~1 MB — stays in the open tab |
| `chrome.storage.local` | < 1 KB | < 1 KB |
| **Total extension overhead** | **~6 MB** | **~5 MB** |

The X tabs themselves (80–120 MB each as React SPAs) are the dominant cost — but those are open regardless. The extension just serialises their reloads rather than triggering all of them simultaneously.

**Cycle time by tab count**

| Tabs | Full cycle |
|------|-----------|
| 5    | 15 min    |
| 8    | 24 min    |
| 10   | 30 min    |
| 12   | 36 min    |

---

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Extension card shows an error | Wrong folder selected on load | Select `x-refresh/` (the folder containing `manifest.json`) |
| Popup shows "No lists found" | No `x.com/i/lists/*` tabs open | Open at least one X List tab |
| All tabs show "Never" after minutes | Service worker not running | Go to `brave://extensions` → ↺ reload |
| Countdown shows `—` | Alarm not registered | Reload the extension via ↺ |
| False "NEW" on every cycle | X changed promoted-tweet DOM markers | Inspect the first `article` in DevTools; update the promoted-tweet selector in `tweet-reader.js` |
| `🔴` prefix not appearing in tab title | Content script context was invalidated | Manually reload the affected tab once |
| Setting change has no effect | Service worker read old cached state | Wait for the next tick, or reload the extension |

---

*Built as a Manifest V3 unpacked extension. No Web Store. No auto-updates. No remote code. All logic is local.*
