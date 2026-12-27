#!/usr/bin/env node
// Cellar CLI for the Hub: reads and changes the LIVE cellar (remote D1) from the command line.
//   npm run cellar -- list [text]                 bottles in the cellar (optionally filtered)
//   npm run cellar -- find <text>                 matching wines, with cellar/drunk counts
//   npm run cellar -- drink <wine> [n]            mark n cellar bottles drunk (+ journal entry, like the app)
//   npm run cellar -- set <wine> <count>          raise (add bottles) or lower (mark extra drunk) to <count>
//   npm run cellar -- add <wine> [n]              add n bottles to an existing wine
//   npm run cellar -- new <producer> <name> <vintage|NV> <type> [n]   add a new wine with n bottles
//   npm run cellar -- photo <wine> <file.jpg>     add a label photo to a wine that has none (never replaces one).
//                                                 Resize to about 600 px first, as the app does, and strip EXIF.
// Options: --date yyyy-mm-dd (drink/add, default today), --price <£> and --location <name> (add/new),
//          --as drunk|gifted|lost (set, when lowering), --dry-run (show what would change, write nothing).
// <wine> = words that must all appear in "producer name vintage" (accents/case ignored), or id:<id prefix>.
//
// Why this is safe for sync: every write is the same upsert the Worker's /api/sync runs (next rev,
// last-write-wins on updated_at), so devices pull it like a change from another phone. updated_at is
// max(now, old + 1), so it always wins over the copy it was based on; `AND rev = <rev we read>` skips the
// write if a device changed that record in the meantime (reported, nothing half-applied to that record).
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DB = 'miovino'
const WINE_TYPES = ['red', 'white', 'rose', 'sparkling', 'dessert', 'fortified', 'orange']
const ID = /^[A-Za-z0-9-]{8,64}$/

// ---------- pure helpers (unit-tested in src/lib/cellarCli.test.ts) ----------

/** SQL string literal; wrangler can't bind parameters, so escape quotes ourselves. */
export function lit(v) {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('Bad number')
    return String(Math.trunc(v))
  }
  return `'${String(v).replace(/'/g, "''")}'`
}

export const norm = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()

export const label = (w) => `${w.producer} - ${w.name} ${w.vintage ?? 'NV'}`

/** Wines whose "producer name vintage" contains every word of the query, or id:<prefix>. */
export function matchWines(wines, query) {
  const q = String(query ?? '').trim()
  if (!q) return wines
  if (q.startsWith('id:')) return wines.filter((w) => w.id.startsWith(q.slice(3)))
  const words = norm(q).split(/\s+/).filter(Boolean)
  return wines.filter((w) => {
    const hay = norm(`${w.producer} ${w.name} ${w.vintage ?? 'NV'}`)
    return words.every((x) => hay.includes(x))
  })
}

/**
 * One upsert, identical to worker/sync.ts plus an optimistic check on the rev we read (null = new record).
 * `requires` ({kind, id, updatedAt}) makes the write happen only if that other record now has exactly that
 * updated_at, i.e. our own earlier write in the same batch was kept (so a journal entry never lands alone).
 */
export function upsertSql(kind, id, data, updatedAt, expectRev, requires) {
  if (!ID.test(id)) throw new Error('Bad id')
  const guard = expectRev == null ? 'records.rev IS NULL' : `records.rev = ${lit(expectRev)}`
  const need = requires
    ? `EXISTS (SELECT 1 FROM records WHERE kind = ${lit(requires.kind)} AND id = ${lit(requires.id)} AND updated_at = ${lit(requires.updatedAt)})`
    : '1'
  return `INSERT INTO records (kind, id, data, updated_at, deleted, rev) SELECT ${lit(kind)}, ${lit(id)}, ${lit(JSON.stringify(data))}, ${lit(updatedAt)}, 0, (SELECT COALESCE(MAX(rev), 0) + 1 FROM records) WHERE ${need} ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted, rev = excluded.rev WHERE excluded.updated_at > records.updated_at AND ${guard};`
}

/** A timestamp newer than both now and the record's current one. */
export const bump = (now, old) => Math.max(now, (old ?? 0) + 1)

