import http from 'k6/http'
import { check, sleep } from 'k6'
import { Gauge } from 'k6/metrics'
import crypto from 'k6/crypto'
import encoding from 'k6/encoding'
import { headers } from './util.js'

// FHIR Bulk Data Export ($export) throughput.
//
// One export is one long k6 iteration: kick the export off, poll its status
// URL until the server publishes the manifest, then measure what it wrote.
// Two throughput figures, both over the wall time from the kick-off request to
// the completed manifest:
//   MB/s        — bytes of NDJSON output (1 MB = 10^6 bytes)
//   resources/s — resources exported, i.e. NDJSON lines
// Resources/s is the one to compare servers by: the same resource takes a
// different number of bytes on each server (id format, meta, references).
//
// Resources are counted by reading the whole output back once the export is
// done (outside the timed part), not taken from the manifest: `count` is
// optional there (HAPI and Medplum leave it out), and counting the lines also
// shows whether the server exported everything it holds.
//
// Where the output goes (EXPORT_STORAGE, set per server in runner.sh):
//   s3     — RustFS, the `fhir-export` bucket (servers with an S3 client)
//   azure  — Azurite, the `fhir-export` container (Microsoft FHIR: Azure only)
//   server — kept by the server itself (HAPI: Binary resources in its DB)
// The bucket/container is emptied before and after every server, so whatever
// is in it belongs to the export under test, whatever key layout the server
// uses. Output kept by the server is measured from the manifest: every output
// file it lists is downloaded.
//
// All results are gauges set once per run, so the snapshot reads them with
// max_over_time; export_progress_bytes is the live view in Grafana while the
// export is still running.

const exportDuration = new Gauge('export_duration_seconds')
const exportSize = new Gauge('export_size_bytes')
const exportResources = new Gauge('export_resources')
const exportFiles = new Gauge('export_files')
const exportMBps = new Gauge('export_mb_per_second')
const exportResourcesPerSecond = new Gauge('export_resources_per_second')
const exportProgress = new Gauge('export_progress_bytes')

const MB = 1e6
const POLL_INTERVAL = Number(__ENV.EXPORT_POLL_INTERVAL || 2)
// Listing the sink is cheap, but there is no need to do it on every status poll.
const PROGRESS_INTERVAL = Number(__ENV.EXPORT_PROGRESS_INTERVAL || 10)
// Output files are read back in chunks of this size (a single file can be GBs).
const READ_CHUNK = Number(__ENV.EXPORT_READ_CHUNK_MB || 64) * MB

export const options = {
  discardResponseBodies: true,
  setupTimeout: '300s',
  teardownTimeout: '600s',
  scenarios: {
    export: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      // Ceiling only: the iteration ends as soon as the manifest is ready.
      maxDuration: __ENV.EXPORT_MAX_DURATION || '90m',
      gracefulStop: '30s',
    },
  },
}

const storage = () => __ENV.EXPORT_STORAGE || 's3'

