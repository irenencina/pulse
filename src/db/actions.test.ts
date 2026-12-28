import { beforeEach, describe, expect, it } from 'vitest'
import {
  addCategory,
  addPatternRule,
  setMerchantBlocked,
  setMerchantRule,
  addTag,
  addTransaction,
  copyTransaction,
  copyYear,
  deleteCategory,
  deleteTag,
  ensureInitialised,
  fillBudgetCells,
  getSettings,
  deleteTransaction,
  importTransactions,
  importStatus,
  setPocketCategories,
  mergeTags,
  moveCategory,
  renameTag,
  setTagArchived,
  setTagBudget,
  setTagDates,
  removeImportedRows,
  retagTransactions,
  undoImport,
  setBudgetCell,
  setCategoryYearly,
  updateSettings,
  updateTransaction,
} from './actions'
import { PulseDB } from './db'

let db: PulseDB
let n = 0

beforeEach(async () => {
  db = new PulseDB(`test-${n++}`)
  await ensureInitialised(db)
})

describe('first run', () => {
  it('stores default settings and the starter categories once', async () => {
    await ensureInitialised(db)
    expect((await getSettings(db)).currency).toBe('EUR')
    const expenses = await db.categories.where('block').equals('expenses').toArray()
    expect(expenses.map((c) => c.name)).toContain('Sports & Gym')
    expect(await db.categories.count()).toBe(20)
  })
})

describe('categories', () => {
  it('adds nested subcategories', async () => {
    const sports = (await db.categories.where('block').equals('expenses').toArray()).find((c) => c.name === 'Sports & Gym')!
    const football = await addCategory('expenses', '  Football  ', sports.id, db)
    const boots = await addCategory('expenses', 'Boots', football, db)
    expect((await db.categories.get(football))?.name).toBe('Football')
    expect((await db.categories.get(boots))?.parentId).toBe(football)
  })

  it('rejects a parent from another block', async () => {
    const job = (await db.categories.where('block').equals('income').first())!
    await expect(addCategory('expenses', 'X', job.id, db)).rejects.toThrow(/not found/)
  })

  it('blocks moving a category inside its own subcategory', async () => {
    const a = await addCategory('expenses', 'A', null, db)
    const b = await addCategory('expenses', 'B', a, db)
    await expect(moveCategory(a, b, db)).rejects.toThrow(/inside itself/)
  })

  it('only deletes categories without subcategories', async () => {
    const a = await addCategory('expenses', 'A', null, db)
    const b = await addCategory('expenses', 'B', a, db)
    await expect(deleteCategory(a, db)).rejects.toThrow(/subcategories/)
    await deleteCategory(b, db)
    await deleteCategory(a, db)
    expect(await db.categories.get(a)).toBeUndefined()
  })
})

describe('tags', () => {
  it('normalises names and does not duplicate', async () => {
    const id = await addTag('#Football', db)
    expect(await addTag('football', db)).toBe(id)
    expect((await db.tags.get(id))?.name).toBe('football')
  })

  it('gives a dated tag to the expenses on its days, now and later', async () => {
    const rent = (await db.categories.where('block').equals('expenses').toArray()).find((c) => c.name === 'Rent')!
    const job = (await db.categories.where('block').equals('income').first())!
    const add = (date: string, block: 'expenses' | 'income', categoryId: string) =>
      addTransaction({ date, block, categoryId, cents: 100, details: date }, db)
    const before = await add('2026-09-12', 'expenses', rent.id)
    const outside = await add('2026-09-14', 'expenses', rent.id)
    const income = await add('2026-09-12', 'income', job.id)
    const trip = await addTag('trip', db)
    expect(await setTagDates(trip, '2026-09-12', '2026-09-13', db)).toBe(1)
    const later = await add('2026-09-13', 'expenses', rent.id)
    await importTransactions(
      [{ date: '2026-09-12', block: 'expenses', categoryId: rent.id, cents: 500, details: 'Bank', importKey: 'k1' }],
      'revolut',
      db,
    )
    const tagged = (await db.transactions.where('tagIds').equals(trip).toArray()).map((t) => t.id)
    expect(tagged).toEqual(expect.arrayContaining([before, later]))
    expect(tagged).toHaveLength(3)
    expect(tagged).not.toContain(outside)
    expect(tagged).not.toContain(income)
    await expect(setTagDates(trip, '2026-09-13', '2026-09-12', db)).rejects.toThrow(/after/)
    await setTagDates(trip, null, null, db)
    expect((await db.tags.get(trip))?.from).toBeUndefined()
    expect(await db.transactions.where('tagIds').equals(trip).count()).toBe(3)
  })

  it('refuses a rename that clashes with another tag', async () => {
    await addTag('football', db)
    const gym = await addTag('gym', db)
    await expect(renameTag(gym, '#Football', db)).rejects.toThrow(/already exists/)
  })
})

