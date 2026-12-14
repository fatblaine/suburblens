const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

function loadScript(file, globals = {}) {
  const context = vm.createContext(globals)
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8'), context)
  return context
}

const overlay = loadScript('overlay.js')
const crime = {
  periods: [{ yearEnding: 2025, total: 40 }, { yearEnding: 2026, total: 42 }],
  benchmark: { cohortCount: 180, percentileRank: 0.2 },
  residentRate: { yearEnding: 2026, incidentsPer100k: 777.54, status: 'available' },
  residentRateBenchmark: { cohortCount: 160, percentileRank: 0.8 },
}

function overviewFor(recordedCrime) {
  return overlay.overviewPage({
    tenure: { tenure: { rent: { y2016: 20, y2021: 30 } } },
    density: { benchmark: { cohortCount: 30, percentileRank: 0.5 } },
    crime: recordedCrime,
  })
}

test('prefers the latest resident rate and uses its own city ranking', () => {
  assert.match(overviewFor(crime), /Crime rate[\s\S]*777\.5[\s\S]*per 100k · YE 2026/)
  const safety = overlay.safetyPage({ crime })
  assert.match(safety, /Incidents per 100,000 residents[\s\S]*777\.5[\s\S]*YE 2026/)
  assert.match(safety, /Total recorded incidents[\s\S]*42/)
  assert.match(safety, /Rate rank in this city[\s\S]*More than 80%/)
  assert.match(safety, /Count change vs last year[\s\S]*\+5\.0%/)
  assert.doesNotMatch(safety, /More than 20%/)
})

test('zero is a published rate and a missing rate ranking stays absent', () => {
  const zeroCrime = {
    ...crime,
    periods: [{ yearEnding: 2026, total: 0 }],
    residentRate: { ...crime.residentRate, incidentsPer100k: 0 },
    residentRateBenchmark: null,
  }
  assert.match(overviewFor(zeroCrime), /Crime rate[\s\S]*class="ov-val ov-wide">0\s/)
  const safety = overlay.safetyPage({ crime: zeroCrime })
  assert.match(safety, /Incidents per 100,000 residents[\s\S]*class="value">0 /)
  assert.doesNotMatch(safety, /Count rank|Rate rank|Resident rate unavailable/)
})

test('labels the fallback as counts and gives a same-year missing-rate reason', () => {
  const unavailable = {
    ...crime,
    residentRate: { yearEnding: 2026, incidentsPer100k: null, status: 'below_population_threshold' },
  }
  assert.match(overviewFor(unavailable), /Crime incidents[\s\S]*42[\s\S]*total · YE 2026/)
  const safety = overlay.safetyPage({ crime: unavailable })
  assert.match(safety, /Resident rate unavailable · Population under 2,000/)
  assert.match(safety, /Count rank in this city[\s\S]*More than 20%/)
  assert.doesNotMatch(safety, /Rate rank|More than 80%/)
})

test('ignores an older rate and skips Safety when there is no incident data', () => {
  const older = { ...crime, residentRate: { ...crime.residentRate, yearEnding: 2025 } }
  assert.doesNotMatch(overviewFor(older), /777\.5/)
  assert.match(overlay.safetyPage({ crime: older }), /Resident rate unavailable/)
  assert.equal(overlay.safetyPage({ crime: null }), '')
  assert.equal(overlay.safetyPage({ crime: { periods: [] } }), '')
})

function listingPage() {
  const page = { href: 'https://www.domain.com.au/rent/glebe-nsw-2037/' }
  const requests = []
  const events = []
  let poll
  const runtime = { sendMessage: (message, reply) => requests.push({ message, reply }) }
  loadScript('content.js', {
    location: page,
    chrome: { runtime },
    extractSuburb: () => {
      if (page.href.includes('/glebe-')) return { name: 'Glebe', state: 'nsw', postcode: '2037' }
      if (page.href.includes('/ashfield-')) return { name: 'Ashfield', state: 'nsw', postcode: '2131' }
      return null
    },
    renderLoading: (name) => events.push(`loading ${name}`),
    renderOverlay: (response) => events.push(`ready ${response.suburb.salName}`),
    removeOverlay: () => events.push('removed'),
    setInterval: (callback) => { poll = callback },
  })
  return {
    runtime, requests, events,
    navigate(url, runPoll = true) {
      page.href = url
      if (runPoll) poll()
    },
  }
}