const xmlValues = (xml, tag) =>
  [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map((m) => m[1])

const xmlUnescape = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

const totalSize = (objects) => objects.reduce((sum, o) => sum + o.size, 0)

const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/')

const decoded = (url) => {
  try {
    return decodeURIComponent(url)
  } catch (e) {
    return url
  }
}

// --- export sinks: list() -> [{ key, size }] of everything the export under
// test wrote; url(key) to read one object; clear() removes it all and returns
// what was there. ---------------------------------------------------------------

// RustFS. The bucket has an anonymous policy, so plain unsigned HTTP is enough.
const s3Url = () => __ENV.S3_URL || 'http://rustfs:9000/fhir-export'

const s3 = {
  name: 'RustFS',
  // ListObjectsV2 pages by 1000.
  list() {
    const objects = []
    let token = null
    do {
      const url = `${s3Url()}?list-type=2&max-keys=1000${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`
      const res = http.get(url, { responseType: 'text', tags: { name: 's3-list', group: '::sink' } })
      if (res.status !== 200) {
        throw new Error(`RustFS bucket listing failed: HTTP ${res.status} ${(res.body || '').slice(0, 300)}`)
      }
      for (const c of res.body.split('<Contents>').slice(1)) {
        objects.push({ key: xmlUnescape(xmlValues(c, 'Key')[0]), size: Number(xmlValues(c, 'Size')[0]) })
      }
      token = xmlValues(res.body, 'IsTruncated')[0] === 'true' ? xmlUnescape(xmlValues(res.body, 'NextContinuationToken')[0]) : null
    } while (token)
    return objects
  },
  url: (key) => `${s3Url()}/${encodeKey(key)}`,
  clear() {
    const objects = this.list()
    for (const o of objects) {
      const res = http.del(`${s3Url()}/${encodeKey(o.key)}`, null, { tags: { name: 's3-delete', group: '::sink' } })
      if (res.status !== 204 && res.status !== 200 && res.status !== 404) {
        console.warn(`RustFS: failed to delete ${o.key}: HTTP ${res.status}`)
      }
    }
    return objects
  },
}

// Azurite (Azure Blob emulator, for Microsoft FHIR). The server exports into
// one container (kick-off with _container=...). Azure has no anonymous write or
// list, so requests carry an account SAS signed with the emulator's well-known
// dev account key.
const azureUrl = () => __ENV.AZURE_BLOB_URL || 'http://azurite:10000/devstoreaccount1'
const azureContainer = () => __ENV.AZURE_CONTAINER || 'fhir-export'
const AZURE_ACCOUNT = __ENV.AZURE_ACCOUNT || 'devstoreaccount1'
const AZURE_KEY = __ENV.AZURE_ACCOUNT_KEY ||
  'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=='

// Account SAS (blob service; service/container/object level; read, write,
// delete, list), https://learn.microsoft.com/rest/api/storageservices/create-account-sas
function azureSas() {
  const sv = '2021-08-06'
  const se = '2099-12-31T00:00:00Z'
  const [ss, srt, sp, spr] = ['b', 'sco', 'rwdl', 'https,http']
  // account, permissions, services, resource types, start, expiry, IP,
  // protocol, version, encryption scope
  const toSign = [AZURE_ACCOUNT, sp, ss, srt, '', se, '', spr, sv, ''].join('\n') + '\n'
  const sig = crypto.hmac('sha256', encoding.b64decode(AZURE_KEY), toSign, 'base64')
  return `sv=${sv}&ss=${ss}&srt=${srt}&sp=${sp}&se=${encodeURIComponent(se)}&spr=${encodeURIComponent(spr)}&sig=${encodeURIComponent(sig)}`
}

const azure = {
  name: 'Azurite',
  // List Blobs pages by up to 5000; a container the server hasn't created yet
  // is simply empty.
  list() {
    const blobs = []
    let marker = ''
    do {
      const url = `${azureUrl()}/${azureContainer()}?restype=container&comp=list&maxresults=5000` +
        `${marker ? `&marker=${encodeURIComponent(marker)}` : ''}&${azureSas()}`
      const res = http.get(url, {
        responseType: 'text',
        responseCallback: http.expectedStatuses(200, 404),
        tags: { name: 'azure-list', group: '::sink' },
      })
      if (res.status === 404) return blobs
      if (res.status !== 200) {
        throw new Error(`Azurite container listing failed: HTTP ${res.status} ${(res.body || '').slice(0, 300)}`)
      }
      for (const b of res.body.split('<Blob>').slice(1)) {
        blobs.push({ key: xmlUnescape(xmlValues(b, 'Name')[0]), size: Number(xmlValues(b, 'Content-Length')[0]) })
      }
      marker = xmlUnescape(xmlValues(res.body, 'NextMarker')[0] || '')
    } while (marker)
    return blobs
  },
  url: (key) => `${azureUrl()}/${azureContainer()}/${encodeKey(key)}?${azureSas()}`,
  // Drop the whole container; the server creates it again on the next export.
  clear() {
    const blobs = this.list()
    const res = http.del(`${azureUrl()}/${azureContainer()}?restype=container&${azureSas()}`, null, {
      responseCallback: http.expectedStatuses(202, 404),
      tags: { name: 'azure-delete', group: '::sink' },
    })
    if (res.status !== 202 && res.status !== 404) {
      console.warn(`Azurite: failed to delete container ${azureContainer()}: HTTP ${res.status}`)
    }
    return blobs
  },
}

// undefined for EXPORT_STORAGE=server: the output is measured from the manifest.
const sink = () => ({ s3, azure })[storage()]

// --- reading the output back ---------------------------------------------------

// UTF-8 size of a string, for a whole-file response without Content-Length.
// b64encode encodes the string's UTF-8 bytes natively, which beats walking a
// multi-MB string char by char in JS.
function utf8Length(s) {
  const b64 = encoding.b64encode(s, 'std')
  return (b64.length / 4) * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0)
}