it('saves settings changes', async () => {
  await updateSettings({ lateIncomeDay: 25, carryOverDefault: 'toMainPot' }, db)
  const s = await getSettings(db)
  expect(s.lateIncomeDay).toBe(25)
  expect(s.carryOverDefault).toBe('toMainPot')
  expect(s.allowDissaving).toBe(true)
})

describe('budget cells', () => {
  it('sets, fills and clears planner cells', async () => {
    const id = await addCategory('expenses', 'Gym', null, db)
    await setBudgetCell(id, '2026-01', { kind: 'fixed', cents: 8500 }, db)
    await fillBudgetCells(id, '2026-01', ['2026-02', '2026-03'], db)
    expect((await db.budgetCells.where('categoryId').equals(id).toArray()).map((c) => c.month).sort()).toEqual([
      '2026-01',
      '2026-02',
      '2026-03',
    ])
    await setBudgetCell(id, '2026-02', null, db)
    expect(await db.budgetCells.get(`${id}|2026-02`)).toBeUndefined()
  })

  it('copies a year forward without overwriting rows already planned', async () => {
    const a = await addCategory('expenses', 'A', null, db)
    const b = await addCategory('expenses', 'B', null, db)
    await setBudgetCell(a, '2026-05', { kind: 'percent', basisPoints: 1500 }, db)
    await setBudgetCell(b, '2026-05', { kind: 'fixed', cents: 100 }, db)
    await setBudgetCell(b, '2027-01', { kind: 'fixed', cents: 999 }, db)
    expect(await copyYear(2026, db)).toBe(1)
    expect(await db.budgetCells.get(`${a}|2027-05`)).toMatchObject({ kind: 'percent', basisPoints: 1500 })
    expect(await db.budgetCells.get(`${b}|2027-05`)).toBeUndefined()
  })

  it('refuses to delete a category that has budget amounts', async () => {
    const id = await addCategory('expenses', 'Gym', null, db)
    await setBudgetCell(id, '2026-01', { kind: 'fixed', cents: 8500 }, db)
    await expect(deleteCategory(id, db)).rejects.toThrow(/Delete with amounts/)
    await deleteCategory(id, db, { withAmounts: true })
    expect(await db.categories.get(id)).toBeUndefined()
    expect(await db.budgetCells.where('categoryId').equals(id).count()).toBe(0)
  })

  it('deletes a category planned only at 0, like a yearly one without its amount', async () => {
    const zero = await addCategory('expenses', 'Zero', null, db)
    await setBudgetCell(zero, '2026-03', { kind: 'fixed', cents: 0 }, db)
    await deleteCategory(zero, db)
    const yearly = await addCategory('expenses', 'Club', null, db)
    await setCategoryYearly(yearly, { month: 5, cents: 0 }, 2026, db)
    await deleteCategory(yearly, db)
    expect(await db.categories.count()).toBeGreaterThan(0)
    expect(await db.categories.get(yearly)).toBeUndefined()
  })

  it('keeps a yearly amount typed in its month for every year, and earlier years as they were', async () => {
    await updateSettings({ startingYear: 2025 }, db)
    const id = await addCategory('expenses', 'Club', null, db)
    await setCategoryYearly(id, { month: 5, cents: 10000 }, 2025, db)
    await setBudgetCell(id, '2026-05', { kind: 'fixed', cents: 12000 }, db)
    expect((await db.categories.get(id))!.yearly).toEqual({ month: 5, cents: 12000 })
    expect(await db.budgetCells.get(`${id}|2026-05`)).toBeUndefined()
    expect(await db.budgetCells.get(`${id}|2025-05`)).toMatchObject({ cents: 10000 })
    // Another month is only that month.
    await setBudgetCell(id, '2026-06', { kind: 'fixed', cents: 500 }, db)
    expect((await db.categories.get(id))!.yearly!.cents).toBe(12000)
    await expect(deleteCategory(id, db)).rejects.toThrow(/Delete with amounts/)
  })
})

