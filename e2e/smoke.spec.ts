import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'

/** Fakes the Worker: signed in, nothing to sync. Tests can add routes before calling this. */
async function mockServer(page: Page) {
  await page.route('**/api/**', (route) => {
    const url = route.request().url()
    if (url.includes('/api/health')) return route.fulfill({ json: { ok: true, authenticated: true, devices: 1, scan: false } })
    if (url.includes('/api/sync')) return route.fulfill({ json: { cursor: 0, changes: [], more: false, accepted: 0 } })
    return route.fulfill({ status: 404, json: { error: 'not mocked' } })
  })
}

/** Writes records straight into the app's IndexedDB, then reloads so the app reads them. */
async function seed(page: Page, data: Record<string, object[]>) {
  await page.goto('/')
  await page.evaluate(
    (data) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('miovino2')
        open.onsuccess = () => {
          const tx = open.result.transaction(Object.keys(data), 'readwrite')
          for (const [store, rows] of Object.entries(data)) for (const row of rows) tx.objectStore(store).put(row)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        }
      }),
    data,
  )
  await page.reload()
}

const now = Date.now()
const daysAgo = (n: number) => new Date(now - n * 86_400_000).toISOString().slice(0, 10)
const wine = (id: string, extra: object = {}) => ({ id, producer: 'Gaja', name: 'Barbaresco', vintage: 2016, type: 'red', grapes: ['Nebbiolo'], external: [], tags: [], favourite: false, bottleSize: 750, drinkFrom: 2022, drinkTo: 2030, createdAt: now, updatedAt: now, ...extra })

test.beforeEach(async ({ page }) => {
  await mockServer(page)
  await page.addInitScript(() => localStorage.setItem('miovino.lang', 'en'))
})

test('add a wine by hand, drink a bottle, find it in the journal', async ({ page }) => {
  await page.goto('/add/manual')
  await page.getByPlaceholder('e.g. Giacomo Fenocchio').fill('Vietti')
  await page.getByPlaceholder('e.g. Barolo Villero').fill('Barolo Castiglione')
  await page.locator('select').first().selectOption('2019')
  await page.getByRole('button', { name: /Add to cellar/ }).click()

  await expect(page.getByRole('heading', { name: 'Barolo Castiglione' })).toBeVisible()
  await page.getByRole('button', { name: /Drink a bottle/ }).click()
  await page.getByRole('button', { name: '4 stars', exact: true }).click()
  await page.getByPlaceholder('Opened up after 30 min. Black cherry, leather, cedar…').fill('Tar and roses.')
  await page.getByRole('button', { name: /Save & mark bottle as drunk/ }).click()

  await expect(page.getByText('None left in the cellar.')).toBeVisible()
  await page.getByRole('link', { name: 'Journal' }).click()
  await expect(page.getByText('“Tar and roses.”')).toBeVisible()
})

test('just drank it: straight to the journal, never a cellar bottle', async ({ page }) => {
  await page.goto('/add/manual')
  await page.getByPlaceholder('e.g. Giacomo Fenocchio').fill('Vietti')
  await page.getByPlaceholder('e.g. Barolo Villero').fill('Barolo Castiglione')
  await page.locator('select').first().selectOption('2019')
  await page.getByRole('button', { name: 'Just drank it' }).click()
  await expect(page.getByText('Saved to your journal. Add your rating and notes.')).toBeVisible()
  await page.getByRole('button', { name: '4 stars', exact: true }).click()
  await page.getByPlaceholder('Opened up after 30 min. Black cherry, leather, cedar…').fill('Tar and roses.')
  await page.getByRole('button', { name: 'Save to journal' }).click()
  await expect(page.getByText('None left in the cellar.')).toBeVisible()
  await page.getByRole('link', { name: 'Edit entry' }).click()
  await expect(page.getByPlaceholder('Opened up after 30 min. Black cherry, leather, cedar…')).toHaveValue('Tar and roses.')
  await page.getByRole('button', { name: 'Save to journal' }).click()
  await page.getByRole('link', { name: 'Journal' }).click()
  await expect(page.getByText('“Tar and roses.”')).toHaveCount(1)
})

test('just drank it by mistake: the entry can be removed', async ({ page }) => {
  await page.goto('/add/manual')
  await page.getByPlaceholder('e.g. Giacomo Fenocchio').fill('Vietti')
  await page.getByRole('button', { name: 'Just drank it' }).click()
  await page.getByRole('button', { name: /remove this entry/ }).click()
  await expect(page.getByText('Your private digital wine cellar. Let\'s fill it.')).toBeVisible()
})