// Bytes and lines (= resources) of one NDJSON output file. It's read in ranged
// chunks, so a file of several GB never sits in k6's memory whole; a server
// that ignores Range sends the whole file in a single 200 instead. Lines are
// counted as newlines, plus a last line without one. The chunks are decoded as
// text, which can mangle a character split between two chunks, but never a
// newline: in UTF-8 that byte occurs in nothing else.
function readNdjson(url, hdrs) {
  let lines = 0
  let bytes = 0
  let lastChar = '\n'
  for (let start = 0; ; start += READ_CHUNK) {
    const res = http.get(url, {
      // identity: compressed, the sizes in Content-Length/Content-Range would
      // be of the compressed transfer.
      headers: { ...hdrs, Range: `bytes=${start}-${start + READ_CHUNK - 1}`, 'Accept-Encoding': 'identity' },
      responseType: 'text',
      timeout: '900s',
      responseCallback: http.expectedStatuses(200, 206, 416),
      tags: { name: 'export-read', group: '::export::read' },
    })
    // Past the end: an empty file, or the previous chunk ended right at its end.
    if (res.status === 416) break
    if (res.status !== 200 && res.status !== 206) {
      throw new Error(`export output ${url}: HTTP ${res.status} ${(res.body || '').slice(0, 300)}`)
    }
    const body = res.body || ''
    for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) lines++
    if (body.length) lastChar = body[body.length - 1]

    if (res.status === 200) {
      const length = Number(res.headers['Content-Length'])
      bytes = Number.isFinite(length) && length > 0 ? length : utf8Length(body)
      break
    }
    bytes = Number((res.headers['Content-Range'] || '').split('/')[1])
    if (!Number.isFinite(bytes)) {
      throw new Error(`export output ${url}: 206 without the total size in Content-Range`)
    }
    if (start + READ_CHUNK >= bytes) break
  }
  if (lastChar !== '\n') lines++
  return { bytes, lines }
}

// --- the test ------------------------------------------------------------------

// Servers build status and file URLs from their public base URL (Aidbox and
// Medplum: http://localhost:...), which doesn't resolve inside the compose
// network. Keep the path, take scheme and host from BASE_URL (relative URLs
// are resolved against it too).
const origin = (url) => (url.match(/^https?:\/\/[^/]+/) || [''])[0]
const rebase = (url) =>
  url.startsWith('/') ? origin(__ENV.BASE_URL) + url : origin(__ENV.BASE_URL) + url.slice(origin(url).length)

export function setup() {
  const hdrs = headers()
  // Kick-off headers: $export is asynchronous and the kick-off answers in FHIR
  // JSON. The status poll asks for plain JSON instead (see below).
  hdrs['Accept'] = 'application/fhir+json'
  hdrs['Prefer'] = 'respond-async'
  delete hdrs['Content-Type']

  if (sink()) {
    const leftovers = sink().clear()
    if (leftovers.length) console.log(`${sink().name}: removed ${leftovers.length} objects left over from a previous run`)
  }

  return {
    kickoffUrl: `${__ENV.BASE_URL}${__ENV.EXPORT_PATH || '/$export'}${__ENV.EXPORT_PARAMS ? `?${__ENV.EXPORT_PARAMS}` : ''}`,
    params: { headers: hdrs, timeout: '900s' },
  }
}

const authHeaders = () => {
  const { Authorization } = headers()
  return Authorization ? { Authorization } : {}
}

