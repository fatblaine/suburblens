// Leading '/' = extension root, so this works regardless of where the SW lives.
// (Relative 'src/config.js' would resolve against the SW's own dir → src/src/config.js.)
importScripts('/src/config.js')

const API_BASE = CONFIG.API_BASE
const STATE_NAME = {
  nsw: 'New South Wales', vic: 'Victoria', qld: 'Queensland',
  wa: 'Western Australia', sa: 'South Australia', tas: 'Tasmania',
  act: 'Australian Capital Territory', nt: 'Northern Territory',
}

// salCode -> payload. Census data changes every five years, so within a browsing
// session the only sane TTL is "forever". A plain Map (not chrome.storage) keeps
// the manifest permission set unchanged — MV3 evicts the worker after ~30s idle
// and the cache goes with it, but that covers the burst of listings a user flips
// through, which is where all the repeat lookups are.
const cache = new Map()

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'SUBURBLENS_LOOKUP') return
  lookup(msg.name, msg.state, msg.postcode)
    .then(sendResponse)
    .catch(err => sendResponse({ error: String(err) }))
  return true
})

// Fetch JSON, but treat a non-2xx (e.g. 404) as "no data here" → null, so a
// missing dimension never sinks the whole lookup. Only tenure is required.
async function fetchJsonOrNull(url) {
  try {
    const r = await fetch(url)
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}

async function lookup(name, state, postcode) {
  if (typeof name !== 'string' || !name.trim() || !Object.hasOwn(STATE_NAME, state)) {
    return { notFound: true }
  }
  const r1 = await fetch(`${API_BASE}/api/suburbs/search?q=${encodeURIComponent(name)}`)
  if (!r1.ok) throw new Error(`search ${r1.status}`)
  const matches = exactMatches(await r1.json(), name, state)
  if (matches.length === 0) return { notFound: true }

  let [match] = matches
  let matchedTenure
  if (matches.length > 1) {
    if (!/^\d{4}$/.test(postcode)) return { notFound: true }
    // The tenure response holds the suburb's primary postcode. Use it only to
    // resolve a tie, since the same suburb can include other postcodes.
    const candidates = await Promise.all(matches.map(async (suburb) => ({
      suburb,
      tenure: cache.get(suburb.salCode)?.tenure
        ?? await fetchJsonOrNull(`${API_BASE}/api/suburbs/${suburb.salCode}/tenure`),
    })))
    const atPostcode = candidates.filter((candidate) => candidate.tenure?.postcode === postcode)
    if (atPostcode.length !== 1) return { notFound: true }
    match = atPostcode[0].suburb
    matchedTenure = atPostcode[0].tenure
  }
  if (cache.has(match.salCode)) return cache.get(match.salCode)

  const base = `${API_BASE}/api/suburbs/${match.salCode}`

  // Fetch the profiles in parallel. Tenure is required; other profiles can be missing.
  const [tenure, crime, education, density, amenities, language, birth] =
    await Promise.all([
      matchedTenure ?? fetchJsonOrNull(`${base}/tenure`),
      fetchJsonOrNull(`${base}/crime`),
      fetchJsonOrNull(`${base}/education`),
      fetchJsonOrNull(`${base}/density`),
      fetchJsonOrNull(`${base}/amenities`),
      fetchJsonOrNull(`${base}/language`),
      fetchJsonOrNull(`${base}/birthcountry`),
    ])
  if (!tenure) throw new Error('tenure unavailable')

  const payload = { suburb: match, tenure, crime, education, density, amenities, language, birth }
  cache.set(match.salCode, payload)
  return payload
}

// geo_sal appends a disambiguation suffix to interstate duplicates,
// e.g. 'Carlton (Vic.)', 'Glebe (NSW)'. Strip the trailing "(...)" so the
// name compares equal to the plain suburb name from the URL. Domain also
// encodes spaces and hyphens the same way.
function baseName(s) {
  return s.normalize('NFC').toLowerCase()
    .replace(/\s*\((?:nsw|vic|qld|wa|sa|tas|act|nt)\.?\)\s*$/, '')
    .replace(/’/g, "'")
    .replace(/[\s-]+/g, ' ')
    .trim()
}

function exactMatches(results, name, state) {
  if (!Array.isArray(results)) return []
  const requestedName = baseName(name)
  const wantState = STATE_NAME[state]
  return results.filter((result) => result?.stateName === wantState
    && typeof result.salName === 'string'
    && baseName(result.salName) === requestedName
    && /^[12]\d{4}$/.test(result.salCode))
}