/**
 * Plans the writes for marking `n` cellar bottles of `wine` as `status`. Records come from the DB as
 * {id, rev, updatedAt, data}. A drunk bottle also gets a journal entry (tasting), like the app does.
 */
export function planOut(wine, bottles, n, { status = 'drunk', date, now }) {
  const cellar = bottles.filter((b) => b.data.wineId === wine.id && b.data.status === 'cellar')
  if (n < 1 || !Number.isInteger(n)) throw new Error('Count must be a whole number of at least 1')
  if (n > cellar.length) throw new Error(`Only ${cellar.length} bottle(s) of ${label(wine)} in the cellar`)
  // Bottles without a rack slot go first, so the rack map changes as little as possible.
  const pick = [...cellar].sort((a, b) => (a.data.slot ? 1 : 0) - (b.data.slot ? 1 : 0)).slice(0, n)
  const writes = []
  for (const b of pick) {
    const ts = bump(now, b.updatedAt)
    const next = { ...b.data, id: b.id, status, updatedAt: ts }
    delete next.slot
    next.consumedAt = date // the app sets it for drunk, gifted and lost alike (value chart, timeline)
    let tasting
    if (status === 'drunk') {
      const tid = randomUUID()
      tasting = { kind: 'tastings', id: tid, rev: null, data: { wineId: wine.id, bottleId: b.id, date, createdAt: now, id: tid, updatedAt: now }, updatedAt: now }
      tasting.requires = { kind: 'bottles', id: b.id, updatedAt: ts }
      next.tastingId = tid
    }
    writes.push({ kind: 'bottles', id: b.id, rev: b.rev, data: next, updatedAt: ts })
    if (tasting) writes.push(tasting)
  }
  return writes
}

/** Plans `n` new cellar bottles; purchase/location details copy the newest existing bottle unless given. */
export function planAdd(wine, bottles, n, { date, now, price, location }) {
  if (n < 1 || !Number.isInteger(n) || n > 100) throw new Error('Count must be a whole number from 1 to 100')
  const last = bottles.filter((b) => b.data.wineId === wine.id).sort((a, b) => (b.data.createdAt ?? 0) - (a.data.createdAt ?? 0))[0]?.data
  const base = { status: 'cellar', wineId: wine.id, createdAt: now, purchaseDate: date }
  if (price != null) base.purchasePrice = price
  else if (last?.purchasePrice != null) base.purchasePrice = last.purchasePrice
  if (location) base.location = location
  else if (last?.location) base.location = last.location
  return Array.from({ length: n }, () => {
    const id = randomUUID()
    return { kind: 'bottles', id, rev: null, data: { ...base, id, updatedAt: now }, updatedAt: now }
  })
}

/** A location record for a new name, like the app's ensureLocation(); [] if it already exists. */
export function planLocation(name, locations, now) {
  if (!name || locations.some((l) => l.data.name === name)) return []
  const id = randomUUID()
  return [{ kind: 'locations', id, rev: null, data: { name, order: locations.length, id, updatedAt: now }, updatedAt: now }]
}

/** A new wine with the same defaults the app uses. */
export function newWine({ producer, name, vintage, type, now }) {
  if (!producer || !name) throw new Error('Producer and name are required')
  if (!WINE_TYPES.includes(type)) throw new Error(`Type must be one of: ${WINE_TYPES.join(', ')}`)
  const v = /^nv$/i.test(String(vintage)) ? null : Number(vintage)
  if (v !== null && !(Number.isInteger(v) && v > 1800 && v < 2200)) throw new Error('Vintage must be a year or NV')
  const id = randomUUID()
  return { id, rev: null, updatedAt: now, data: { producer, name, vintage: v, type, grapes: [], bottleSize: 750, external: [], favourite: false, tags: [], createdAt: now, id, updatedAt: now } }
}

const MAX_PHOTO = 1_500_000 // the Worker's limit
const PHOTO_CHUNK = 40_000 // bytes per statement: hex doubles it and D1 caps a statement at 100 KB

/**
 * The statements that store a photo as PUT /api/photo does, in pieces. An existing row is left alone: the insert
 * does nothing, and the appends only touch the row carrying our own timestamp.
 */