test('a late success or error cannot replace or remove the current suburb', () => {
  const { navigate, runtime, requests, events } = listingPage()
  navigate('https://www.domain.com.au/rent/ashfield-nsw-2131/')
  requests[1].reply({ suburb: { salName: 'Ashfield' } })
  requests[0].reply({ suburb: { salName: 'Glebe' } })
  runtime.lastError = { message: 'channel closed' }
  requests[0].reply(undefined)
  assert.deepEqual(events, ['loading Glebe', 'loading Ashfield', 'ready Ashfield'])
})

test('an old response is ignored even before the URL poll notices navigation', () => {
  const { navigate, requests, events } = listingPage()
  navigate('https://www.domain.com.au/', false)
  requests[0].reply({ suburb: { salName: 'Glebe' } })
  assert.deepEqual(events, ['loading Glebe'])
})

test('returning to the same URL does not accept its earlier response', () => {
  const glebe = 'https://www.domain.com.au/rent/glebe-nsw-2037/'
  const { navigate, requests, events } = listingPage()
  navigate('https://www.domain.com.au/')
  navigate(glebe)
  requests[0].reply({ suburb: { salName: 'old Glebe response' } })
  requests[1].reply({ suburb: { salName: 'Glebe' } })
  assert.deepEqual(events, ['loading Glebe', 'removed', 'loading Glebe', 'ready Glebe'])
})

function workerFor(candidates, profiles = {}) {
  const calls = []
  const worker = loadScript('background.js', {
    CONFIG: { API_BASE: 'https://example.test' },
    chrome: { runtime: { onMessage: { addListener() {} } } },
    importScripts() {},
    fetch: async (url) => {
      const request = new URL(url)
      calls.push(request.pathname)
      const data = request.pathname.endsWith('/search') ? candidates : profiles[request.pathname]
      return { ok: data != null, json: async () => data }
    },
  })
  return { worker, calls }
}

function suburb(salCode, salName, stateName = 'Victoria') {
  return { salCode, salName, stateName }
}

test('rejects fuzzy-only results and exact names in a different state', async () => {
  const { worker, calls } = workerFor([suburb('20501', 'Carlton (Vic.)'), suburb('10501', 'Carlton (NSW)', 'New South Wales')])
  assert.equal((await worker.lookup('Carlton North', 'vic', '3054')).notFound, true)
  assert.equal((await worker.lookup('Carlton', 'qld', '4000')).notFound, true)
  assert.deepEqual(calls, ['/api/suburbs/search', '/api/suburbs/search'])
})

test('matches the same name and state despite a different primary postcode', async () => {
  const { worker } = workerFor(
    [suburb('10501', 'Carlton (NSW)', 'New South Wales'), suburb('20501', 'Carlton (Vic.)')],
    { '/api/suburbs/20501/tenure': { postcode: '3053' } },
  )
  const result = await worker.lookup('Carlton', 'vic', '3054')
  assert.equal(result.suburb.salCode, '20501')
})

test('uses the primary postcode for a tie and rejects an unresolved tie', async () => {
  const { worker, calls } = workerFor(
    [suburb('20501', 'Carlton (Vic.)'), suburb('20502', 'Carlton')],
    { '/api/suburbs/20501/tenure': { postcode: '3053' }, '/api/suburbs/20502/tenure': { postcode: '3054' } },
  )
  const result = await worker.lookup('Carlton', 'vic', '3054')
  assert.equal(result.suburb.salCode, '20502')
  assert.equal(calls.filter((path) => path === '/api/suburbs/20502/tenure').length, 1)
  assert.equal((await worker.lookup('Carlton', 'vic', '3055')).notFound, true)
  assert.equal((await worker.lookup('Carlton', 'vic')).notFound, true)
})

test('site adapters keep single-suburb searches and skip multi-suburb or malformed paths', () => {
  const location = { pathname: '/rent/in-st+kilda,+vic+3182/list-1' }
  const realestate = loadScript('adapters/realestate.js', { location })
  assert.equal(realestate.extractSuburb().name, 'st kilda')
  location.pathname = '/rent/in-glebe,+nsw+2037%3Bashfield,+nsw+2131/list-1'
  assert.equal(realestate.extractSuburb(), null)
  location.pathname = '/rent/in-g%ZZlebe,+nsw+2037/list-1'
  assert.equal(realestate.extractSuburb(), null)

  location.pathname = '/rent/st-kilda-vic-3182/'
  const domain = loadScript('adapters/domain.js', { location })
  assert.equal(domain.extractSuburb().name, 'st kilda')
  location.pathname = '/rent/st%ZZ-kilda-vic-3182/'
  assert.equal(domain.extractSuburb(), null)
})
