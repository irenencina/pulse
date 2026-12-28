import { describe, expect, it } from 'vitest'
import { cellId, computePlan, formatCellInput, monthlyAverage, parseCellInput, type BudgetCell } from './budget'
import type { Category } from './types'

const cat = (id: string, block: Category['block'], parentId: string | null = null): Category => ({
  id,
  block,
  parentId,
  name: id,
  order: 0,
  archived: false,
})

const fixed = (categoryId: string, month: string, euros: number): BudgetCell => ({
  id: cellId(categoryId, month),
  categoryId,
  month,
  kind: 'fixed',
  cents: Math.round(euros * 100),
})
const percent = (categoryId: string, month: string, pct: number): BudgetCell => ({
  id: cellId(categoryId, month),
  categoryId,
  month,
  kind: 'percent',
  basisPoints: pct * 100,
})

const settings = { startingYear: 2026, startingMonth: 1, saveNonAllocated: true, allowDissaving: true }

// The numbers from the original spreadsheet, September to November 2026.
const categories = [
  cat('job', 'income'),
  cat('rent', 'expenses'),
  cat('other-expenses', 'expenses'),
  cat('emergency', 'savings'),
  cat('etf', 'savings'),
  cat('travel', 'savings'),
]
const sheetMonths = { '2026-09': 1500.0, '2026-10': 1505.0, '2026-11': 2005.0 } // expenses besides rent
const cells: BudgetCell[] = Object.entries(sheetMonths).flatMap(([month, other]) => [
  fixed('job', month, 3119.22),
  fixed('rent', month, 486.5),
  fixed('other-expenses', month, other),
  fixed('emergency', month, 500),
  percent('etf', month, 15),
  fixed('travel', month, 200),
])

describe('computePlan with the spreadsheet figures', () => {
  const plan = computePlan(categories, cells, settings, 2026)
  const sep = plan.totals[8]!
  const oct = plan.totals[9]!
  const nov = plan.totals[10]!

  it('works out percentage lines from that month’s income', () => {
    expect(plan.amounts.get('etf')![8]).toBe(46788) // 15% of 3,119.22
  })

  it('sends the remainder to the Main Pot, negative when spending is higher (the "Future" line)', () => {
    expect(sep.expenses).toBe(198650)
    expect(sep.mainPot).toBe(-3516)
    expect(oct.mainPot).toBe(-4016)
    expect(nov.mainPot).toBe(-54016)
    expect(sep.toAllocate).toBe(0)
  })

  it('keeps a running total of everything saved, like "Pot Total"', () => {
    expect(sep.savedTotal).toBe(113272)
    expect(oct.savedTotal).toBe(226044)
    expect(nov.savedTotal).toBe(288816)
  })

  it('carries balances into the next year', () => {
    // Every other category of January 2027 is filled in with 0, so the month is complete.
    const january = categories.filter((c) => c.id !== 'job').map((c) => fixed(c.id, '2027-01', 0))
    const next = computePlan(categories, [...cells, fixed('job', '2027-01', 100), ...january], settings, 2027)
    expect(next.totals[0]!.savedTotal).toBe(288816 + 10000)
    expect(next.totals[0]!.potBalance).toBe(-3516 - 4016 - 54016 + 10000)
  })

  it('saves leftover income only once every category of the month is filled in (0 counts, blank does not)', () => {
    const partial = computePlan(categories, [fixed('job', '2026-01', 1000), fixed('rent', '2026-01', 400)], settings, 2026)
    expect(partial.totals[0]).toMatchObject({ complete: false, mainPot: 0, toAllocate: 60000 })
    const zeros = ['other-expenses', 'emergency', 'etf', 'travel'].map((id) => fixed(id, '2026-01', 0))
    const full = computePlan(categories, [fixed('job', '2026-01', 1000), fixed('rent', '2026-01', 400), ...zeros], settings, 2026)
    expect(full.totals[0]).toMatchObject({ complete: true, mainPot: 60000, toAllocate: 0 })
  })

  it('still lets the Main Pot cover an overspent month that isn’t fully planned', () => {
    const jan = computePlan(categories, [fixed('job', '2026-01', 1000), fixed('rent', '2026-01', 1200)], settings, 2026).totals[0]!
    expect(jan.mainPot).toBe(-20000)
  })
})

describe('settings', () => {
  const tight = [fixed('job', '2026-01', 1000), fixed('rent', '2026-01', 1200)]
  const surplus = [fixed('job', '2026-01', 1000), fixed('rent', '2026-01', 400)]

  it('without dissaving, an overspent month shows as negative to allocate', () => {
    const jan = computePlan(categories, tight, { ...settings, allowDissaving: false }, 2026).totals[0]!
    expect(jan.mainPot).toBe(0)
    expect(jan.toAllocate).toBe(-20000)
  })

  it('without "save non-allocated", a surplus stays to be allocated', () => {
    const jan = computePlan(categories, surplus, { ...settings, saveNonAllocated: false }, 2026).totals[0]!
    expect(jan.mainPot).toBe(0)
    expect(jan.toAllocate).toBe(60000)
  })
})

