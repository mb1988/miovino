import { sameWineKey } from './importer'
import { normalizeText } from './knowledge'
import type { Wine, WineWithBottles } from './types'

/** The wine you already have with the same producer, name and vintage, preferring one with bottles in the cellar. */
export function sameWine(cellar: WineWithBottles[], w: { producer: string; name: string; vintage: number | null }) {
  const key = sameWineKey(w)
  return cellar.filter((c) => sameWineKey(c) === key).sort((a, b) => b.inCellar - a.inCellar)[0]
}

/**
 * What a filled-in form adds to a wine you already have: only fields that are still empty there,
 * so nothing is overwritten. Notes you typed are added under the old ones.
 */
export function gapsFrom(have: Wine, typed: Partial<Wine>): Partial<Wine> {
  const patch: Record<string, unknown> = {}
  for (const k of ['country', 'region', 'appellation', 'alcohol', 'drinkFrom', 'drinkTo', 'peakYear', 'barcode', 'marketPrice', 'photo'] as const) {
    if (typed[k] != null && have[k] == null && !(k === 'photo' && have.hasPhoto)) patch[k] = typed[k]
  }
  if (patch.marketPrice != null) patch.marketPriceDate = typed.marketPriceDate
  if (patch.photo) patch.hasPhoto = true
  if (typed.grapes?.length && !have.grapes.length) Object.assign(patch, { grapes: typed.grapes, grapePct: typed.grapePct })
  const notes = typed.personalNotes
  if (notes && !have.personalNotes?.includes(notes)) patch.personalNotes = have.personalNotes ? `${have.personalNotes}\n${notes}` : notes
  return patch as Partial<Wine>
}

/** Finds wines in the cellar that look like the scanned label (exact key first, then fuzzy token overlap). */
export function matchCellar(cellar: WineWithBottles[], r: { producer: string; name: string; vintage: number | null }) {
  const key = sameWineKey(r)
  const exact = cellar.filter((w) => sameWineKey(w) === key)
  if (exact.length) return exact
  const tokens = (s: string) => new Set(normalizeText(s).split(/[^a-z0-9]+/).filter((t) => t.length > 2))
  const target = tokens(`${r.producer} ${r.name}`)
  return cellar
    .map((w) => {
      const t = tokens(`${w.producer} ${w.name}`)
      const overlap = [...target].filter((x) => t.has(x)).length / Math.max(1, Math.min(target.size, t.size))
      return { w, score: overlap + (w.vintage === r.vintage ? 0.2 : 0) }
    })
    .filter((m) => m.score >= 0.6)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((m) => m.w)
}
