// ─────────────────────────────────────────────
//  X List Monitor — Content Script  v3
//  Injected into every x.com page at document_idle.
// ─────────────────────────────────────────────
//
//  Two responsibilities:
//
//  A. REPORT: Find the first real (non-promoted, non-pinned) tweet's
//     status ID and send it to the service worker once per page load.
//     Uses MutationObserver + active polling because "document_idle"
//     means the HTML parser finished — NOT that React has rendered the
//     timeline (that happens 1–4 s later via GraphQL). We wait up to
//     MAX_WAIT_MS (30 s), but also detect X's "Something went wrong"
//     error state and auto-click Retry to recover without a full reload.
//
//  B. MARK/CLEAR: Listen for messages from the service worker to
//     prefix/strip "🔴 " on document.title — the only way to put a
//     visual indicator in the actual tab strip.
//     (chrome.action.setBadgeText only renders on the EXTENSION icon.)

(function () {
  'use strict';

  const MAX_WAIT_MS    = 30_000; // total budget (covers one auto-retry cycle)
  const POLL_INTERVAL  = 600;    // how often we scan the DOM while waiting
  const ERROR_CHECK_MS = 4_000;  // how long we wait before checking for an error state

  // ── B. Bidirectional message listener ────────
  // This listener persists for the tab's entire lifetime (until next reload).
  // The SW sends these AFTER it processes the tweet ID.

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'markChanged') {
      // Prefix title only once — guard against duplicate messages
      if (!document.title.startsWith('🔴 ')) {
        document.title = '🔴 ' + document.title;
      }
    } else if (msg.action === 'clearMark') {
      document.title = document.title.replace(/^🔴\s+/, '');
    }
  });

  // ── A. Tweet ID detection ────────────────────

  function findFirstRealTweetId() {
    // Require the data-testid="tweet" attribute that X attaches to genuine
    // tweet articles. This excludes "Who to follow", "Subscribe" cells, etc.
    const articles = document.querySelectorAll('article[data-testid="tweet"]');

    for (const article of articles) {
      // ── Skip promoted tweets ──────────────────
      // Promoted tweets inject a "promotedIndicator" test ID...
      if (article.querySelector('[data-testid="promotedIndicator"]')) continue;
      // ...or link to X's sponsored-posts ToS page.
      if (article.querySelector('a[href="/i/sponsored_posts_tos"]')) continue;

      // ── Skip pinned tweets ────────────────────
      // X marks pinned tweets with an SVG + "Pinned" label inside a span.
      // We check for the presence of this marker above the article content.
      if (article.querySelector('[data-testid="socialContext"] svg') &&
          article.textContent.includes('Pinned')) continue;

      // ── Extract ID from the timestamp permalink ───────────
      // The canonical tweet permalink is the <a> wrapping the <time> element.
      // e.g. <a href="/user/status/19401234567890"><time ...></time></a>
      // This is more reliable than the first random /status/ href in the article.
      const timeAnchor = article
        .querySelector('a[href*="/status/"] time')
        ?.closest('a[href*="/status/"]');

      if (timeAnchor) {
        const m = timeAnchor.href.match(/\/status\/(\d+)/);
        if (m) return m[1];
      }

      // ── Fallback: any status link in the article ──────────
      const anyLink = article.querySelector('a[href*="/status/"]');
      if (anyLink) {
        const m = anyLink.href.match(/\/status\/(\d+)/);
        if (m) return m[1];
      }
    }

    return null;
  }

  // ── Detect X "Something went wrong" error state ──
  // X renders a retry button with text "Retry" when its API call fails.
  // We find any of these buttons and click the first one, then keep waiting.

  function clickRetryIfPresent() {
    // Primary: button with role=button containing "Retry" text (inside error cell)
    const allButtons = document.querySelectorAll('[role="button"], button');
    for (const btn of allButtons) {
      const text = btn.textContent.trim();
      if (text === 'Retry' || text === 'Try again') {
        btn.click();
        return true; // clicked at least one retry
      }
    }
    return false;
  }

  function hasErrorState() {
    // X uses a specific test ID for error cells, or we can scan for the text
    const errCell = document.querySelector('[data-testid="error-detail"]');
    if (errCell) return true;
    // Fallback: look for the "Something went wrong" text node
    const body = document.body?.innerText ?? '';
    return body.includes('Something went wrong') || body.includes('Try reloading');
  }

  // ── Wait-for-render then report ──────────────

  function report(id) {
    chrome.runtime.sendMessage({ action: 'tweetId', id }).catch(() => {
      // Extension context invalidated (extension reloaded mid-tab) — safe to ignore.
      // The next full page load will re-inject this script and retry.
    });
  }

  // ── Main detection loop ──────────────────────

  // Try immediately — the tweet may already be in the DOM if the user
  // navigated back or the browser cached the render.
  const immediate = findFirstRealTweetId();
  if (immediate) {
    report(immediate);
    return; // listener above stays alive; IIFE exits here
  }

  // Otherwise watch DOM mutations until the tweet list appears.
  // Background tabs are often throttled / frozen by Chrome, so React
  // can take several seconds to finish rendering after document_idle.
  let done        = false;
  let retryFired  = false; // track whether we've already clicked Retry once

  const observer = new MutationObserver(() => {
    if (done) return;
    const id = findFirstRealTweetId();
    if (id) {
      done = true;
      cleanup();
      report(id);
    }
  });

  observer.observe(document.body, { childList: true, subtree: true });

  // Active poll every POLL_INTERVAL ms.
  // This catches:
  //   • bfcache/warm navigation: DOM already rendered, no mutations fire
  //   • After a Retry click: new content loads without a full page reload
  const pollTimer = setInterval(() => {
    if (done) { cleanup(); return; }

    const id = findFirstRealTweetId();
    if (id) {
      done = true;
      cleanup();
      report(id);
      return;
    }

    // If the page shows an error and we haven't retried yet, click Retry.
    // We delay this check by ERROR_CHECK_MS to give React time to render
    // successfully first — avoid false positives on slow connections.
    if (!retryFired && hasErrorState()) {
      const clicked = clickRetryIfPresent();
      if (clicked) {
        retryFired = true;
        // Don't report null yet — keep polling; Retry will re-render tweets.
      }
    }
  }, POLL_INTERVAL);

  function cleanup() {
    clearInterval(pollTimer);
    observer.disconnect();
  }

  // Hard timeout: if no tweet appeared within MAX_WAIT_MS (login wall,
  // persistent error, extreme network throttle), report null so the SW
  // records lastChecked and clears pendingListId.
  // Without this, a single broken tab stalls the monitor indefinitely.
  setTimeout(() => {
    if (done) return;
    done = true;
    cleanup();
    report(null);
  }, MAX_WAIT_MS);

})();