export default function ({ kickoffUrl, params }) {
  const started = Date.now()

  // GET: the one kick-off form every server takes (Aidbox has no POST at the
  // system level).
  const kickoff = http.get(kickoffUrl, {
    ...params,
    responseType: 'text',
    tags: { name: 'export-kickoff', group: '::export::kickoff' },
  })
  const statusUrl = kickoff.headers['Content-Location'] && rebase(kickoff.headers['Content-Location'])
  if (!check(kickoff, { 'Export kick-off': (r) => r.status === 202 && !!statusUrl })) {
    console.error(`export kick-off ${kickoffUrl}: HTTP ${kickoff.status} ${(kickoff.body || '').slice(0, 500)}`)
    return
  }
  console.log(`export started: ${statusUrl}`)

  let status
  let lastProgress = 0
  let reauthenticated = false
  for (;;) {
    sleep(POLL_INTERVAL)
    // The manifest is plain JSON, not a FHIR resource: the Bulk Data spec has
    // the client ask for application/json when polling. Servers that negotiate
    // on Accept (Pathling) answer application/fhir+json with something else.
    status = http.get(statusUrl, {
      ...params,
      headers: { ...params.headers, Accept: 'application/json' },
      responseType: 'text',
      responseCallback: http.expectedStatuses(200, 202, 401),
      tags: { name: 'export-status', group: '::export::status' },
    })
    // A long export can outlive an OAuth token (Medplum's last an hour):
    // log in again, once — a 401 right after that is a real failure.
    if (status.status === 401 && !reauthenticated) {
      reauthenticated = true
      params = { ...params, headers: { ...params.headers, ...authHeaders() } }
      continue
    }
    reauthenticated = false
    if (status.status !== 202) break

    if (sink() && Date.now() - lastProgress >= PROGRESS_INTERVAL * 1000) {
      lastProgress = Date.now()
      exportProgress.add(totalSize(sink().list()))
    }
  }
  const seconds = (Date.now() - started) / 1000

  if (!check(status, { 'Export completed': (r) => r.status === 200 })) {
    console.error(`export status ${statusUrl}: HTTP ${status.status} ${(status.body || '').slice(0, 500)}`)
    return
  }

  const manifest = JSON.parse(status.body)
  const outputs = manifest.output || []

  // Read everything the export wrote back: its size, and its resources, also
  // per resource type (for the log, to see which types an export has more or
  // fewer of). A sink object's type is that of the manifest entry whose URL
  // names it: the whole key, or else its last segment (Medplum's manifest
  // links to /storage/<id>/<version> for the key binary/<id>/<version>).
  let bytes = 0
  let resources = 0
  const byType = {}
  const count = (type, lines) => {
    resources += lines
    byType[type || '?'] = (byType[type || '?'] || 0) + lines
  }
  if (sink()) {
    const objects = sink().list()
    for (const o of objects) {
      const last = `/${o.key.split('/').pop()}`
      const output = outputs.find((x) => x.url && decoded(x.url).includes(o.key)) ||
        outputs.find((x) => x.url && (decoded(x.url).split('?')[0] + '/').includes(`${last}/`))
      count(output && output.type, readNdjson(sink().url(o.key), {}).lines)
    }
    bytes = totalSize(objects)
    exportFiles.add(objects.length)
  } else {
    // Accept ndjson: asked for FHIR JSON, HAPI wraps the file in a base64 Binary.
    const hdrs = { ...params.headers, Accept: 'application/fhir+ndjson' }
    for (const o of outputs) {
      const file = readNdjson(rebase(o.url), hdrs)
      bytes += file.bytes
      count(o.type, file.lines)
    }
    exportFiles.add(outputs.length)
  }
  exportProgress.add(bytes)
  console.log(`export by type: ${Object.keys(byType).sort().map((t) => `${t}=${byType[t]}`).join(' ')}`)

  // The manifest's own count, where the server gives one (it's optional), as
  // a cross-check of the line count.
  const counted = outputs.every((o) => o.count !== undefined)
  const manifestResources = outputs.reduce((sum, o) => sum + (Number(o.count) || 0), 0)
  if (counted && outputs.length && manifestResources !== resources) {
    console.warn(`export: the manifest counts ${manifestResources} resources, the output has ${resources} lines`)
  }

  check(manifest, {
    'Export has output': () => outputs.length > 0 && bytes > 0 && resources > 0,
    'Export has no errors': () => (manifest.error || []).length === 0,
  })

  exportDuration.add(seconds)
  exportSize.add(bytes)
  exportResources.add(resources)
  exportMBps.add(bytes / MB / seconds)
  exportResourcesPerSecond.add(resources / seconds)

  console.log(
    `export done in ${seconds.toFixed(1)}s: ${outputs.length} manifest files, ` +
    `${resources} resources${counted ? ` (manifest: ${manifestResources})` : ''}, ${(bytes / MB).toFixed(1)} MB, ` +
    `${(bytes / MB / seconds).toFixed(2)} MB/s, ${(resources / seconds).toFixed(0)} resources/s`)

  // Let the server drop the job and whatever it keeps for it. Some servers
  // answer 404 for a job that has already completed; that's fine too.
  http.del(statusUrl, null, {
    ...params,
    responseCallback: http.expectedStatuses(200, 202, 204, 404),
    tags: { name: 'export-delete', group: '::export::delete' },
  })
}

export function teardown() {
  if (sink()) {
    const removed = sink().clear()
    console.log(`${sink().name}: removed ${removed.length} objects (${(totalSize(removed) / MB).toFixed(1)} MB)`)
  }
}
