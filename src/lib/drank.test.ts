import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { addWineWithBottles, loadCellar, logDrunk, MioVinoDB, undoDrunk, updateTasting } from './db'
import { gapsFrom, sameWine } from './match'

const vietti = { producer: 'Vietti', name: 'Barolo', vintage: 2019, type: 'red' as const, grapes: [], external: [], tags: [], favourite: false, bottleSize: 750 }

describe('just drank it', () => {
  it('a new wine goes to the journal and never into the cellar', async () => {
    const database = new MioVinoDB('drank-new')
    const { tastingId } = await logDrunk(vietti, { location: 'Rack A', purchasePrice: 30 }, 0, database)
    const [wine] = await loadCellar(database)
    expect(wine.inCellar).toBe(0)
    expect(wine.bottles).toHaveLength(1)
    expect(wine.bottles[0]).toMatchObject({ status: 'drunk', purchasePrice: 30, tastingId })
    expect(wine.bottles[0].location).toBeUndefined()
    expect(wine.tastings).toHaveLength(1)

    await updateTasting(tastingId, { date: '2026-01-02', rating: 4 }, database)
    const [after] = await loadCellar(database)
    expect(after.tastings[0]).toMatchObject({ date: '2026-01-02', rating: 4 })
    expect(after.bottles[0].consumedAt).toBe('2026-01-02')
  })

  it('another bottle of a wine in the cellar leaves the cellar bottles alone', async () => {
    const database = new MioVinoDB('drank-existing')
    const id = await addWineWithBottles(vietti, 2, {}, database)
    const found = sameWine(await loadCellar(database), { producer: 'vietti', name: 'Barolo', vintage: 2019 })
    expect(found?.id).toBe(id)
    expect(sameWine(await loadCellar(database), { ...vietti, vintage: 2018 })).toBeUndefined()
    await logDrunk(id, {}, 0, database)
    const wines = await loadCellar(database)
    expect(wines).toHaveLength(1)
    expect(wines[0].inCellar).toBe(2)
    expect(wines[0].bottles).toHaveLength(3)
  })

  it('undo removes the entry and a wine the tap created, but never a wine or bottle you had', async () => {
    const database = new MioVinoDB('drank-undo')
    const first = await logDrunk(vietti, {}, 0, database)
    expect(await undoDrunk(first.tastingId, database)).toBe(true)
    expect(await loadCellar(database)).toEqual([])

    const id = await addWineWithBottles(vietti, 1, {}, database)
    await new Promise((r) => setTimeout(r, 5))
    const again = await logDrunk(id, {}, 0, database)
    expect(await undoDrunk(again.tastingId, database)).toBe(false)
    const [wine] = await loadCellar(database)
    expect([wine.bottles.length, wine.inCellar, wine.tastings.length]).toEqual([1, 1, 0])
  })

  it('typed details only fill what the wine lacks', () => {
    const have = { ...vietti, region: 'Piedmont', personalNotes: 'From Alba', createdAt: 0 }
    expect(gapsFrom(have, { region: 'Tuscany', country: 'Italy', personalNotes: 'Great' })).toEqual({ country: 'Italy', personalNotes: 'From Alba\nGreat' })
  })
})
