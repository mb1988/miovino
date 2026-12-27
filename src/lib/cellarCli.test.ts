import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { sync } from '../../worker/sync'
import type { Db, Stmt } from '../../worker/sync'

// The Hub's cellar CLI (scripts/cellar.mjs) writes straight to D1; these tests run its SQL on real SQLite
// with the real migrations and then pull through the Worker's sync code, as a phone would.
const cli = await import(new URL('../../scripts/cellar.mjs', import.meta.url).href)

function freshDb() {
  const raw = new DatabaseSync(':memory:')
  for (const f of readdirSync(new URL('../../migrations/', import.meta.url)).sort()) raw.exec(readFileSync(new URL(`../../migrations/${f}`, import.meta.url), 'utf8'))
  return raw
}

function asD1(raw: DatabaseSync): Db {
  const stmt = (sql: string, params: unknown[] = []): Stmt => ({
    bind: (...v: unknown[]) => stmt(sql, v),
    all: async <T,>() => ({ results: raw.prepare(sql).all(...(params as never[])) as T[] }),
    run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...(params as never[])).changes) } }),
  })
  return { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) }
}

type Rec = { id: string; rev: number; updatedAt: number; data: Record<string, unknown> }
function put(raw: DatabaseSync, kind: string, data: Record<string, unknown>, updatedAt = 1000) {
  raw.prepare("INSERT INTO records (kind, id, data, updated_at, deleted, rev) VALUES (?, ?, ?, ?, 0, (SELECT COALESCE(MAX(rev),0)+1 FROM records))").run(kind, data.id as string, JSON.stringify(data), updatedAt)
}
function read(raw: DatabaseSync, kind: string): Rec[] {
  return (raw.prepare('SELECT id, rev, updated_at, data FROM records WHERE kind = ? AND deleted = 0').all(kind) as { id: string; rev: number; updated_at: number; data: string }[]).map((r) => ({
    id: r.id,
    rev: r.rev,
    updatedAt: r.updated_at,
    data: JSON.parse(r.data),
  }))
}
function run(raw: DatabaseSync, writes: { kind: string; id: string; data: unknown; updatedAt: number; rev: number | null; requires?: unknown }[]) {
  let kept = 0
  raw.exec('BEGIN')
  for (const w of writes) kept += Number(raw.prepare(cli.upsertSql(w.kind, w.id, w.data, w.updatedAt, w.rev, w.requires)).run().changes) > 0 ? 1 : 0
  raw.exec('COMMIT')
  return kept
}

const WINE = { id: 'wine-0001-aaaa', producer: 'Mazzei - Fonterutoli', name: 'Concerto di Fonterutoli', vintage: 2019, type: 'red' }
const bottle = (n: number, extra = {}) => ({ id: `bott-000${n}-bbbb`, wineId: WINE.id, status: 'cellar', createdAt: 1, location: 'Rack', ...extra })

