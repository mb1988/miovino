import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { addWineWithBottles, loadCellar, logDrunk, MioVinoDB, updateTasting } from './db'
import { sameWine } from './match'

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
})