test('just drank it, already in the cellar: asks whether it was that bottle', async ({ page }) => {
  await seed(page, { wines: [wine('w1')], bottles: [{ id: 'b1', wineId: 'w1', status: 'cellar', createdAt: now, updatedAt: now }] })
  const drankAgain = async () => {
    await page.goto('/add/manual')
    await page.getByPlaceholder('e.g. Giacomo Fenocchio').fill('Gaja')
    await page.getByPlaceholder('e.g. Barolo Villero').fill('Barbaresco')
    await page.locator('select').first().selectOption('2016')
    await page.getByRole('button', { name: 'Just drank it' }).click()
    await expect(page.getByRole('dialog', { name: 'Was it the bottle in your cellar?' })).toBeVisible()
  }

  await drankAgain()
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).include('[role=dialog]').analyze()).violations).toEqual([])
  await page.getByRole('button', { name: 'No, another bottle' }).click()
  await page.getByRole('button', { name: 'Save to journal' }).click()
  await expect(page.getByRole('button', { name: /Drink a bottle/ })).toBeVisible() // the cellar bottle is still there

  await drankAgain()
  await page.getByRole('button', { name: 'Yes, that one' }).click()
  await page.getByRole('button', { name: /Save & mark bottle as drunk/ }).click()
  await expect(page.getByText('None left in the cellar.')).toBeVisible()
})

test('just drank it after scanning a label', async ({ page }) => {
  await page.route('**/api/health', (route) => route.fulfill({ json: { ok: true, authenticated: true, devices: 1, scan: true, ai: 'Google Gemini' } }))
  await page.route('**/api/scan', (route) => route.fulfill({ json: { result: { isWineLabel: true, producer: 'Gaja', name: 'Barbaresco', vintage: 2016, type: 'red', grapes: [], confidence: 'high' } } }))
  await seed(page, { wines: [wine('w1')], bottles: [] })
  await page.goto('/add/scan')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  await page.locator('input[type=file]').setInputFiles({ name: 'label.png', mimeType: 'image/png', buffer: png })
  await page.getByRole('button', { name: 'Just drank it' }).click()
  await page.getByRole('button', { name: 'Save to journal' }).click()
  await expect(page.getByText('None left in the cellar.')).toBeVisible()
})

test('a photo can come from the library, not only the camera', async ({ page }) => {
  await seed(page, { wines: [wine('w1')], bottles: [] })
  await page.goto('/wine/w1/edit')
  const jpg = { name: 'label.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') }
  await expect(page.getByRole('button', { name: 'Choose from library' })).toBeVisible()
  expect(await page.getByTestId('photo-library').getAttribute('capture')).toBeNull()
  await page.getByTestId('photo-library').setInputFiles(jpg)
  await expect(page.getByRole('img', { name: 'Label' })).toBeVisible()

  // The camera screen offers the library too, with its buttons on screen, even when the live view isn't available.
  await page.getByRole('button', { name: 'Retake', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Choose from library' }).last()).toBeInViewport()
  expect(await page.getByTestId('library-input').getAttribute('capture')).toBeNull()
})

test('editing a wine whose photo has not downloaded yet keeps the photo', async ({ page }) => {
  await seed(page, { wines: [wine('w1', { hasPhoto: true })], bottles: [] })
  await page.goto('/wine/w1/edit')
  await page.getByPlaceholder('e.g. Barolo Villero').fill('Barbaresco Riserva')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('heading', { name: 'Barbaresco Riserva' })).toBeVisible()
  const kept = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const open = indexedDB.open('miovino2')
        open.onsuccess = () => {
          const get = open.result.transaction('wines').objectStore('wines').get('w1')
          get.onsuccess = () => resolve(get.result.hasPhoto)
        }
      }),
  )
  expect(kept).toBe(true)
})

test('cellar list, search and the monthly card', async ({ page }) => {
  await seed(page, {
    wines: [wine('w1', { drinkTo: new Date().getFullYear() }), wine('w2', { producer: 'Leflaive', name: 'Puligny-Montrachet', type: 'white', drinkFrom: 2024, drinkTo: 2035 })],
    bottles: [
      { id: 'b1', wineId: 'w1', status: 'cellar', createdAt: now, updatedAt: now },
      { id: 'b2', wineId: 'w2', status: 'cellar', createdAt: now, updatedAt: now },
    ],
  })
  await expect(page.getByText(/drink these first/)).toBeVisible()
  await expect(page.getByText('2 wines · 2 bottles')).toBeVisible()
  await page.getByPlaceholder('Search wine, producer, grape, rack…').fill('puligny')
  await expect(page.getByText('1 wine · 1 bottle')).toBeVisible()
})