export function photoSql(id, bytes, ts) {
  if (!ID.test(id)) throw new Error('Bad id')
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new Error('The photo must be a JPEG')
  if (bytes.length > MAX_PHOTO) throw new Error('Photo too large: resize it to about 600 px first')
  const chunk = (i) => `X'${bytes.subarray(i, i + PHOTO_CHUNK).toString('hex')}'`
  const out = [`INSERT INTO photos (id, data, updated_at) VALUES (${lit(id)}, ${chunk(0)}, ${lit(ts)}) ON CONFLICT (id) DO NOTHING;`]
  for (let i = PHOTO_CHUNK; i < bytes.length; i += PHOTO_CHUNK) out.push(`UPDATE photos SET data = CAST(data || ${chunk(i)} AS BLOB) WHERE id = ${lit(id)} AND updated_at = ${lit(ts)};`)
  return out
}

// ---------- D1 access (wrangler, never prints credentials) ----------

function d1(sql, write = false) {
  const bin = join(ROOT, 'node_modules', '.bin', 'wrangler')
  let out
  try {
    out = execFileSync(bin, ['d1', 'execute', DB, '--remote', '--json', '--command', sql], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 })
  } catch (e) {
    const msg = String(e.stdout || e.stderr || e.message).split('\n').filter((l) => /error/i.test(l)).slice(0, 3).join(' ')
    throw new Error(`D1 query failed: ${msg || 'see wrangler login'}${write ? '. The change MAY already be saved: run "find" before trying again.' : ''}`)
  }
  try {
    return JSON.parse(out.slice(out.indexOf('[')))
  } catch {
    throw new Error(`Could not read the D1 reply${write ? '. The change MAY already be saved: run "find" before trying again.' : ''}`)
  }
}

function load() {
  const [res] = d1("SELECT kind, id, rev, updated_at, data FROM records WHERE kind IN ('wines','bottles','locations') AND deleted = 0")
  const wines = []
  const bottles = []
  const locations = []
  for (const r of res.results) {
    const rec = { id: r.id, rev: r.rev, updatedAt: r.updated_at, data: JSON.parse(r.data) }
    if (r.kind === 'wines') wines.push({ ...rec.data, id: r.id, _rec: rec })
    else if (r.kind === 'locations') locations.push(rec)
    else bottles.push(rec)
  }
  return { wines, bottles, locations }
}

/** Runs the writes in one request (D1 runs it as one transaction) and returns how many were kept. */
function apply(writes) {
  const sql = writes.map((w) => upsertSql(w.kind, w.id, w.data, w.updatedAt, w.rev, w.requires)).join('\n')
  const results = d1(sql, true)
  return results.reduce((n, r) => n + (r.meta?.changes > 0 ? 1 : 0), 0)
}

/** Stores the photo, reads it back, then tells devices the wine has one (same order as the app: photo first). */
function addPhoto(wine, file, dry, now) {
  const bytes = readFileSync(file)
  photoSql(wine.id, bytes, now) // fail early on a bad file
  const has = () => d1(`SELECT updated_at, hex(data) AS hex FROM photos WHERE id = ${lit(wine.id)}`)[0].results[0]
  const same = (row) => row.hex.toLowerCase() === bytes.toString('hex')
  if (wine.hasPhoto) throw new Error(`${label(wine)} already has a photo; it is not replaced`)
  const earlier = has()
  if (earlier && !same(earlier)) throw new Error(`${label(wine)} already has a different photo stored; it is not replaced`)
  if (dry) return console.log(`DRY RUN, nothing written. Planned: add a ${Math.round(bytes.length / 1024)} KB photo to ${label(wine)}.`)

  // The same photo already there means an earlier run stopped before the last step: just finish it.
  if (!earlier) upload(wine.id, bytes, now, has, same)
  const rec = wine._rec
  const ts = bump(now, rec.updatedAt)
  if (!apply([{ kind: 'wines', id: wine.id, rev: rec.rev, data: { ...rec.data, id: wine.id, hasPhoto: true, updatedAt: ts }, updatedAt: ts }])) {
    throw new Error('A device changed this wine at the same time. The photo is stored: run the same command again to finish.')
  }
  console.log(`Done: added a photo to ${label(wine)} (${bytes.length} bytes, read back identical). Phones fetch it on their next sync.`)
}