it('rolls subcategories up into their parents', () => {
  const tree = [cat('sports', 'expenses'), cat('football', 'expenses', 'sports'), cat('boots', 'expenses', 'football')]
  const plan = computePlan(tree, [fixed('boots', '2026-03', 80), fixed('football', '2026-03', 20)], settings, 2026)
  expect(plan.amounts.get('sports')![2]).toBe(10000)
  expect(plan.amounts.get('football')![2]).toBe(10000)
  expect(plan.amounts.get('boots')![2]).toBe(8000)
  expect(plan.totals[2]!.expenses).toBe(10000)
})

it('leaves archived categories out of the totals', () => {
  const archived = [{ ...cat('rent', 'expenses'), archived: true }]
  expect(computePlan(archived, [fixed('rent', '2026-01', 100)], settings, 2026).totals[0]!.expenses).toBe(0)
})

it('spreads a yearly cost into a monthly average', () => {
  expect(monthlyAverage([0, 0, 0, 0, 0, 0, 0, 0, 24000, 0, 0, 0])).toBe(2000)
})

describe('cell input', () => {
  it.each([
    ['486,50', { kind: 'fixed', cents: 48650 }],
    ['15%', { kind: 'percent', basisPoints: 1500 }],
    ['12,5 %', { kind: 'percent', basisPoints: 1250 }],
    ['', null],
    ['abc', undefined],
    ['-5%', undefined],
    ['350+300', { kind: 'fixed', cents: 65000, formula: '350+300' }],
    ['=40 * 4', { kind: 'fixed', cents: 16000, formula: '40*4' }],
  ])('%s', (input, expected) => {
    expect(parseCellInput(input)).toEqual(expected)
  })

  it('formats for editing', () => {
    expect(formatCellInput({ kind: 'fixed', cents: 48650 })).toBe('486.50')
    expect(formatCellInput({ kind: 'percent', basisPoints: 1500 })).toBe('15%')
    expect(formatCellInput({ kind: 'fixed', cents: 65000, formula: '350+300' })).toBe('350+300')
  })
})

describe('starting month', () => {
  const fromSep = { ...settings, startingMonth: 9 }
  const early = [...cells, fixed('job', '2026-03', 999), fixed('rent', '2026-03', 50)]

  it('counts months before the start as zero', () => {
    const plan = computePlan(categories, early, fromSep, 2026)
    expect(plan.totals[2]).toMatchObject({ active: false, income: 0, expenses: 0, mainPot: 0, potBalance: 0 })
    expect(plan.amounts.get('rent')![2]).toBe(0)
    expect(plan.totals[8]).toMatchObject({ active: true, mainPot: -3516, savedTotal: 113272 })
    expect(plan.activeMonths).toBe(4)
  })

  it('averages only over the active months of the first year, and all twelve after', () => {
    expect(monthlyAverage([0, 0, 0, 0, 0, 0, 0, 0, 24000, 0, 0, 0], 4)).toBe(6000)
    expect(computePlan(categories, cells, fromSep, 2027).activeMonths).toBe(12)
  })
})

describe('once-a-year categories', () => {
  const club = { ...cat('club', 'expenses'), yearly: { month: 3, cents: 24000 } }
  const year = [cat('job', 'income'), club]

  it('plans the amount in its month and 0 in the others, every year', () => {
    const plan = computePlan(year, [fixed('job', '2027-01', 1000)], settings, 2027)
    expect(plan.amounts.get('club')).toEqual([0, 0, 24000, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    expect(monthlyAverage(plan.amounts.get('club')!, plan.activeMonths)).toBe(2000)
  })

  it('lets a typed month win, and counts the category as filled in', () => {
    const plan = computePlan(year, [fixed('job', '2026-02', 1000), fixed('club', '2026-02', 15)], settings, 2026)
    expect(plan.amounts.get('club')!.slice(0, 3)).toEqual([0, 1500, 24000])
    expect(plan.totals[1]!.complete).toBe(true)
  })

  it('stops planning by itself once it has subcategories', () => {
    const plan = computePlan([...year, cat('club-kit', 'expenses', 'club')], [], settings, 2026)
    expect(plan.amounts.get('club')![2]).toBe(0)
  })
})

describe('starting amounts', () => {
  it('count savings and the Main Pot already held from the month budgeting starts', () => {
    const cats: Category[] = [{ id: 'fund', block: 'savings', parentId: null, name: 'Emergency Fund', order: 0, archived: false, startCents: 150000 }]
    const plan = computePlan(cats, [], { ...settings, startingMonth: 3, mainPotStartCents: 50000 }, 2026)
    expect(plan.totals[1]).toMatchObject({ potBalance: 0, savedTotal: 0 })
    expect(plan.totals[2]).toMatchObject({ potBalance: 50000, savedTotal: 200000 })
    expect(computePlan(cats, [], { ...settings, startingMonth: 3, mainPotStartCents: 50000 }, 2027).totals[0]).toMatchObject({ potBalance: 50000, savedTotal: 200000 })
  })
})