test('rack map: lay out a rack and place a bottle', async ({ page }) => {
  await seed(page, {
    wines: [wine('w1')],
    bottles: [{ id: 'b1', wineId: 'w1', status: 'cellar', location: 'Rack A', createdAt: now, updatedAt: now }],
    locations: [{ id: 'l1', name: 'Rack A', order: 0, updatedAt: now }],
  })
  await page.goto('/rack')
  await page.getByRole('button', { name: 'Save' }).click() // default 4 × 6 grid
  await page.getByRole('button', { name: /Barbaresco 2016 Place$/ }).click() // the bottle in "Not on the grid yet"
  await page.getByRole('button', { name: 'B2: empty' }).click()
  await expect(page.getByRole('button', { name: /^B2: Gaja Barbaresco 2016/ })).toBeVisible()
  await expect(page.getByText('1 of 24 slots filled')).toBeVisible()
})

test('switching to Italian translates the app', async ({ page }) => {
  await page.goto('/more')
  await page.getByRole('button', { name: 'Italiano' }).click()
  await expect(page.getByRole('link', { name: 'Cantina', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Altro' })).toBeVisible()
})

for (const path of ['/', '/wine/w1', '/suggest', '/more', '/rack', '/stats']) {
  test(`no accessibility violations on ${path}`, async ({ page }) => {
    await seed(page, {
      wines: [wine('w1', { marketPrice: 200 })],
      bottles: [{ id: 'b1', wineId: 'w1', status: 'cellar', location: 'Rack A', slot: 'A1', purchasePrice: 150, purchaseDate: '2022-01-01', createdAt: now, updatedAt: now }],
      locations: [{ id: 'l1', name: 'Rack A', order: 0, rows: 3, cols: 4, updatedAt: now }],
    })
    await page.goto(path)
    await page.waitForLoadState('networkidle')
    const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
  })
}

test('demo mode: sample cellar with no server, then back to the real app', async ({ page }) => {
  await page.goto('/demo')
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('note')).toContainText('Demo')
  // First visit: a short intro for visitors, shown once.
  await expect(page.getByRole('dialog', { name: 'About MioVino' })).toBeVisible()
  await page.getByRole('button', { name: 'Start exploring' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('38 wines · 78 bottles')).toBeVisible()
  // The fake AI answers in the browser.
  await page.goto('/ask')
  await page.getByRole('button', { name: 'What should I open this weekend?' }).click()
  await expect(page.getByText(/Demo mode: answers come from the built-in recommender/)).toBeVisible()
  // The real cellar is a different database: leaving the demo shows it empty.
  await page.getByRole('button', { name: 'Exit' }).click()
  await expect(page.getByRole('note')).toHaveCount(0)
  await expect(page.getByText('38 wines · 78 bottles')).toHaveCount(0)
})

test('rack map: place a wine — pick it first, get slots next to its other bottles', async ({ page }) => {
  await seed(page, {
    wines: [wine('w1'), wine('w2', { producer: 'Leflaive', name: 'Puligny-Montrachet', type: 'white' })],
    bottles: [
      { id: 'b1', wineId: 'w1', status: 'cellar', location: 'Rack A', slot: 'A1', createdAt: now, updatedAt: now },
      { id: 'b2', wineId: 'w1', status: 'cellar', location: 'Rack A', createdAt: now, updatedAt: now },
      { id: 'b3', wineId: 'w1', status: 'cellar', createdAt: now, updatedAt: now },
      { id: 'b4', wineId: 'w2', status: 'drunk', createdAt: now, updatedAt: now },
    ],
    locations: [{ id: 'l1', name: 'Rack A', order: 0, rows: 2, cols: 3, updatedAt: now }],
  })
  await page.goto('/rack')
  await page.getByRole('button', { name: 'Place a wine' }).click()
  const sheet = page.getByRole('dialog')
  await expect(sheet.getByText('Puligny-Montrachet')).toHaveCount(0) // nothing left in the cellar to place
  await sheet.getByRole('button', { name: /Barbaresco 2016/ }).click()
  await expect(sheet.getByText('2 without a slot')).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'More' })).toBeDisabled() // can't place more than you have
  await sheet.getByRole('button', { name: 'Suggest slots' }).click()
  await expect(page.getByRole('button', { name: 'A2: chosen' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'A3: chosen' })).toBeVisible()
  await page.getByRole('button', { name: 'Place 2 bottles' }).click()
  await expect(page.getByText('3 of 6 slots filled')).toBeVisible()
})