function upload(id, bytes, now, has, same) {
  const dir = join(ROOT, 'data') // gitignored
  const sql = join(dir, `.photo-${randomUUID()}.sql`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(sql, photoSql(id, bytes, now).join('\n') + '\n')
  try {
    execFileSync(join(ROOT, 'node_modules', '.bin', 'wrangler'), ['d1', 'execute', DB, '--remote', '--file', sql, '--yes'], { cwd: ROOT, stdio: 'pipe' })
    const stored = has()
    if (stored?.updated_at !== now || !same(stored)) throw new Error('the stored bytes differ from the file')
  } catch (e) {
    const why = String(e.stderr || e.stdout || e.message).split('\n').filter((l) => /error|differ/i.test(l)).slice(0, 3).join(' ')
    try {
      d1(`DELETE FROM photos WHERE id = ${lit(id)} AND updated_at = ${lit(now)}`, true) // only our own half-written row
    } catch {
      /* offline: a leftover partial row is reported by the next run as a different photo */
    }
    throw new Error(`The photo was not stored (${why || 'see wrangler login'}). The wine is unchanged; try again.`)
  } finally {
    rmSync(sql, { force: true })
  }
}

// ---------- CLI ----------

function counts(wine, bottles) {
  const c = { cellar: 0, drunk: 0, other: 0, locations: new Set() }
  for (const b of bottles) {
    if (b.data.wineId !== wine.id) continue
    if (b.data.status === 'cellar') {
      c.cellar++
      if (b.data.location || b.data.slot) c.locations.add([b.data.location, b.data.slot].filter(Boolean).join(' '))
    } else if (b.data.status === 'drunk') c.drunk++
    else c.other++
  }
  return c
}

function show(wines, bottles, { onlyCellar }) {
  const rows = wines
    .map((w) => ({ w, c: counts(w, bottles) }))
    .filter((r) => !onlyCellar || r.c.cellar > 0)
    .sort((a, b) => label(a.w).localeCompare(label(b.w)))
  for (const { w, c } of rows) {
    const where = c.locations.size ? `  [${[...c.locations].join(', ')}]` : ''
    const extra = onlyCellar ? '' : `, drunk ${c.drunk}${c.other ? `, gone ${c.other}` : ''}`
    console.log(`${c.cellar} bottle(s)  ${label(w)}  (${w.type}${extra})  id:${w.id.slice(0, 8)}${where}`)
  }
  const total = rows.reduce((n, r) => n + r.c.cellar, 0)
  console.log(`-- ${rows.length} wine(s), ${total} bottle(s) in the cellar`)
}

function one(wines, query) {
  const m = matchWines(wines, query)
  if (m.length === 1) return m[0]
  if (!m.length) throw new Error(`No wine matches "${query}"`)
  throw new Error(`"${query}" matches ${m.length} wines, be more specific or use id:<prefix>:\n${m.map((w) => `  ${label(w)}  id:${w.id.slice(0, 8)}`).join('\n')}`)
}

const OPTIONS = ['date', 'price', 'location', 'as']

export function parseArgs(argv) {
  const pos = []
  const opt = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') opt.dry = true
    else if (a.startsWith('-')) {
      // Strict: a typo like --dryrun must never fall through to a live write.
      const k = a.slice(2)
      if (!a.startsWith('--') || !OPTIONS.includes(k)) throw new Error(`Unknown option ${a} (allowed: --dry-run, ${OPTIONS.map((o) => `--${o}`).join(', ')})`)
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`)
      opt[k] = v
    }
    else pos.push(a)
  }
  return { pos, opt }
}

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' })
const intArg = (s, dflt) => (s === undefined ? dflt : /^\d+$/.test(s) ? Number(s) : NaN)

function commit(writes, dry, what) {
  if (dry) {
    console.log(`DRY RUN, nothing written. Planned: ${what} (${writes.length} record change(s)).`)
    return
  }
  const kept = apply(writes)
  if (kept === writes.length) console.log(`Done: ${what}. Phones pick it up on their next sync.`)
  else console.log(`WARNING: only ${kept} of ${writes.length} changes were kept (a device changed these bottles at the same time). Check with "find" and retry.`)
}

export function main(argv) {
  const { pos, opt } = parseArgs(argv)
  const [cmd, ...rest] = pos
  const now = Date.now()
  const date = opt.date ?? today()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date must be yyyy-mm-dd')
  const price = opt.price === undefined ? undefined : Number(opt.price)
  if (price !== undefined && !(price >= 0)) throw new Error('--price must be a number')
  const location = opt.location?.trim() || undefined

  if (cmd === 'list' || cmd === 'find') {
    if (cmd === 'find' && !rest.length) throw new Error('Usage: find <text>')
    const { wines, bottles } = load()
    return show(matchWines(wines, rest.join(' ')), bottles, { onlyCellar: cmd === 'list' })
  }
  if (cmd === 'photo') {
    const [query, file] = rest
    if (!query || !file) throw new Error('Usage: photo <wine> <file.jpg>')
    return addPhoto(one(load().wines, query), file, opt.dry, now)
  }
  if (cmd === 'drink' || cmd === 'add' || cmd === 'set') {
    const [query, nStr] = rest
    if (!query) throw new Error(`Usage: ${cmd} <wine> ${cmd === 'set' ? '<count>' : '[n]'}`)
    const n = intArg(nStr, cmd === 'set' ? undefined : 1)
    if (!Number.isInteger(n)) throw new Error('Count must be a whole number')
    const { wines, bottles, locations } = load()
    const w = one(wines, query)
    const have = counts(w, bottles).cellar
    let writes
    let what
    if (cmd === 'drink') {
      writes = planOut(w, bottles, n, { status: 'drunk', date, now })
      what = `marked ${n} bottle(s) of ${label(w)} drunk on ${date}, ${have - n} left`
    } else if (cmd === 'add') {
      writes = [...planAdd(w, bottles, n, { date, now, price, location }), ...planLocation(location, locations, now)]
      what = `added ${n} bottle(s) of ${label(w)}, ${have + n} in the cellar`
    } else {
      const status = opt.as ?? 'drunk'
      if (!['drunk', 'gifted', 'lost'].includes(status)) throw new Error('--as must be drunk, gifted or lost')
      if (n === have) return console.log(`Nothing to do: ${label(w)} already has ${have} bottle(s).`)
      writes = n > have ? [...planAdd(w, bottles, n - have, { date, now, price, location }), ...planLocation(location, locations, now)] : planOut(w, bottles, have - n, { status, date, now })
      what = `set ${label(w)} from ${have} to ${n} bottle(s)${n < have ? ` (${have - n} marked ${status})` : ''}`
    }
    return commit(writes, opt.dry, what)
  }
  if (cmd === 'new') {
    const [producer, name, vintage, type, nStr] = rest
    const n = intArg(nStr, 1)
    const wine = newWine({ producer, name, vintage, type, now })
    const w = { ...wine.data, id: wine.id }
    const { wines, locations } = load()
    const dupes = wines.filter((x) => norm(label(x)) === norm(label(w)))
    if (dupes.length) throw new Error(`${label(w)} already exists (id:${dupes[0].id.slice(0, 8)}); use "add" instead`)
    const writes = [{ kind: 'wines', ...wine }, ...planAdd(w, [], n, { date, now, price, location }), ...planLocation(location, locations, now)]
    return commit(writes, opt.dry, `added new wine ${label(w)} with ${n} bottle(s)`)
  }
  console.log('Usage: npm run cellar -- list [text] | find <text> | drink <wine> [n] | set <wine> <count> | add <wine> [n] | new <producer> <name> <vintage|NV> <type> [n] | photo <wine> <file.jpg>  [--date yyyy-mm-dd] [--price £] [--location name] [--as drunk|gifted|lost] [--dry-run]')
  if (cmd) process.exitCode = 2
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(`Error: ${e.message}`)
    process.exitCode = 1
  }
}
