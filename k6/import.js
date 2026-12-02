import http from 'k6/http'
import { check } from 'k6'
import { Counter } from 'k6/metrics'
import { headers } from './util.js'

// Entries the server confirmed as stored: a 2xx status in the transaction
// response. This is what "Import resources per second" counts, so a server
// that drops part of a bundle doesn't get credit for it.
const bundleSize = new Counter('bundle_size')
// Entries the server did not store: every entry of a rejected bundle (HTTP
// error, timeout), plus the non-2xx entries inside an HTTP 200 response.
// bundle_size + bundle_entries_failed = every entry sent, the same for all.
const bundleEntriesFailed = new Counter('bundle_entries_failed')

export const options = {
  // Response bodies are read per request (responseType: 'text') to check every
  // entry's status; everything else is discarded.
  discardResponseBodies: true,
  // setup() loads the two seed bundles (~1.6k entries each) before the run.
  // On MS FHIR each takes ~30s, blowing past k6's default 60s setupTimeout; the
  // other servers finish well inside it. This is only a ceiling, so raising it
  // is harmless for the fast servers.
  setupTimeout: '600s',
  scenarios: {
    import: {
      executor: 'shared-iterations',
      // Concurrent clients. 20 for every server except MS FHIR, which gets 10
      // (IMPORT_VUS, set in runner.sh; see the reason there).
      vus: Number(__ENV.IMPORT_VUS || 20),
      iterations: 1000,
      // Ceiling only. Iterations cut off by it are never imported, and nothing
      // but bundle_size would show it, so keep it well above the slowest server
      // (MS FHIR, at half the clients).
      maxDuration: '120m',
      gracefulStop: '30s',
    },
  },
}

// How a server answered one bundle: how many of its entries it stored, how
// many it didn't, and why (first error, for the log).
//
// A transaction is all-or-nothing, so HTTP 200 should mean every entry was
// stored, but that can't be taken on trust: Medplum answered 200 with half of
// the entries at 400 inside the transaction-response (conditional references
// it could not resolve). So every entry's status is checked. A response
// without one entry per submitted entry can't be checked that way; then the
// HTTP status is all there is to go by.
function importResult(res, submitted) {
  if (res.status !== 200) {
    const reason = res.status === 0 ? `${res.error} (${res.error_code})` : `HTTP ${res.status} ${outcomeText(res.body)}`
    return { stored: 0, failed: submitted, reason }
  }
  let entries
  try {
    entries = JSON.parse(res.body).entry
  } catch (e) {
    entries = undefined
  }
  if (!Array.isArray(entries) || entries.length !== submitted) {
    warnUnverified(submitted, Array.isArray(entries) ? entries.length : 'no')
    return { stored: submitted, failed: 0 }
  }
  let stored = 0
  let reason
  for (const e of entries) {
    const status = String((e.response && e.response.status) || '')
    if (/^2\d\d/.test(status)) {
      stored++
    } else if (!reason) {
      reason = `entry ${status || 'without status'}: ${issuesText((e.response && e.response.outcome) || {})}`
    }
  }
  return { stored, failed: submitted - stored, reason }
}

// The issues of an OperationOutcome, one per "code: diagnostics (details)",
// without the rest of the resource; servers put the cause in the second or
// third issue as often as in the first.
function issuesText(outcome) {
  return (outcome.issue || []).map((i) =>
    [i.code, i.diagnostics, i.details && i.details.text].filter(Boolean).join(': ')).join(' | ').slice(0, 1000)
}

function outcomeText(body) {
  try {
    const text = issuesText(JSON.parse(body))
    if (text) return text
  } catch (e) {
    // not JSON: show the body as it is
  }
  return (body || '').slice(0, 300)
}

let warnedUnverified = false
function warnUnverified(submitted, got) {
  if (warnedUnverified) return
  warnedUnverified = true
  console.warn(`import: the response has ${got} entries for ${submitted} submitted; entry statuses can't be checked, counting the HTTP status only`)
}

// Log the first few failures of each VU: enough to see why, without flooding
// the CI log when a whole class of bundles is rejected.
let failuresLogged = 0
function logFailure(name, result, submitted) {
  if (failuresLogged++ >= 3) return
  console.error(`import ${name}: ${result.failed} of ${submitted} entries not stored — ${result.reason}`)
}

function postBundle(url, body, params, name) {
  const submitted = JSON.parse(body).entry.length
  const res = http.post(url, body, { ...params, responseType: 'text' })
  const result = importResult(res, submitted)
  if (result.failed) logFailure(name, result, submitted)
  return { res, result }
}

export function setup() {

  const bundleUrl = __ENV.BUNDLE_URL
  const baseUrl = __ENV.BASE_URL
  const hdrs = headers()

  // MS FHIR processes transaction-bundle entries sequentially by default, which
  // serializes hundreds of SQL INSERTs per bundle. This header opts into parallel
  // entry processing — Microsoft's own throughput tuning guidance, not a
  // workaround (see fhir-best-practices). Scoped to microsoft so every server is
  // run with its own recommended config; other servers would just ignore it.
  if (__ENV.FHIRIMPL === 'microsoft') {
    hdrs['x-bundle-processing-logic'] = 'parallel'
  }

  // Per-request ceiling. Under the 20-VU import load MS FHIR's slow tail of large
  // transaction bundles can sit behind others and exceed the old 500s, getting
  // failed as client timeouts (~1.8% of imports). The largest bundles (up to
  // ~130 MB) take several times longer than that again; 1800s gives them room
  // to finish. It's only a ceiling, so the faster servers are unaffected.
  const params = { headers: hdrs, timeout: '1800s' }

  // Reset tgz's rotation cursor so every server starts from bundle #0 — each
  // FHIR impl then imports the exact same set of bundles in the same order.
  http.post(`${bundleUrl}/reset`, null)

  // First - load hospital and practitioner information. Every patient bundle
  // references these (conditional references such as
  // Practitioner?identifier=...), so a seed that doesn't load breaks the rest.
  // Seeds are checked, but not counted in bundle_size/bundle_entries_failed,
  // which cover the timed import only.
  const seeds = ["hospitalInformation.json", "practitionerInformation.json"]
  seeds.forEach(x => {
    const src = http.get(`${bundleUrl}/${x}`, {responseType: 'text'})
    const { result } = postBundle(baseUrl, src.body, { ...params, tags: { group: '::seed' } }, x)
    check(result, { ['Seed import']: (r) => r.failed === 0 })
  })


  return { baseUrl, bundleUrl, params, }
}

export default function ({ baseUrl, bundleUrl, params, }) {
  const bundle = http.get( bundleUrl, { tags: { group: '::source' }, responseType: 'text' })
  const { res, result } = postBundle(baseUrl, bundle.body, { ...params, tags: { group: '::import' } }, 'bundle')

  bundleSize.add(result.stored)
  bundleEntriesFailed.add(result.failed)
  check(res, { ['Bundle import']: ({ status }) => status === 200 && result.failed === 0 })
}