test('several cellars: give a location its own cellar, then switch on the Cellar screen', async ({ page }) => {
  await seed(page, {
    wines: [wine('w1'), wine('w2', { producer: 'Leflaive', name: 'Puligny-Montrachet', type: 'white' })],
    bottles: [
      { id: 'b1', wineId: 'w1', status: 'cellar', location: 'Rack A', createdAt: now, updatedAt: now },
      { id: 'b2', wineId: 'w2', status: 'cellar', location: 'Barn', createdAt: now, updatedAt: now },
    ],
    locations: [
      { id: 'l1', name: 'Rack A', order: 0, updatedAt: now },
      { id: 'l2', name: 'Barn', order: 1, updatedAt: now },
    ],
  })
  await expect(page.getByRole('group', { name: 'Cellar' })).toHaveCount(0) // one cellar: no switcher
  await page.goto('/more')
  page.once('dialog', (d) => d.accept('Country house'))
  await page.getByRole('combobox', { name: 'Cellar of Barn' }).selectOption({ label: 'New cellar…' })
  await expect(page.getByRole('combobox', { name: 'Cellar of Barn' })).toHaveValue('Country house')

  await page.getByRole('link', { name: 'Cellar', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'All cellars' })).toBeVisible()
  await page.getByRole('group', { name: 'Cellar' }).getByRole('button', { name: 'Country house' }).click()
  await expect(page.getByRole('heading', { name: 'Country house' })).toBeVisible()
  await expect(page.getByText('1 wine · 1 bottle')).toBeVisible()
  await expect(page.getByText('Puligny-Montrachet')).toBeVisible()
})

test('several cellars: "Show in rack" opens the right rack even when another cellar is chosen', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('miovino.cellar', 'Country house'))
  await seed(page, {
    wines: [wine('w1')],
    bottles: [{ id: 'b1', wineId: 'w1', status: 'cellar', location: 'Rack A', slot: 'A1', createdAt: now, updatedAt: now }],
    locations: [
      { id: 'l1', name: 'Rack A', order: 0, rows: 2, cols: 2, updatedAt: now },
      { id: 'l2', name: 'Barn', order: 1, rows: 2, cols: 2, cellar: 'Country house', updatedAt: now },
    ],
  })
  await page.goto('/rack?w=w1')
  await expect(page.locator('header p', { hasText: 'Rack A' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^A1: Gaja Barbaresco 2016/ })).toBeVisible()
})

test.describe('demo on a laptop', () => {
  test.use({ viewport: { width: 1366, height: 860 }, isMobile: false, hasTouch: false })

  test('shows the intro beside the app in a phone frame', async ({ page }) => {
    await page.goto('/demo')
    await expect(page.getByRole('heading', { name: 'Your wine cellar, in your pocket.' })).toBeVisible()
    const phone = page.frameLocator('iframe[title="MioVino demo"]')
    await expect(phone.getByText('38 wines · 78 bottles')).toBeVisible()
    await expect(phone.getByRole('dialog')).toHaveCount(0) // the intro is beside it, not on top of it
    await page.getByRole('button', { name: 'Rack map' }).click()
    await expect(phone.getByRole('heading', { name: 'Rack map' })).toBeVisible()
    const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
  })
})