describe('transactions', () => {
  const rent = async () => (await db.categories.where('block').equals('expenses').toArray()).find((c) => c.name === 'Rent')!

  it('adds a transaction with new tags', async () => {
    const category = await rent()
    const id = await addTransaction(
      { date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 48650, details: ' September ', tags: '#home #home' },
      db,
    )
    const saved = (await db.transactions.get(id))!
    expect(saved).toMatchObject({ details: 'September', source: 'manual', cents: 48650 })
    expect(saved.tagIds).toHaveLength(1)
    expect((await db.tags.get(saved.tagIds[0]!))?.name).toBe('home')
  })

  it('copies a transaction to another day, keeping a trip tag only inside the trip', async () => {
    const category = await rent()
    const id = await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 48650, details: 'Rent', tags: '#home' }, db)
    const trip = await addTag('lisbon', db)
    await setTagDates(trip, '2026-09-01', '2026-09-05', db)
    expect((await db.transactions.get(id))!.tagIds).toContain(trip)
    const copyId = await copyTransaction(id, '2026-10-01', db)
    const copy = (await db.transactions.get(copyId))!
    expect(copy).toMatchObject({ date: '2026-10-01', categoryId: category.id, cents: 48650, details: 'Rent', source: 'manual' })
    expect(copy.tagIds).toHaveLength(1)
    expect(copy.tagIds).not.toContain(trip)
    await expect(copyTransaction(id, '', db)).rejects.toThrow(/date/)
  })

  it('refuses amounts of zero and categories from another block', async () => {
    const category = await rent()
    const base = { date: '2026-09-01', block: 'expenses' as const, categoryId: category.id, details: '' }
    await expect(addTransaction({ ...base, cents: 0 }, db)).rejects.toThrow(/above zero/)
    await expect(addTransaction({ ...base, block: 'income', cents: 1 }, db)).rejects.toThrow(/another block/)
  })

  it('imports bank rows once, however often the file is imported', async () => {
    const rows = [
      { date: '2026-09-04', block: 'expenses' as const, categoryId: null, cents: 4999, details: 'Decathlon', importKey: 'a' },
      { date: '2026-09-05', block: 'expenses' as const, categoryId: null, cents: 1000, details: 'Bakery', importKey: 'b' },
    ]
    expect(await importTransactions(rows, 'revolut', db)).toBe(2)
    expect(await importTransactions(rows, 'revolut', db)).toBe(0)
    expect(await db.transactions.count()).toBe(2)
    expect([...(await importStatus(['a', 'z'], db)).imported]).toEqual(['a'])
  })

  it('keeps a bank row you deleted from coming back ticked', async () => {
    const row = { date: '2026-09-04', block: 'expenses' as const, categoryId: null, cents: 4999, details: 'Decathlon', importKey: 'd1' }
    await importTransactions([row], 'revolut', db)
    await deleteTransaction((await db.transactions.toArray())[0]!.id, db)
    const status = await importStatus(['d1'], db)
    expect([...status.deleted]).toEqual(['d1'])
    expect(status.imported.size + status.skipped.size + status.skippedMerchants.size).toBe(0)
  })

  it('remembers rows left out on purpose, and their merchant', async () => {
    const row = { date: '2026-09-04', block: 'income' as const, categoryId: null, cents: 10000, details: 'Payment from Me', importKey: 'm1' }
    await importTransactions([], 'revolut', db, [row])
    const status = await importStatus(['m1', 'm2'], db)
    expect([...status.skipped]).toEqual(['m1'])
    expect(status.skippedMerchants.has('payment from me')).toBe(true)
    // Importing it later after all clears the skip.
    await importTransactions([row], 'revolut', db)
    expect((await importStatus(['m1'], db)).skipped.size).toBe(0)
  })

  it('keeps the pocket of imported rows and the categories linked to a pocket', async () => {
    const category = await rent()
    await importTransactions(
      [{ date: '2026-09-14', block: 'expenses', categoryId: category.id, cents: 3499, details: 'Basic Fit', importKey: 'g', pocket: 'Bills' }],
      'revolut',
      db,
    )
    expect((await db.transactions.where('importKey').equals('g').first())?.pocket).toBe('Bills')
    await setPocketCategories('Bills', [category.id, category.id], db)
    expect(await db.pockets.get('Bills')).toEqual({ name: 'Bills', categoryIds: [category.id] })
  })

  it('keeps categories with transactions from being deleted, and removes deleted tags from transactions', async () => {
    const category = await rent()
    const id = await addTransaction(
      { date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 100, details: '', tags: '#home' },
      db,
    )
    await expect(deleteCategory(category.id, db)).rejects.toThrow(/tracked transactions/)
    const tagId = (await db.transactions.get(id))!.tagIds[0]!
    await deleteTag(tagId, db)
    expect((await db.transactions.get(id))!.tagIds).toEqual([])
    await updateTransaction(id, { cents: 250, tags: '#flat' }, db)
    expect((await db.transactions.get(id))!.cents).toBe(250)
  })

  it('lets an imported row replace the same payment typed in by hand, keeping its tags', async () => {
    const category = await rent()
    const manual = await addTransaction(
      { date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 80000, details: 'rent', tags: '#flat' },
      db,
    )
    await importTransactions(
      [{ date: '2026-09-02', block: 'expenses', categoryId: category.id, cents: 80000, details: 'Landlord', importKey: 'r', replaces: manual }],
      'revolut',
      db,
    )
    const all = await db.transactions.toArray()
    expect(all).toHaveLength(1)
    expect(all[0]!.importKey).toBe('r')
    expect(all[0]!.tagIds).toHaveLength(1)
  })

  it('undoes an import and puts back what it replaced', async () => {
    const category = await rent()
    const manual = await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 500, details: 'x' }, db)
    await importTransactions(
      [
        { date: '2026-09-01', block: 'expenses', categoryId: null, cents: 500, details: 'Shop', importKey: 'k1', replaces: manual },
        { date: '2026-09-02', block: 'expenses', categoryId: null, cents: 700, details: 'Shop', importKey: 'k2' },
      ],
      'revolut',
      db,
      [],
      'sept.xlsx',
    )
    const [record] = await db.imports.toArray()
    expect(record).toMatchObject({ fileName: 'sept.xlsx', count: 2 })
    expect(await undoImport(record!.id, db)).toBe(2)
    expect((await db.transactions.toArray()).map((t) => t.id)).toEqual([manual])
    expect(await db.imports.count()).toBe(0)
  })

  it('removes single imported rows, and the import record with the last one', async () => {
    await importTransactions(
      [
        { date: '2026-09-01', block: 'expenses', categoryId: null, cents: 500, details: 'Shop', importKey: 'k1' },
        { date: '2026-09-02', block: 'expenses', categoryId: null, cents: 700, details: 'Shop', importKey: 'k2' },
      ],
      'revolut',
      db,
    )
    const [record] = await db.imports.toArray()
    const [first, second] = await db.transactions.toArray()
    await removeImportedRows(record!.id, [first!.id], db)
    expect((await db.transactions.toArray()).map((t) => t.id)).toEqual([second!.id])
    expect(await db.imports.count()).toBe(1)
    await removeImportedRows(record!.id, [second!.id], db)
    expect(await db.transactions.count()).toBe(0)
    expect(await db.imports.count()).toBe(0)
  })

  it('marks a transaction as changed when it is edited or retagged', async () => {
    const category = await rent()
    const a = await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 1, details: '' }, db)
    const b = await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 2, details: '' }, db)
    expect((await db.transactions.get(a))!.editedAt).toBeUndefined()
    await updateTransaction(a, { details: 'Gym' }, db)
    await retagTransactions([b], ['trip'], [], db)
    expect((await db.transactions.get(a))!.editedAt).toBeTypeOf('number')
    expect((await db.transactions.get(b))!.editedAt).toBeTypeOf('number')
  })

  it('merges one tag into another and keeps a budget', async () => {
    const category = await rent()
    const a = await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 1, details: '', tags: '#foot' }, db)
    const b = await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 2, details: '', tags: '#foot #football' }, db)
    const foot = (await db.tags.where('name').equals('foot').first())!
    const football = (await db.tags.where('name').equals('football').first())!
    await setTagBudget(foot.id, 5000, db)
    await mergeTags(foot.id, football.id, db)
    expect((await db.transactions.get(a))!.tagIds).toEqual([football.id])
    expect((await db.transactions.get(b))!.tagIds).toEqual([football.id])
    expect(await db.tags.get(foot.id)).toBeUndefined()
    expect((await db.tags.get(football.id))!.budgetCents).toBe(5000)
  })

  it('sets and clears a tag budget, and archives a tag', async () => {
    const id = await addTag('trip', db)
    await setTagBudget(id, 150000, db)
    expect((await db.tags.get(id))!.budgetCents).toBe(150000)
    await setTagBudget(id, null, db)
    expect((await db.tags.get(id))!.budgetCents).toBeUndefined()
    await expect(setTagBudget(id, 0, db)).rejects.toThrow()
    await setTagArchived(id, true, db)
    expect((await db.tags.get(id))!.archived).toBe(true)
  })

  it('adds and removes tags on several transactions at once', async () => {
    const category = await rent()
    const a = await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 1, details: '', tags: '#old' }, db)
    const b = await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: category.id, cents: 2, details: '' }, db)
    await retagTransactions([a, b], ['trip'], ['old'], db)
    const names = async (id: string) =>
      Promise.all((await db.transactions.get(id))!.tagIds.map(async (t) => (await db.tags.get(t))!.name))
    expect(await names(a)).toEqual(['trip'])
    expect(await names(b)).toEqual(['trip'])
  })
})