describe('cellar CLI', () => {
  it('matches wines on every word, ignoring accents and case', () => {
    const wines = [WINE, { ...WINE, id: 'wine-0002-aaaa', name: 'Siepi', vintage: 2018 }, { ...WINE, id: 'x-rose-0003', producer: 'Château Rosé', name: 'Z', vintage: null }]
    expect(cli.matchWines(wines, 'mazzei concerto').map((w: { id: string }) => w.id)).toEqual(['wine-0001-aaaa'])
    expect(cli.matchWines(wines, 'chateau NV')).toHaveLength(1)
    expect(cli.matchWines(wines, 'id:wine-0002')).toHaveLength(1)
    expect(cli.matchWines(wines, 'mazzei')).toHaveLength(2)
  })

  it('escapes quotes so text cannot break out of the SQL string', () => {
    expect(cli.lit("O'Neil'); DROP TABLE records;--")).toBe("'O''Neil''); DROP TABLE records;--'")
    const raw = freshDb()
    put(raw, 'wines', { ...WINE, name: "D'Alessandro" })
    expect(read(raw, 'wines')[0].data.name).toBe("D'Alessandro")
    expect(() => cli.upsertSql('bottles', "bad'id", {}, 1, null)).toThrow()
  })

  it('drink: marks bottles drunk with a journal entry, and a phone pulls it via /api/sync', async () => {
    const raw = freshDb()
    put(raw, 'wines', WINE)
    for (const n of [1, 2, 3]) put(raw, 'bottles', bottle(n, n === 1 ? { slot: 'B3' } : {}))
    const cursorBefore = 4
    const writes = cli.planOut({ ...WINE }, read(raw, 'bottles'), 1, { date: '2026-11-21', now: 5000 })
    expect(run(raw, writes)).toBe(2)
    const bottles = read(raw, 'bottles')
    expect(bottles.filter((b) => b.data.status === 'cellar')).toHaveLength(2)
    const drunk = bottles.find((b) => b.data.status === 'drunk')!
    expect(drunk.data.slot).toBeUndefined() // racked bottle kept; an unracked one was used
    expect(drunk.id).not.toBe('bott-0001-bbbb')
    expect(drunk.data).toMatchObject({ consumedAt: '2026-11-21', updatedAt: 5000 })
    expect(read(raw, 'tastings')[0].data).toMatchObject({ wineId: WINE.id, bottleId: drunk.id, date: '2026-11-21' })

    const res = await sync(asD1(raw), { cursor: cursorBefore, changes: [] })
    expect(res.changes.map((c) => c.kind).sort()).toEqual(['bottles', 'tastings'])
    expect(res.changes.find((c) => c.kind === 'bottles')).toMatchObject({ id: drunk.id, updatedAt: 5000, deleted: false })
    expect(res.cursor).toBe(6)
  })

  it('always wins over the copy it read, even if that copy has a future timestamp', () => {
    const raw = freshDb()
    put(raw, 'wines', WINE)
    put(raw, 'bottles', bottle(1), 9_000_000)
    expect(run(raw, cli.planOut(WINE, read(raw, 'bottles'), 1, { status: 'gifted', date: '2026-11-21', now: 5000 }))).toBe(1)
    expect(read(raw, 'bottles')[0]).toMatchObject({ updatedAt: 9_000_001, data: { status: 'gifted' } })
    expect(read(raw, 'tastings')).toHaveLength(0)
  })

  it('skips a bottle (and its journal entry) that a phone changed after we read it', () => {
    const raw = freshDb()
    put(raw, 'wines', WINE)
    put(raw, 'bottles', bottle(1))
    const writes = cli.planOut(WINE, read(raw, 'bottles'), 1, { date: '2026-11-21', now: 5000 })
    // A phone syncs an edit in between (newer rev, older clock than ours).
    raw.prepare("UPDATE records SET rev = 99, updated_at = 2000, data = json_set(data, '$.location', 'Fridge') WHERE kind = 'bottles'").run()
    expect(run(raw, writes)).toBe(0)
    expect(read(raw, 'bottles')[0].data).toMatchObject({ status: 'cellar', location: 'Fridge' })
    expect(read(raw, 'tastings')).toHaveLength(0)
  })

  it('gifted/lost bottles get consumedAt (value chart, timeline) but no journal entry', () => {
    const w = cli.planOut(WINE, [{ id: 'bott-0001-bbbb', rev: 1, updatedAt: 1, data: bottle(1) }], 1, { status: 'lost', date: '2026-11-20', now: 5 })
    expect(w).toHaveLength(1)
    expect(w[0].data).toMatchObject({ status: 'lost', consumedAt: '2026-11-20' })
    expect(w[0].data.tastingId).toBeUndefined()
  })

  it('rejects unknown or value-less options, so a typo never becomes a live write', () => {
    expect(() => cli.parseArgs(['drink', 'x', '--dryrun', '2'])).toThrow(/Unknown option/)
    expect(() => cli.parseArgs(['drink', 'x', '--date'])).toThrow(/needs a value/)
    expect(cli.parseArgs(['drink', 'x', '2', '--dry-run', '--date', '2026-11-21'])).toEqual({ pos: ['drink', 'x', '2'], opt: { dry: true, date: '2026-11-21' } })
  })

  it('adds a location record only for a new location name', () => {
    const locs = [{ id: 'loc-0001-aaaa', rev: 1, updatedAt: 1, data: { name: 'Rack', order: 0 } }]
    expect(cli.planLocation('Rack', locs, 5)).toEqual([])
    expect(cli.planLocation('Fridge', locs, 5)[0]).toMatchObject({ kind: 'locations', data: { name: 'Fridge', order: 1 } })
  })

  it('refuses to drink more bottles than are in the cellar', () => {
    expect(() => cli.planOut(WINE, [{ id: 'bott-0001-bbbb', rev: 1, updatedAt: 1, data: bottle(1) }], 2, { date: '2026-11-21', now: 1 })).toThrow(/Only 1/)
  })

  it('add and new: create cellar bottles that copy the last purchase details', () => {
    const raw = freshDb()
    put(raw, 'wines', WINE)
    put(raw, 'bottles', bottle(1, { purchasePrice: 32 }))
    expect(run(raw, cli.planAdd(WINE, read(raw, 'bottles'), 2, { date: '2026-11-21', now: 5000 }))).toBe(2)
    const added = read(raw, 'bottles').filter((b) => b.id !== 'bott-0001-bbbb')
    expect(added).toHaveLength(2)
    expect(added[0].data).toMatchObject({ status: 'cellar', wineId: WINE.id, purchasePrice: 32, location: 'Rack', purchaseDate: '2026-11-21' })

    const w = cli.newWine({ producer: 'Ca\' Marcanda', name: 'Promis', vintage: 'NV', type: 'red', now: 6000 })
    expect(w.data).toMatchObject({ vintage: null, grapes: [], external: [], tags: [], favourite: false, bottleSize: 750 })
    expect(run(raw, [{ kind: 'wines', ...w }])).toBe(1)
    expect(() => cli.newWine({ producer: 'X', name: 'Y', vintage: 2019, type: 'blue', now: 1 })).toThrow(/Type/)
  })

  it('stores a photo in pieces, byte for byte, and never over an existing one', () => {
    const raw = freshDb()
    const jpeg = Buffer.alloc(100_000, 7)
    jpeg.set([0xff, 0xd8, 0xff])
    const store = (bytes: Buffer, ts: number) => {
      const statements: string[] = cli.photoSql(WINE.id, bytes, ts)
      expect(Math.max(...statements.map((s) => s.length))).toBeLessThan(100_000)
      for (const s of statements) raw.exec(s)
      return Buffer.from((raw.prepare('SELECT data FROM photos WHERE id = ?').get(WINE.id) as { data: Uint8Array }).data)
    }
    expect(store(jpeg, 1000).equals(jpeg)).toBe(true)
    expect(store(Buffer.from([0xff, 0xd8, 0xff, 1]), 2000).equals(jpeg)).toBe(true)
    expect(() => cli.photoSql(WINE.id, Buffer.from('not a photo'), 1)).toThrow('JPEG')
  })
})
