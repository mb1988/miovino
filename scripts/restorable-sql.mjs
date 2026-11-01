#!/usr/bin/env node
// Turns a `wrangler d1 export` dump into SQL that D1 can actually run back in.
//   node scripts/restorable-sql.mjs backup.sql restore.sql
//   npx wrangler d1 execute <database> --remote --file restore.sql --yes
//
// Why: D1 rejects any single statement over 100 KB (SQLITE_TOOBIG). The app stores a photo with a bound
// parameter, so a big photo goes in fine, but the dump writes it as hex (twice its size) inside one INSERT.
// Any label photo over about 50 KB therefore makes the raw dump impossible to restore.
// Fix: the INSERT carries the first chunk and UPDATEs append the rest. The raw dump stays the backup.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** D1's limit is 100,000 bytes; stay clear of it. Must be even, so a chunk never splits a hex byte. */
export const CHUNK_HEX = 80_000
const MAX_STATEMENT = 90_000

const PHOTO_ROW = /^INSERT INTO "photos" \("id","data","updated_at"\) VALUES\('((?:[^']|'')*)',X'([0-9a-fA-F]*)',(\d+)\);$/

/** @param {string} sql the dump @returns {string} the same dump with oversize rows split up */
export function restorableSql(sql) {
  return sql
    .split('\n')
    .map((line) => {
      if (Buffer.byteLength(line) <= MAX_STATEMENT) return line
      const row = PHOTO_ROW.exec(line)
      // Fail loudly: a dump we can't restore must never look like a passing drill.
      if (!row) throw new Error(`Statement of ${Buffer.byteLength(line)} bytes can't be split (starts: ${line.slice(0, 40)}…)`)
      const [, id, hex, updatedAt] = row
      const out = [`INSERT INTO "photos" ("id","data","updated_at") VALUES('${id}',X'${hex.slice(0, CHUNK_HEX)}',${updatedAt});`]
      // `||` on two blobs gives TEXT in SQLite, so cast back or the photo would no longer be a blob.
      for (let i = CHUNK_HEX; i < hex.length; i += CHUNK_HEX) {
        out.push(`UPDATE "photos" SET "data" = CAST("data" || X'${hex.slice(i, i + CHUNK_HEX)}' AS BLOB) WHERE "id" = '${id}';`)
      }
      return out.join('\n')
    })
    .join('\n')
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, output] = process.argv.slice(2)
  if (!input || !output) {
    console.error('Usage: node scripts/restorable-sql.mjs <dump.sql> <restore.sql>')
    process.exit(1)
  }
  writeFileSync(output, restorableSql(readFileSync(input, 'utf8')))
}