describe('once-a-year categories', () => {
  it('clears what was typed from that year on, and types it back when turned off', async () => {
    const id = await addCategory('expenses', 'Club', null, db)
    await setBudgetCell(id, '2025-03', { kind: 'fixed', cents: 100 }, db)
    await setBudgetCell(id, '2026-05', { kind: 'fixed', cents: 2000 }, db)
    await setCategoryYearly(id, { month: 3, cents: 24000 }, 2026, db)
    expect((await db.budgetCells.where('categoryId').equals(id).toArray()).map((c) => c.month)).toEqual(['2025-03'])

    await setBudgetCell(id, '2026-04', { kind: 'fixed', cents: 500 }, db)
    await setCategoryYearly(id, undefined, 2026, db)
    expect((await db.categories.get(id))!.yearly).toBeUndefined()
    const cells = await db.budgetCells.where('month').startsWith('2026-').toArray()
    expect(cells).toHaveLength(12)
    expect(cells.find((c) => c.month === '2026-03')).toMatchObject({ kind: 'fixed', cents: 24000 })
    expect(cells.find((c) => c.month === '2026-04')).toMatchObject({ cents: 500 })
    expect(cells.every((c) => !('auto' in c))).toBe(true)
  })

  it('refuses a month outside the year', async () => {
    const id = await addCategory('expenses', 'Club', null, db)
    await expect(setCategoryYearly(id, { month: 13, cents: 0 }, 2026, db)).rejects.toThrow()
  })
})

it('only saves a rule of your own when a transaction matches it, and blocks and unblocks a shop', async () => {
  await addTransaction({ date: '2026-09-01', block: 'expenses', categoryId: null, cents: 999, details: 'Spotify P123' }, db)
  await expect(addPatternRule('netflix', 'music', db)).rejects.toThrow('No transaction contains')
  await expect(addPatternRule('s', 'music', db)).rejects.toThrow('at least 2')
  await addPatternRule(' Spotify ', 'music', db)
  expect(await db.merchantRules.get('contains:spotify')).toEqual({ merchant: 'contains:spotify', contains: 'Spotify', categoryId: 'music' })
  await setMerchantRule('lidl', 'groceries', db)
  await setMerchantBlocked('lidl', true, db)
  expect(await db.merchantRules.get('lidl')).toEqual({ merchant: 'lidl', blocked: true })
  await setMerchantBlocked('lidl', false, db)
  expect(await db.merchantRules.get('lidl')).toBeUndefined()
  expect((await getSettings(db)).ruleMinUses).toBe(1)
})
