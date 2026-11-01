import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'

const { restorableSql } = await import(new URL('../../scripts/restorable-sql.mjs', import.meta.url).href)

const SCHEMA = 'CREATE TABLE photos (id TEXT PRIMARY KEY, data BLOB NOT NULL, updated_at INTEGER NOT NULL);'
const row = (id: string, bytes: Uint8Array, at: number) =>
  `INSERT INTO "photos" ("id","data","updated_at") VALUES('${id}',X'${Buffer.from(bytes).toString('hex')}',${at});`

const longest = (sql: string) => Math.max(...sql.split('\n').map((l) => Buffer.byteLength(l)))

describe('restorableSql', () => {
  it('leaves a dump with no oversize statements exactly as it was', () => {
    const dump = [SCHEMA, row('w1', randomBytes(100), 1), ''].join('\n')
    expect(restorableSql(dump)).toBe(dump)
  })

  it.each([66_700, 120_000, 150_000])('restores a %d byte photo byte for byte, under the D1 statement limit', (size) => {
    const photo = randomBytes(size)
    photo.fill(0, 10, 20) // NUL bytes: the case that breaks if the value ever passes through as TEXT
    const sql = restorableSql([SCHEMA, row('w2', photo, 7)].join('\n'))
    expect(longest(sql)).toBeLessThan(100_000)

    const db = new DatabaseSync(':memory:')
    db.exec(sql)
    const got = db.prepare(`SELECT data, typeof(data) AS kind, length(data) AS len, updated_at FROM photos WHERE id = 'w2'`).get() as {
      data: Uint8Array
      kind: string
      len: number
      updated_at: number
    }
    expect(got.kind).toBe('blob')
    expect(got.len).toBe(size)
    expect(got.updated_at).toBe(7)
    expect(Buffer.from(got.data).equals(photo)).toBe(true)
  })

  it('keeps a quote in the id of a split photo', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(restorableSql([SCHEMA, row(`w''1`, randomBytes(70_000), 1)].join('\n')))
    expect(db.prepare(`SELECT length(data) AS len FROM photos WHERE id = 'w''1'`).get()).toEqual({ len: 70_000 })
  })

  it('refuses an oversize statement it cannot split', () => {
    expect(() => restorableSql(`INSERT INTO "records" VALUES('${'x'.repeat(100_000)}');`)).toThrow(/can't be split/)
  })
})
