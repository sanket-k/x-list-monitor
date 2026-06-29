// ─────────────────────────────────────────────
//  X List Monitor — Content Script
//  Injected into every x.com / twitter.com page
//  at document_idle (after full page load).
// ─────────────────────────────────────────────
//
//  Responsibility: find the status ID of the very
//  first tweet visible on the page, then send it
//  to the service worker exactly once.
//
//  We use a MutationObserver to handle React's
//  async rendering — even though the page DOM is
//  "idle", React may not have painted tweets yet.

(function () {
  'use strict';

  const MAX_WAIT_MS = 12_000; // give React up to 12 s to render

  // ── Tweet ID extraction ─────────────────────

  function findFirstTweetId() {
    // X renders each tweet as <article>.
    // Inside there's always an <a href="/user/status/TWEETID">.
    const links = document.querySelectorAll('article a[href*="/status/"]');
    for (const link of links) {
      const m = link.href.match(/\/status\/(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  // ── Main logic ──────────────────────────────

  function reportId(id) {
    // Fire-and-forget: we don't need the response here.
    chrome.runtime.sendMessage({ action: 'tweetId', id }).catch(() => {
      // Extension context may have been invalidated (e.g. extension reloaded).
      // Silently ignore — the next full page load will re-inject and retry.
    });
  }

  // Try immediately in case React already rendered
  const immediate = findFirstTweetId();
  if (immediate) {
    reportId(immediate);
    return; // done — no observer needed
  }

  // Otherwise, watch for DOM changes until a tweet appears or timeout hits
  let done = false;

  const observer = new MutationObserver(() => {
    if (done) return;
    const id = findFirstTweetId();
    if (id) {
      done = true;
      observer.disconnect();
      reportId(id);
    }
  });

  observer.observe(document.body, { childList: true, subtree: true });

  // Timeout safety net: if no tweet appears, report null so the service
  // worker still records that this tab was checked (lastChecked updates).
  setTimeout(() => {
    if (done) return;
    done = true;
    observer.disconnect();
    reportId(null);
  }, MAX_WAIT_MS);
})();