test('wine list: price verdicts, anchored on what you paid when the wine is in your cellar', async ({ page }) => {
  await seed(page, {
    wines: [wine('wine-gaja-0001')],
    bottles: [{ id: 'bottle-gaja-0001', wineId: 'wine-gaja-0001', status: 'cellar', purchasePrice: 38, createdAt: now, updatedAt: now }],
  })
  const pick = { byTheGlass: false, fit: 'great', why: 'Your favourite Nebbiolo.', valueNote: 'about 3× shop price' }
  await page.route('**/api/winelist', (route) =>
    route.fulfill({
      json: {
        result: {
          isWineList: true,
          currency: '£',
          picks: [
            { ...pick, producer: 'Gaja', name: 'Barbaresco', vintage: 2016, price: 95, inCellar: true, retailEstimate: 30, verdict: 'fair' },
            { ...pick, producer: 'Vietti', name: 'Barolo Castiglione', vintage: 2019, price: 180, inCellar: false, retailEstimate: 32, verdict: 'ripoff' },
          ],
          deals: [{ producer: 'Ridge', name: 'Geyserville', vintage: 2021, price: 70, retailEstimate: 45, valueNote: 'a bargain', verdict: 'steal' }],
          note: null,
        },
      },
    }),
  )
  await page.goto('/winelist')
  // A 1×1 PNG stands in for a photo of the list.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  await page.locator('input[type=file][accept="image/*"]').setInputFiles({ name: 'list.png', mimeType: 'image/png', buffer: png })
  await page.getByRole('button', { name: 'Find my bottle' }).click()

  await expect(page.getByText('You paid £38 · here 2.5×')).toBeVisible() // their own price beats the estimate
  await expect(page.getByText('Fair price')).toBeVisible()
  await expect(page.getByText('Rip-off')).toBeVisible()
  await expect(page.getByText('~£32 in shops · 5.6× · about 3× shop price')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Prices worth knowing' })).toBeVisible()
  await expect(page.getByText('Steal', { exact: true })).toBeVisible()
  await expect(page.getByText('Best value on this list: Ridge Geyserville 2021 — 1.6× shop price')).toBeVisible()
  await expect(page.getByText(/Shop prices are AI estimates/)).toBeVisible()
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice']).analyze()).violations).toEqual([])
})

test('wine list from a PDF or a website: the text is read and sent instead of photos', async ({ page }) => {
  await seed(page, { wines: [wine('wine-gaja-0001')] })
  const sent: { text?: string; images?: string[] }[] = []
  await page.route('**/api/winelist', (route) => {
    sent.push(route.request().postDataJSON())
    return route.fulfill({ json: { result: { isWineList: true, currency: '£', picks: [], deals: [], note: 'Go for the Chablis.' } } })
  })
  const listText = 'Barolo Castiglione Vietti 2019 £180 Chablis Premier Cru Brocard 2022 £48 Rioja Reserva Muga 2018 £52'
  await page.route('**/api/fetchlist', (route) =>
    route.fulfill({ json: { title: 'Bistro wines', text: listText, pdfs: ['https://bistro.example/wine-list.pdf'] } }),
  )
  await page.goto('/winelist')

  // A PDF with a text layer: read on the device, every page.
  const stream = `BT /F1 12 Tf 40 700 Td (${listText}) Tj ET`
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let pdf = '%PDF-1.4\n'
  const offsets = objs.map((o, i) => {
    const at = pdf.length
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`
    return at
  })
  const xref = pdf.length
  const entries = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  await page.locator('input[type=file][accept^="application/pdf"]').setInputFiles({ name: 'wine-list.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf) })
  await expect(page.getByText('wine-list.pdf · 1 page')).toBeVisible()
  await page.getByRole('button', { name: 'Find my bottle' }).click()
  await expect(page.getByText('Go for the Chablis.')).toBeVisible()
  expect(sent[0].images).toBeUndefined()
  expect(sent[0].text).toContain('Chablis Premier Cru Brocard 2022') // (the test PDF's simple font can't spell £)

  // A website: fetched by the server, its text used, its PDFs offered.
  await page.getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('button', { name: 'Website' }).click()
  await page.getByRole('textbox', { name: 'Wine list web address' }).fill('bistro.example/wines')
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(page.getByText('Bistro wines')).toBeVisible()
  await expect(page.getByRole('button', { name: 'wine-list.pdf' })).toBeVisible()
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice']).analyze()).violations).toEqual([])
  await page.getByRole('button', { name: 'Find my bottle' }).click()
  await expect.poll(() => sent.length, { timeout: 20_000 }).toBe(2) // the second request waits 15 s (spacing for the free AI tier)
  expect(sent[1].text).toBe(listText)
})

test('a long list is read in parts; when the free AI limit hits, the picks so far stay and the rest can be read later', async ({ page }) => {
  await page.clock.install()
  await seed(page, { wines: [wine('wine-gaja-0001')] })
  const line = (i: number) => `Wine number ${i} from a long list, a fine bottle ${2000 + (i % 20)} £${40 + (i % 50)}`
  const listText = Array.from({ length: 1300 }, (_, i) => line(i)).join('\n') // ~90k characters: 2 parts
  await page.route('**/api/fetchlist', (route) => route.fulfill({ json: { title: 'Long list', text: listText, pdfs: [] } }))
  const pick = (name: string, fit: string) => ({ producer: 'P', name, vintage: 2019, price: 60, byTheGlass: false, fit, why: 'Your style.', inCellar: false, retailEstimate: null, valueNote: null })
  let calls = 0
  let limited = true
  await page.route('**/api/winelist', (route) => {
    calls++
    const part = (route.request().postDataJSON() as { text: string }).text
    if (part.includes(line(0))) return route.fulfill({ json: { result: { isWineList: true, currency: '£', picks: [pick('First part wine', 'good')], deals: [], note: null } } })
    if (limited) return route.fulfill({ status: 429, json: { error: 'The free AI is busy (its per-minute limit). Try again in a minute.' } })
    return route.fulfill({ json: { result: { isWineList: true, currency: '£', picks: [pick(`Later wine ${calls}`, 'great')], deals: [], note: null } } })
  })
  await page.goto('/winelist')
  await page.getByRole('button', { name: 'Website' }).click()
  await page.getByRole('textbox', { name: 'Wine list web address' }).fill('long.example/wines')
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(page.getByText('Long list')).toBeVisible()
  await page.getByRole('button', { name: 'Find my bottle' }).click()

  // Part 2 waits 15 s after part 1 (requests are spaced for the free tier), is refused, waits a minute, tries once more, then keeps part 1's picks.
  await expect(page.getByText('First part wine')).toBeVisible()
  await page.clock.runFor(16_000)
  await expect(page.getByRole('button', { name: /Free AI limit reached — carrying on in \d+ s \(part 2 of 2\)/ })).toBeVisible()
  await page.clock.runFor(61_000)
  await expect(page.getByRole('alert')).toContainText('Read 1 of 2 parts of the list')
  await expect(page.getByText('First part wine')).toBeVisible()
  expect(calls).toBe(3)

  // Later: the rest is read and merged, best fits first.
  limited = false
  await page.getByRole('button', { name: 'Read the rest' }).click()
  await page.clock.runFor(16_000)
  await expect(page.getByText('Later wine 4')).toBeVisible()
  await expect(page.getByText('First part wine')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('wine list by style, "something different" asked once, and the answers kept after a reload', async ({ page }) => {
  await page.clock.install()
  await seed(page, { wines: [wine('wine-gaja-0001')] })
  const pick = (style: string, name: string) => ({ style, producer: 'P', name, vintage: 2019, grapes: style === 'white' ? 'Garganega' : null, vintageNote: 'ready now', price: 60, byTheGlass: false, fit: 'good', why: 'Why not.', inCellar: false, retailEstimate: null, valueNote: null })
  let calls = 0
  await page.route('**/api/winelist', (route) => {
    calls++
    const explore = (route.request().postDataJSON() as { explore?: boolean }).explore
    const picks = explore ? [pick('red', 'Pinot Explorer')] : [pick('red', 'Barolo Usual'), pick('white', 'Soave Usual'), pick('sparkling', 'Franciacorta Usual')]
    return route.fulfill({ json: { result: { isWineList: true, currency: '£', picks, deals: [], note: null } } })
  })
  await page.route('**/api/fetchlist', (route) => route.fulfill({ json: { title: 'Styles list', text: 'WINE LIST\nBarolo Usual 2019 £60\nSoave Usual 2019 £40\nFranciacorta Usual 2019 £50\nPinot Explorer 2019 £70', pdfs: [] } }))
  await page.goto('/winelist')
  await page.getByRole('button', { name: 'Website' }).click()
  await page.getByRole('textbox', { name: 'Wine list web address' }).fill('styles.example')
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await page.getByRole('button', { name: 'Find my bottle' }).click()

  // One chip per style on the answer; a chip shows only its wines.
  await expect(page.getByRole('button', { name: 'Red 1' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('Barolo Usual')).toBeVisible()
  await expect(page.getByText('Soave Usual')).toHaveCount(0)
  await page.getByRole('button', { name: 'White 1' }).click()
  await expect(page.getByText('Soave Usual')).toBeVisible()
  await expect(page.getByText('Barolo Usual')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Rosé|Sweet)/ })).toHaveCount(0) // none on this list
  await expect(page.getByText('Garganega')).toBeVisible()
  await expect(page.getByText('2019: ready now')).toBeVisible()

  // "Something different" asks once; going back is instant.
  await page.getByRole('button', { name: 'Something different' }).click()
  await page.clock.runFor(16_000) // requests are spaced 15 s apart for the free AI tier
  await expect(page.getByText('Pinot Explorer')).toBeVisible()
  expect(calls).toBe(2)
  await page.getByRole('button', { name: 'My taste' }).click()
  await expect(page.getByText('Soave Usual')).toBeVisible()
  expect(calls).toBe(2)

  // Leaving or reloading keeps the list and both answers: nothing is read again.
  await page.reload()
  await expect(page.getByText('Styles list')).toBeVisible()
  await expect(page.getByText('Barolo Usual')).toBeVisible()
  await page.getByRole('button', { name: 'Something different' }).click()
  await expect(page.getByText('Pinot Explorer')).toBeVisible()
  expect(calls).toBe(2)
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([])
})

test('monthly reminder by email: save an address and send a test', async ({ page }) => {
  await seed(page, { wines: [wine('wine-gaja-0001')] })
  let saved: string | null = null
  await page.route('**/api/email', (route) => {
    if (route.request().method() === 'POST') saved = (route.request().postDataJSON() as { address: string | null }).address
    return route.fulfill({ json: route.request().method() === 'POST' ? { ok: true, address: saved } : { available: true, address: saved } })
  })
  await page.route('**/api/email/test', (route) => route.fulfill({ json: { sent: true } }))
  await page.goto('/more')
  await page.getByRole('textbox', { name: 'Email address' }).fill('owner@example.com')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Saved. The summary will arrive on the 1st of each month.')).toBeVisible()
  expect(saved).toBe('owner@example.com')
  await page.getByRole('button', { name: 'Send a test email' }).click()
  await expect(page.getByText('Sent to owner@example.com. Check your inbox (and spam).')).toBeVisible()
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice']).analyze()).violations).toEqual([])
})

test('wishlist: where to buy — past sellers, live-price links, and an AI price hint saved on the item', async ({ page }) => {
  await seed(page, {
    wines: [wine('wine-gaja-0001')],
    bottles: [{ id: 'bottle-gaja-0001', wineId: 'wine-gaja-0001', status: 'drunk', seller: 'Lay & Wheeler', purchasePrice: 150, purchaseDate: '2024-05-10', createdAt: now, updatedAt: now }],
    wishlist: [{ id: 'wish-gaja-0001', producer: 'Gaja', name: 'Barbaresco', vintage: 2019, wineId: 'wine-gaja-0001', createdAt: now, updatedAt: now }],
  })
  let asked = 0
  await page.route('**/api/pricehint', (route) => {
    asked++
    return route.fulfill({ json: { hint: { low: 160, high: 210, where: 'Fine-wine merchants and the UK importer.' } } })
  })
  await page.goto('/wishlist')
  const toggle = page.getByRole('button', { name: 'Where to buy' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')

  await expect(page.getByText('Where you bought it before')).toBeVisible()
  await expect(page.getByText('Lay & Wheeler', { exact: true })).toBeVisible()
  await expect(page.getByText(/£150 · May 2024/)).toBeVisible()
  await expect(page.getByRole('link', { name: /Wine-Searcher \(UK\)/ })).toHaveAttribute('href', 'https://www.wine-searcher.com/find/gaja+barbaresco/2019/uk')
  // £150 paid before: fine-wine merchants come first.
  await expect(page.getByRole('link').filter({ hasText: /Berry Bros|Wine Society/ }).first()).toContainText('Berry Bros')

  await page.getByRole('button', { name: 'Typical UK price (AI)' }).click()
  await expect(page.getByText('Usually £160–210 in UK shops.')).toBeVisible()
  await expect(page.getByText(/AI estimate/)).toBeVisible()
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice']).analyze()).violations).toEqual([])

  // Cached on the item: no second AI call after a reload.
  await page.reload()
  await page.getByRole('button', { name: 'Where to buy' }).click()
  await expect(page.getByText('Usually £160–210 in UK shops.')).toBeVisible()
  expect(asked).toBe(1)
})

test('buy again on a wine page, and find any bottle with its price', async ({ page }) => {
  await seed(page, {
    wines: [wine('wine-gaja-0001')],
    bottles: [{ id: 'bottle-gaja-0001', wineId: 'wine-gaja-0001', status: 'cellar', seller: 'Hedonism', purchasePrice: 120, purchaseDate: '2025-03-02', createdAt: now, updatedAt: now }],
  })
  await page.route('**/api/pricehint', (route) => route.fulfill({ json: { hint: { low: 25, high: 32, where: 'Most good independents.' } } }))

  // Buy again: collapsed until asked, then where you bought it + live-price links.
  await page.goto('/wine/wine-gaja-0001')
  await page.getByRole('button', { name: 'Where to buy and at what price' }).click()
  await expect(page.getByText('Hedonism', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: /Wine-Searcher \(UK\)/ })).toHaveAttribute('href', 'https://www.wine-searcher.com/find/gaja+barbaresco/2016/uk')

  // Find a bottle: any wine, then save it to the wishlist with its price.
  await page.goto('/buy')
  await page.getByPlaceholder('e.g. Giacomo Fenocchio').fill('Vietti')
  await page.getByPlaceholder('e.g. Barolo Villero').fill('Barbera d’Asti Tre Vigne')
  await page.getByRole('button', { name: 'Find where to buy' }).click()
  await expect(page.getByRole('link', { name: /Wine-Searcher \(UK\)/ })).toBeVisible()
  await page.getByRole('button', { name: 'Typical UK price (AI)' }).click()
  await expect(page.getByText('Usually £25–32 in UK shops.')).toBeVisible()
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([])
  await page.getByRole('button', { name: 'Add to wishlist' }).click()
  await expect(page.getByRole('button', { name: 'On the wishlist' })).toBeDisabled()
  await page.goto('/wishlist')
  await expect(page.getByText(/Vietti · Barbera d’Asti Tre Vigne/)).toBeVisible()
})

test('value today from remembered prices, and a wine’s price history', async ({ page }) => {
  await seed(page, {
    wines: [wine('w1'), wine('w2', { producer: 'Leflaive', name: 'Puligny-Montrachet', type: 'white' })],
    bottles: [
      { id: 'b1', wineId: 'w1', status: 'cellar', purchasePrice: 100, purchaseDate: '2024-01-01', createdAt: now, updatedAt: now },
      { id: 'b2', wineId: 'w2', status: 'cellar', purchasePrice: 50, purchaseDate: '2024-01-01', createdAt: now, updatedAt: now },
    ],
  })
  await page.route('**/api/prices', (route) =>
    route.fulfill({ json: { prices: { w1: [{ low: 120, high: 140, source: 'pricehint', at: daysAgo(40) }, { low: 100, high: 110, source: 'winelist', at: daysAgo(220) }] } } }),
  )
  await page.goto('/stats')
  await expect(page.getByText('At today’s prices: £180')).toBeVisible() // 130 (AI) + 50 (paid, no estimate)
  await expect(page.getByText('1 bottle priced from the AI’s typical UK price (an estimate).')).toBeVisible()
  await expect(page.getByRole('button', { name: /Estimate today’s price for 1 wine/ })).toBeVisible()
  // Market value month by month since the first remembered price (105 + 50), and the wine that moved.
  await expect(page.getByRole('img', { name: /^Market value from £155 in .+ to £180 now$/ })).toBeVisible()
  await expect(page.getByRole('link', { name: /Gaja Barbaresco.*£100 → £130.*\+30%/ })).toBeVisible()

  await page.goto('/wine/w1')
  await page.getByRole('button', { name: 'Where to buy and at what price' }).click()
  await expect(page.getByText('Price history')).toBeVisible()
  await expect(page.getByRole('img', { name: 'Price from £105 to £130' })).toBeVisible()
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([])
})

test('a newly added wine gets its typical price looked up once, in the background', async ({ page }) => {
  await page.route('**/api/health', (route) => route.fulfill({ json: { ok: true, authenticated: true, devices: 1, scan: true, ai: 'Google Gemini' } }))
  const asked: unknown[] = []
  await page.route('**/api/pricehint', (route) => {
    asked.push(route.request().postDataJSON())
    return route.fulfill({ json: { hint: { low: 40, high: 48, where: 'Independents.' } } })
  })
  await page.goto('/add/manual')
  await page.getByPlaceholder('e.g. Giacomo Fenocchio').fill('Vietti')
  await page.getByPlaceholder('e.g. Barolo Villero').fill('Barolo Castiglione')
  await page.locator('select').first().selectOption('2019')
  await page.getByRole('button', { name: /Add to cellar/ }).click()
  await expect(page.getByRole('heading', { name: 'Barolo Castiglione' })).toBeVisible()
  await expect.poll(() => asked.length).toBe(1)
  expect(asked[0]).toMatchObject({ producer: 'Vietti', name: 'Barolo Castiglione', vintage: 2019 })
})

test('grape percentages: typed in the form, shown on the wine, certain ones filled from the appellation', async ({ page }) => {
  await seed(page, {
    wines: [wine('w1', { producer: 'Château X', name: 'Pomerol', appellation: 'Pomerol AOC', grapes: ['Merlot', 'Cabernet Franc'] }), wine('w2', { name: 'Barolo', appellation: 'Barolo DOCG', grapes: ['Nebbiolo'] })],
    bottles: [{ id: 'b1', wineId: 'w1', status: 'cellar', createdAt: now, updatedAt: now }],
  })
  await page.goto('/wine/w1/edit')
  const grapes = page.getByPlaceholder('e.g. Merlot 60%, Cabernet Franc 40%')
  await grapes.fill('Merlot 70%, Cabernet Franc 40%')
  await page.getByRole('button', { name: /Save/ }).click()
  await expect(page.getByText('The grape percentages add up to more than 100%.')).toBeVisible()
  await grapes.fill('Cabernet Franc 40%, Merlot 60%')
  await page.getByRole('button', { name: /Save/ }).click()
  await expect(page.getByText('Merlot 60%, Cabernet Franc 40%')).toBeVisible() // biggest share first

  // The Barolo is certain (the appellation allows only Nebbiolo); the Pomerol now has its own and isn't listed.
  await page.goto('/grapes')
  await expect(page.getByText('Nebbiolo 100% · the appellation allows only this grape')).toBeVisible()
  await expect(page.getByText(/Château X Pomerol/)).toHaveCount(0)
  await page.getByRole('button', { name: 'Fill 1 wine' }).click()
  await expect(page.getByText('Every wine has its percentages')).toBeVisible()
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([])
})
