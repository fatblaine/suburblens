// Orchestrator (injected into the page). Ties the three pieces together:
//   1. extractSuburb()  (site adapter) — read suburb from the URL
//   2. ask background.js to hit the API  — content scripts can't call it directly (CORS)
//   3. renderOverlay()  (overlay.js)     — draw the card, or remove it on no-match
//
// Both sites can navigate without reloading the content script.
let latestLookup = 0

function runSuburbLens() {
  const lookupId = ++latestLookup
  const lookupUrl = location.href
  const info = extractSuburb()
  if (!info) { removeOverlay(); return }

  renderLoading(info.name)

  chrome.runtime.sendMessage(
    {
      type: 'SUBURBLENS_LOOKUP',
      name: info.name,
      state: info.state,
      postcode: info.postcode,
    },
    (resp) => {
      const error = chrome.runtime.lastError
      // The URL may already have changed before the next polling tick.
      if (lookupId !== latestLookup || location.href !== lookupUrl) return
      if (error || !resp || resp.error || resp.notFound) {
        removeOverlay()
        return
      }
      renderOverlay(resp)
    }
  )
}

runSuburbLens()

// SPA guard: URL changes but no reload → re-run when the path changes.
let lastUrl = location.href
setInterval(() => {
  if (location.href !== lastUrl) {
    lastUrl = location.href
    runSuburbLens()
  }
}, 1000)
