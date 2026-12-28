import {
  brokenParents,
  moveError,
  nextOrder,
  normaliseCategoryName,
  reorder,
  reorderTo,
} from '../domain/categories'
import { cellId, yearlyCell, yearMonths, type BudgetCell, type CellValue } from '../domain/budget'
import { monthKey, type MonthKey } from '../domain/periods'
import { datedTagIds, normaliseTagName } from '../domain/tags'
import { matchesPattern, merchantKey, parseTagList, patternKey, type Transaction } from '../domain/transactions'
import { BLOCKS, DEFAULT_SETTINGS, type Block, type Category, type CarryOverMode, type Settings, type TagBudgetPeriod, type YearlyCost } from '../domain/types'
import { db as defaultDb, SETTINGS_KEY, type ImportRecord, type PulseDB } from './db'
import { STARTER_CATEGORIES } from './seed'

const newId = () => crypto.randomUUID()

/** First run: store default settings and the starter categories. Safe to call on every start. */
export async function ensureInitialised(db: PulseDB = defaultDb): Promise<void> {
  await db.transaction('rw', db.settings, db.categories, async () => {
    if (await db.settings.get(SETTINGS_KEY)) return
    await db.settings.put({ ...DEFAULT_SETTINGS, key: SETTINGS_KEY })
    if ((await db.categories.count()) > 0) return
    const rows: Category[] = BLOCKS.flatMap((block) =>
      STARTER_CATEGORIES[block].map((name, order) => ({
        id: newId(),
        block,
        parentId: null,
        name,
        order,
        archived: false,
      })),
    )
    await db.categories.bulkAdd(rows)
  })
  await repairData(db)
}

/**
 * Puts right what could make data vanish or loop: a category inside itself, or inside a
 * category that is gone or in another block, moves back to the top level. Runs at start
 * and after restoring a backup, so a hand-edited or damaged file can't break Pulse.
 */
export async function repairData(db: PulseDB = defaultDb): Promise<number> {
  return db.transaction('rw', db.categories, async () => {
    const broken = brokenParents(await db.categories.toArray())
    await Promise.all(broken.map((id) => db.categories.update(id, { parentId: null })))
    return broken.length
  })
}

export async function getSettings(db: PulseDB = defaultDb): Promise<Settings> {
  const row = await db.settings.get(SETTINGS_KEY)
  if (!row) return DEFAULT_SETTINGS
  const { key: _key, ...settings } = row
  return { ...DEFAULT_SETTINGS, ...settings }
}

export async function updateSettings(patch: Partial<Settings>, db: PulseDB = defaultDb): Promise<void> {
  const current = await getSettings(db)
  await db.settings.put({ ...current, ...patch, key: SETTINGS_KEY })
}

export async function addCategory(
  block: Block,
  name: string,
  parentId: string | null = null,
  db: PulseDB = defaultDb,
): Promise<string> {
  const clean = normaliseCategoryName(name)
  if (!clean) throw new Error('Give the category a name.')
  return db.transaction('rw', db.categories, async () => {
    const all = await db.categories.toArray()
    if (parentId !== null) {
      const parent = all.find((c) => c.id === parentId)
      if (!parent || parent.block !== block) throw new Error('Parent category not found in this block.')
    }
    const id = newId()
    await db.categories.add({
      id,
      block,
      parentId,
      name: clean,
      order: nextOrder(all, block, parentId),
      archived: false,
    })
    return id
  })
}

export async function renameCategory(id: string, name: string, db: PulseDB = defaultDb): Promise<void> {
  const clean = normaliseCategoryName(name)
  if (!clean) throw new Error('Give the category a name.')
  await db.categories.update(id, { name: clean })
}

export async function moveCategory(id: string, newParentId: string | null, db: PulseDB = defaultDb): Promise<void> {
  await db.transaction('rw', db.categories, async () => {
    const all = await db.categories.toArray()
    const error = moveError(all, id, newParentId)
    if (error) throw new Error(error)
    const moving = all.find((c) => c.id === id)!
    if (moving.parentId === newParentId) return
    await db.categories.update(id, {
      parentId: newParentId,
      order: nextOrder(all, moving.block, newParentId),
    })
  })
}

export async function shiftCategory(id: string, direction: -1 | 1, db: PulseDB = defaultDb): Promise<void> {
  await db.transaction('rw', db.categories, async () => {
    const changes = reorder(await db.categories.toArray(), id, direction)
    await Promise.all(changes.map(({ id, order }) => db.categories.update(id, { order })))
  })
}

/** Puts a category at a position among its siblings (after dragging it there). */
export async function placeCategory(id: string, toIndex: number, db: PulseDB = defaultDb): Promise<void> {
  await db.transaction('rw', db.categories, async () => {
    const changes = reorderTo(await db.categories.toArray(), id, toIndex)
    await Promise.all(changes.map(({ id, order }) => db.categories.update(id, { order })))
  })
}

export async function setCategoryArchived(id: string, archived: boolean, db: PulseDB = defaultDb): Promise<void> {
  await db.categories.update(id, { archived })
}

export async function setCategoryCarryOver(
  id: string,
  carryOver: CarryOverMode | undefined,
  db: PulseDB = defaultDb,
): Promise<void> {
  await db.categories.update(id, { carryOver })
}

/** Counts a top-level category as essential spending, or as part of the safety net, for the Dashboard's Safety net. */
/** What a savings category already held when budgeting started. */
export async function setCategoryStart(id: string, cents: number, db: PulseDB = defaultDb): Promise<void> {
  if (!Number.isInteger(cents) || cents < 0) throw new Error('Type an amount of 0 or more.')
  await db.categories.update(id, { startCents: cents || undefined })
}

export async function setCategoryFlag(id: string, flag: 'essential' | 'safetyNet', on: boolean, db: PulseDB = defaultDb): Promise<void> {
  await db.categories.update(id, { [flag]: on })
}

/**
 * Makes a category a once-a-year cost, changes its month or amount, or (undefined) makes
 * it monthly again. Turning it on clears what was typed from `fromYear` on, so the yearly
 * amount shows; turning it off types the yearly amounts into `fromYear`, so nothing vanishes.
 */
export async function setCategoryYearly(
  id: string,
  yearly: YearlyCost | undefined,
  fromYear: number,
  db: PulseDB = defaultDb,
): Promise<void> {
  if (yearly && (!Number.isInteger(yearly.month) || yearly.month < 1 || yearly.month > 12 || yearly.cents < 0)) {
    throw new Error('Pick a month and an amount of 0 or more.')
  }
  await db.transaction('rw', db.categories, db.budgetCells, async () => {
    const category = await db.categories.get(id)
    if (!category) throw new Error('That category no longer exists.')
    const from = monthKey(fromYear, 1)
    if (yearly && !category.yearly) {
      const typed = await db.budgetCells.where('categoryId').equals(id).toArray()
      await db.budgetCells.bulkDelete(typed.filter((c) => c.month >= from).map((c) => c.id))
    }
    if (!yearly && category.yearly) {
      const typed = new Set((await db.budgetCells.where('categoryId').equals(id).primaryKeys()) as string[])
      const cells: BudgetCell[] = yearMonths(fromYear)
        .map((m) => yearlyCell(category, m)!)
        .filter((c) => !typed.has(c.id))
        .map((c) => ({ id: c.id, categoryId: id, month: c.month, kind: 'fixed', cents: c.kind === 'fixed' ? c.cents : 0 }))
      await db.budgetCells.bulkPut(cells)
    }
    await db.categories.update(id, { yearly })
  })
}

/** True when a planner cell holds an amount: a share of income, or anything other than 0. */
const holdsAmount = (cell: BudgetCell) => cell.kind === 'percent' || cell.cents !== 0

/**
 * Deletes a category that has no subcategories. Its planner cells go with it. Months planned at 0,
 * and the zeros a once-a-year category shows outside its month, don't count as amounts. With
 * `withAmounts` (Settings → Categories, "Delete with amounts") a category with amounts can go too.
 * Tracked transactions always keep it: archive it instead.
 */
export async function deleteCategory(id: string, db: PulseDB = defaultDb, { withAmounts = false } = {}): Promise<void> {
  await db.transaction('rw', [db.categories, db.budgetCells, db.transactions, db.labEntries], async () => {
    const category = await db.categories.get(id)
    if (!category) return
    const children = await db.categories.where('parentId').equals(id).count()
    if (children > 0) throw new Error('Move or delete its subcategories first.')
    const cells = await db.budgetCells.where('categoryId').equals(id).toArray()
    if (!withAmounts && (cells.some(holdsAmount) || (category.yearly?.cents ?? 0) > 0)) {
      throw new Error('This category has amounts in the planner. Archive it, clear its amounts, or turn on "Delete with amounts".')
    }
    if ((await db.transactions.where('categoryId').equals(id).count()) > 0) {
      throw new Error('This category has tracked transactions. Archive it instead.')
    }
    await db.budgetCells.bulkDelete(cells.map((c) => c.id))
    // Pretend amounts in the Lab go with it.
    await db.labEntries.where('categoryId').equals(id).delete()
    await db.categories.delete(id)
  })
}

export async function addTag(name: string, db: PulseDB = defaultDb): Promise<string> {
  const clean = normaliseTagName(name)
  if (!clean) throw new Error('Give the tag a name.')
  const existing = await db.tags.where('name').equals(clean).first()
  if (existing) return existing.id
  const id = newId()
  await db.tags.add({ id, name: clean })
  return id
}

export async function renameTag(id: string, name: string, db: PulseDB = defaultDb): Promise<void> {
  const clean = normaliseTagName(name)
  if (!clean) throw new Error('Give the tag a name.')
  const clash = await db.tags.where('name').equals(clean).first()
  if (clash && clash.id !== id) throw new Error(`#${clean} already exists.`)
  await db.tags.update(id, { name: clean })
}

export async function deleteTag(id: string, db: PulseDB = defaultDb): Promise<void> {
  await db.transaction('rw', db.tags, db.transactions, async () => {
    await db.transactions
      .where('tagIds')
      .equals(id)
      .modify((t) => {
        t.tagIds = t.tagIds.filter((tagId) => tagId !== id)
      })
    await db.tags.delete(id)
  })
}

/** Sets or clears (null) the amount to aim for over everything with this tag. */
export async function setTagBudget(
  id: string,
  cents: number | null,
  db: PulseDB = defaultDb,
  period: TagBudgetPeriod = 'total',
): Promise<void> {
  if (cents !== null && cents <= 0) throw new Error('Type an amount like 1500, or leave it empty for no budget.')
  await db.tags.update(id, { budgetCents: cents ?? undefined, budgetPeriod: cents === null ? undefined : period })
}

/**
 * Gives a tag its days (or clears them with nulls). Expenses already on those days get the
 * tag now; later ones get it when they are added or imported. Clearing keeps the tags given.
 */
export async function setTagDates(id: string, from: string | null, to: string | null, db: PulseDB = defaultDb): Promise<number> {
  if ((from === null) !== (to === null)) throw new Error('Pick both a first and a last day.')
  if (from !== null && to !== null && from > to) throw new Error('The first day comes after the last one.')
  return db.transaction('rw', db.tags, db.transactions, async () => {
    await db.tags.update(id, { from: from ?? undefined, to: to ?? undefined })
    if (from === null || to === null) return 0
    return db.transactions
      .where('date')
      .between(from, to, true, true)
      .filter((t) => t.block === 'expenses' && !t.tagIds.includes(id))
      .modify((t) => {
        t.tagIds = [...t.tagIds, id]
      })
  })
}

export async function setTagArchived(id: string, archived: boolean, db: PulseDB = defaultDb): Promise<void> {
  await db.tags.update(id, { archived })
}

/** Moves every transaction of one tag to another (#foot into #football) and deletes the first. */
export async function mergeTags(fromId: string, intoId: string, db: PulseDB = defaultDb): Promise<void> {
  if (fromId === intoId) return
  await db.transaction('rw', db.tags, db.transactions, async () => {
    const [from, into] = await db.tags.bulkGet([fromId, intoId])
    if (!from || !into) throw new Error('This tag no longer exists.')
    await db.transactions
      .where('tagIds')
      .equals(fromId)
      .modify((t) => {
        t.tagIds = [...new Set(t.tagIds.map((id) => (id === fromId ? intoId : id)))]
      })
    if (into.budgetCents === undefined && from.budgetCents !== undefined) {
      await db.tags.update(intoId, { budgetCents: from.budgetCents, budgetPeriod: from.budgetPeriod })
    }
    await db.tags.delete(fromId)
  })
}

/** Sets one planner cell, or clears it when `value` is null. */
export async function setBudgetCell(
  categoryId: string,
  month: MonthKey,
  value: CellValue | null,
  db: PulseDB = defaultDb,
): Promise<void> {
  await setBudgetCells([{ categoryId, month, value }], db)
}

/**
 * A once-a-year category keeps its amount on the category, so it comes back every year: an
 * amount typed in its month (or that month cleared) changes that amount instead of the one cell.
 */
async function yearlyAmounts(
  writes: Array<{ categoryId: string; month: MonthKey; value: CellValue | null }>,
  db: PulseDB,
): Promise<Array<{ categoryId: string; month: MonthKey; value: CellValue | null }>> {
  const ids = [...new Set(writes.map((w) => w.categoryId))]
  const yearly = new Map((await db.categories.bulkGet(ids)).filter((c): c is Category => !!c?.yearly).map((c) => [c.id, c]))
  const rest: typeof writes = []
  for (const w of writes) {
    const category = yearly.get(w.categoryId)
    const inItsMonth = category && Number(w.month.slice(5)) === category.yearly!.month
    const plain = w.value === null || (w.value.kind === 'fixed' && !w.value.formula)
    if (!inItsMonth || !plain) {
      rest.push(w)
      continue
    }
    const cents = w.value?.kind === 'fixed' ? w.value.cents : 0
    // Years before this one keep what they had planned.
    const year = Number(w.month.slice(0, 4))
    for (let y = (await getSettings(db)).startingYear; y < year && category.yearly!.cents !== cents; y++) {
      const id = cellId(category.id, monthKey(y, category.yearly!.month))
      if (!(await db.budgetCells.get(id))) await db.budgetCells.put({ id, categoryId: category.id, month: monthKey(y, category.yearly!.month), kind: 'fixed', cents: category.yearly!.cents } as BudgetCell)
    }
    await db.categories.update(category.id, { yearly: { ...category.yearly!, cents } })
    category.yearly = { ...category.yearly!, cents }
    await db.budgetCells.delete(cellId(w.categoryId, w.month))
  }
  return rest
}

/** Copies a cell's value into the given months (e.g. "the rest of the year"). */
export async function fillBudgetCells(
  categoryId: string,
  from: MonthKey,
  months: MonthKey[],
  db: PulseDB = defaultDb,
): Promise<void> {
  await db.transaction('rw', db.budgetCells, async () => {
    const source = await db.budgetCells.get(cellId(categoryId, from))
    for (const month of months) {
      if (month === from) continue
      if (!source) await db.budgetCells.delete(cellId(categoryId, month))
      else await db.budgetCells.put({ ...source, id: cellId(categoryId, month), month })
    }
  })
}

/** Copies every planned amount of one year into the next, for categories that have none there yet. */
export async function copyYear(fromYear: number, db: PulseDB = defaultDb): Promise<number> {
  return db.transaction('rw', db.budgetCells, async () => {
    const source = await db.budgetCells.where('month').startsWith(`${fromYear}-`).toArray()
    const targetPrefix = `${fromYear + 1}-`
    const existing = await db.budgetCells.where('month').startsWith(targetPrefix).toArray()
    const taken = new Set(existing.map((c) => c.categoryId))
    const copies = source
      .filter((c) => !taken.has(c.categoryId))
      .map((c) => {
        const month = targetPrefix + c.month.slice(5)
        return { ...c, id: cellId(c.categoryId, month), month }
      })
    await db.budgetCells.bulkPut(copies)
    return copies.length
  })
}

/** Writes several planner cells at once (fill, paste, clear); null clears a cell. */
export async function setBudgetCells(
  all: Array<{ categoryId: string; month: MonthKey; value: CellValue | null }>,
  db: PulseDB = defaultDb,
): Promise<void> {
  await db.transaction('rw', db.budgetCells, db.categories, db.settings, async () => {
    const writes = await yearlyAmounts(all, db)
    const clears = writes.filter((w) => w.value === null).map((w) => cellId(w.categoryId, w.month))
    const puts = writes.flatMap((w) =>
      w.value === null ? [] : [{ id: cellId(w.categoryId, w.month), categoryId: w.categoryId, month: w.month, ...w.value } as BudgetCell],
    )
    await db.budgetCells.bulkDelete(clears)
    await db.budgetCells.bulkPut(puts)
  })
}

/** What a person fills in for a transaction; the rest is filled in here. */
export interface TransactionInput {
  date: string
  block: Block
  categoryId: string | null
  cents: number
  details: string
  /** Tags as typed, e.g. "#football #kids". New tags are created. */
  tags?: string
  /** The Revolut pocket it was paid from; '' for none. */
  pocket?: string
}

function checkTransaction(input: Omit<TransactionInput, 'tags'>, categories: Category[]): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error('Pick a date.')
  if (!Number.isInteger(input.cents) || input.cents <= 0) throw new Error('Type an amount above zero.')
  if (input.categoryId !== null) {
    const category = categories.find((c) => c.id === input.categoryId)
    if (!category) throw new Error('Pick a category.')
    if (category.block !== input.block) throw new Error('That category belongs to another block.')
  }
}

async function tagIdsFor(input: string | undefined, db: PulseDB): Promise<string[]> {
  const ids: string[] = []
  for (const name of parseTagList(input ?? '')) {
    const id = await addTag(name, db)
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

export async function addTransaction(input: TransactionInput, db: PulseDB = defaultDb): Promise<string> {
  return db.transaction('rw', db.transactions, db.categories, db.tags, async () => {
    checkTransaction(input, await db.categories.toArray())
    const id = newId()
    await db.transactions.add({
      id,
      date: input.date,
      block: input.block,
      categoryId: input.categoryId,
      cents: input.cents,
      details: input.details.trim(),
      tagIds: [...new Set([...(await tagIdsFor(input.tags, db)), ...datedTagIds(await db.tags.toArray(), input.date, input.block)])],
      source: 'manual',
      createdAt: Date.now(),
      ...(input.pocket ? { pocket: input.pocket } : {}),
    })
    return id
  })
}

/**
 * Adds a copy of a transaction on another day, e.g. the same rent next month. The copy keeps
 * the category, amount, details, pocket and tags, and counts as typed by hand.
 */
export async function copyTransaction(id: string, date: string, db: PulseDB = defaultDb): Promise<string> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Pick a date to copy it to.')
  return db.transaction('rw', db.transactions, db.tags, async () => {
    const t = await db.transactions.get(id)
    if (!t) throw new Error('That transaction no longer exists.')
    const tags = await db.tags.toArray()
    const dated = new Set(tags.filter((tag) => tag.from && tag.to).map((tag) => tag.id))
    const copy: Transaction = {
      id: newId(),
      date,
      block: t.block,
      categoryId: t.categoryId,
      cents: t.cents,
      details: t.details,
      // A trip's dated tag only comes along if the new day is in the trip.
      tagIds: [...new Set([...t.tagIds.filter((tid) => !dated.has(tid)), ...datedTagIds(tags, date, t.block)])],
      source: 'manual',
      createdAt: Date.now(),
    }
    if (t.pocket) copy.pocket = t.pocket
    await db.transactions.add(copy)
    return copy.id
  })
}

/** Changes some fields of a transaction. Tags, when given, replace the old ones. */
export async function updateTransaction(
  id: string,
  patch: Partial<TransactionInput>,
  db: PulseDB = defaultDb,
): Promise<void> {
  await db.transaction('rw', db.transactions, db.categories, db.tags, async () => {
    const current = await db.transactions.get(id)
    if (!current) throw new Error('This transaction no longer exists.')
    const { tags, ...fields } = patch
    const next: Transaction = { ...current, ...fields, editedAt: Date.now() }
    if (fields.details !== undefined) next.details = fields.details.trim()
    if (fields.pocket === '') delete next.pocket
    checkTransaction(next, await db.categories.toArray())
    if (tags !== undefined) next.tagIds = await tagIdsFor(tags, db)
    await db.transactions.put(next)
  })
}

export async function deleteTransaction(id: string, db: PulseDB = defaultDb): Promise<void> {
  await db.transaction('rw', [db.transactions, db.skippedImports, db.wishItems, db.resaleItems], async () => {
    const t = await db.transactions.get(id)
    await db.transactions.delete(id)
    // A purchase or sale pointing at it loses the link, so nothing points at a payment that's gone.
    const unlink = <T extends { transactionId?: string; transactionLinked?: boolean }>(item: T) => {
      if (item.transactionId !== id) return
      delete item.transactionId
      delete item.transactionLinked
    }
    await db.wishItems.toCollection().modify(unlink)
    await db.resaleItems.toCollection().modify(unlink)
    // A bank row you deleted stays deleted: importing the statement again offers it unticked.
    if (t?.importKey) await db.skippedImports.put({ importKey: t.importKey, merchant: '', deleted: true })
  })
}

export interface ImportRow {
  date: string
  block: Block
  categoryId: string | null
  cents: number
  details: string
  importKey: string
  pocket?: string
  /** A transaction typed in by hand for the same payment: the bank row takes its place, keeping its tags. */
  replaces?: string
}

/**
 * Saves reviewed bank rows. Rows imported before (same importKey) are skipped. The rows
 * left out on purpose are remembered, so the next import doesn't offer them again.
 * Returns how many were added.
 */
/** Which typed-in transactions the bank rows took the place of, and whether a purchase or sale was linked to them. */
async function takenByRecord(takenBy: Map<string, string>, db: PulseDB): Promise<NonNullable<ImportRecord['takenBy']>> {
  const linked = new Set<string>()
  for (const item of [...(await db.wishItems.toArray()), ...(await db.resaleItems.toArray())])
    if (item.transactionId && item.transactionLinked) linked.add(item.transactionId)
  return [...takenBy].map(([from, to]) => ({ from, to, ...(linked.has(from) ? { linked: true } : {}) }))
}

export async function importTransactions(
  rows: ImportRow[],
  source: Transaction['source'],
  db: PulseDB = defaultDb,
  leftOut: Array<{ importKey: string; details: string }> = [],
  fileName = 'Statement',
): Promise<number> {
  return db.transaction('rw', [db.transactions, db.categories, db.skippedImports, db.imports, db.tags, db.wishItems, db.resaleItems], async () => {
    const categories = await db.categories.toArray()
    const tags = await db.tags.toArray()
    const replaced: Transaction[] = []
    const importId = newId()
    const known = new Set(
      (await db.transactions.where('importKey').anyOf(rows.map((r) => r.importKey)).toArray()).map((t) => t.importKey),
    )
    const now = Date.now()
    const fresh: Transaction[] = []
    /** Typed-in transaction → the bank row taking its place. */
    const takenBy = new Map<string, string>()
    for (const row of rows) {
      if (known.has(row.importKey)) continue
      known.add(row.importKey)
      checkTransaction(row, categories)
      const { pocket, replaces, ...fields } = row
      const manual = replaces ? await db.transactions.get(replaces) : undefined
      const id = newId()
      if (manual) {
        replaced.push(manual)
        takenBy.set(manual.id, id)
      }
      fresh.push({
        ...fields,
        ...(pocket ? { pocket } : {}),
        id,
        details: row.details.trim(),
        tagIds: [...new Set([...(manual?.tagIds ?? []), ...datedTagIds(tags, row.date, row.block)])],
        source,
        importId,
        createdAt: now + fresh.length,
      })
    }
    await db.transactions.bulkDelete(replaced.map((t) => t.id))
    if (fresh.length > 0)
      await db.imports.add({ id: importId, fileName, at: now, count: fresh.length, replaced, ...(takenBy.size > 0 ? { takenBy: await takenByRecord(takenBy, db) } : {}) })
    await db.transactions.bulkAdd(fresh)
    // A purchase or sale added from the Wishlist or Resale now points at the bank row, linked: undoing it keeps the row.
    if (takenBy.size > 0) {
      const relink = <T extends { transactionId?: string; transactionLinked?: boolean }>(item: T) => {
        const to = item.transactionId && takenBy.get(item.transactionId)
        if (to) Object.assign(item, { transactionId: to, transactionLinked: true })
      }
      await db.wishItems.toCollection().modify(relink)
      await db.resaleItems.toCollection().modify(relink)
    }
    await db.skippedImports.bulkPut(leftOut.map((r) => ({ importKey: r.importKey, merchant: merchantKey(r.details) })))
    // Imported after all: no longer skipped.
    await db.skippedImports.bulkDelete(fresh.map((t) => t.importKey!))
    return fresh.length
  })
}

/** What is already known about these bank rows: imported, or left out on purpose before. */
export async function importStatus(
  keys: string[],
  db: PulseDB = defaultDb,
): Promise<{ imported: Set<string>; skipped: Set<string>; deleted: Set<string>; skippedMerchants: Set<string>; interest: string[] }> {
  const imported = new Set((await db.transactions.where('importKey').anyOf(keys).toArray()).map((t) => t.importKey!))
  const all = await db.skippedImports.toArray()
  const mine = all.filter((s) => keys.includes(s.importKey))
  return {
    imported,
    skipped: new Set(mine.filter((s) => !s.deleted).map((s) => s.importKey)),
    deleted: new Set(mine.filter((s) => s.deleted).map((s) => s.importKey)),
    // Only rows left out while importing say anything about the merchant.
    skippedMerchants: new Set(all.filter((s) => !s.deleted && s.merchant).map((s) => s.merchant)),
    // Interest imported before, so overlapping statements don't count a day twice.
    interest: (await db.transactions.where('importKey').startsWith('revolut|interest|').toArray()).map((t) => t.importKey!),
  }
}

/** Adds or removes one category of a pocket. Reads the stored list first, so quick clicks don't undo each other. */
export async function togglePocketCategory(
  name: string,
  categoryId: string,
  linked: boolean,
  db: PulseDB = defaultDb,
): Promise<void> {
  await db.transaction('rw', db.pockets, async () => {
    const current = (await db.pockets.get(name))?.categoryIds ?? []
    const next = linked ? [...current, categoryId] : current.filter((id) => id !== categoryId)
    await db.pockets.put({ name, categoryIds: [...new Set(next)] })
  })
}

/** Links a Revolut pocket to the categories its money is meant for. */
export async function setPocketCategories(name: string, categoryIds: string[], db: PulseDB = defaultDb): Promise<void> {
  await db.pockets.put({ name, categoryIds: [...new Set(categoryIds)] })
}

/** Hides an expected monthly payment for one month ("not this month"). */
export async function skipExpected(key: string, month: MonthKey, db: PulseDB = defaultDb): Promise<void> {
  await db.skippedRecurring.put({ id: `${key}|${month}` })
}

/**
 * Removes everything one import added and puts back the transactions it replaced.
 * Rows left out during that import stay remembered. Returns how many were removed.
 */
export async function undoImport(id: string, db: PulseDB = defaultDb): Promise<number> {
  return db.transaction('rw', [db.transactions, db.imports, db.wishItems, db.resaleItems], async () => {
    const record = await db.imports.get(id)
    if (!record) throw new Error('This import was already undone.')
    const added = await db.transactions.where('importId').equals(id).primaryKeys()
    await db.transactions.bulkDelete(added)
    await db.transactions.bulkPut(record.replaced)
    // Purchases and sales point back at what they pointed at before; linked to a bank row that's gone, they lose the link.
    const back = new Map((record.takenBy ?? []).map((t) => [t.to, { id: t.from, linked: t.linked === true }]))
    const gone = new Set(added)
    const unlink = <T extends { transactionId?: string; transactionLinked?: boolean }>(item: T) => {
      if (!item.transactionId || !gone.has(item.transactionId)) return
      const from = back.get(item.transactionId)
      if (from) {
        item.transactionId = from.id
        // Linked before the import: it was there before the purchase or sale, so it stays linked.
        if (from.linked) item.transactionLinked = true
        else delete item.transactionLinked
      } else {
        delete item.transactionId
        delete item.transactionLinked
      }
    }
    await db.wishItems.toCollection().modify(unlink)
    await db.resaleItems.toCollection().modify(unlink)
    await db.imports.delete(id)
    return added.length
  })
}

/** Sets (or, with null, removes) the category a merchant always gets on import. */
export async function setMerchantRule(merchant: string, categoryId: string | null, db: PulseDB = defaultDb): Promise<void> {
  const { forgottenAt } = (await db.merchantRules.get(merchant)) ?? {}
  // A rule deleted before keeps its moment, so what was forgotten stays forgotten.
  const keep = forgottenAt === undefined ? {} : { forgottenAt }
  if (categoryId !== null) await db.merchantRules.put({ merchant, categoryId, ...keep })
  else if (forgottenAt !== undefined) await db.merchantRules.put({ merchant, ...keep })
  else await db.merchantRules.delete(merchant)
}

/** Blocks or unblocks suggestions for a shop. A blocked shop gets no category on import. */
export async function setMerchantBlocked(merchant: string, blocked: boolean, db: PulseDB = defaultDb): Promise<void> {
  const current = (await db.merchantRules.get(merchant)) ?? { merchant }
  if (blocked) return void (await db.merchantRules.put({ merchant, blocked: true, ...(current.forgottenAt !== undefined ? { forgottenAt: current.forgottenAt } : {}) }))
  const { blocked: _b, ...rest } = current
  if (rest.categoryId === undefined && rest.forgottenAt === undefined) await db.merchantRules.delete(merchant)
  else await db.merchantRules.put(rest)
}

/**
 * Adds a rule of your own: every description containing `text` gets the category. Refused
 * when no transaction contains it yet, so no rule sits there unused.
 */
export async function addPatternRule(text: string, categoryId: string, db: PulseDB = defaultDb): Promise<void> {
  const clean = text.trim()
  if (clean.length < 2) throw new Error('Type at least 2 letters the details should contain.')
  const matches = await db.transactions.filter((t) => matchesPattern(t.details, clean)).count()
  if (matches === 0) throw new Error(`No transaction contains “${clean}” yet.`)
  await db.merchantRules.put({ merchant: patternKey(clean), contains: clean, categoryId })
}

/** Deletes a shop's rule: imports stop suggesting a category for it until you pick one again. */
export async function forgetMerchant(merchant: string, db: PulseDB = defaultDb): Promise<void> {
  await db.merchantRules.put({ merchant, forgottenAt: Date.now() })
}

/** Adds and removes tags on several transactions at once. New tags are created. */
export async function retagTransactions(
  ids: string[],
  add: string[],
  remove: string[],
  db: PulseDB = defaultDb,
): Promise<void> {
  await db.transaction('rw', db.transactions, db.tags, async () => {
    const addIds: string[] = []
    for (const name of add) {
      if (normaliseTagName(name)) addIds.push(await addTag(name, db))
    }
    const removeIds = (await db.tags.where('name').anyOf(remove.map(normaliseTagName)).toArray()).map((t) => t.id)
    await db.transactions
      .where('id')
      .anyOf(ids)
      .modify((t) => {
        t.tagIds = [...new Set([...t.tagIds.filter((id) => !removeIds.includes(id)), ...addIds])]
        t.editedAt = Date.now()
      })
  })
}

/** Removes some rows of an import (picked in the import history). */
export async function removeImportedRows(importId: string, ids: string[], db: PulseDB = defaultDb): Promise<void> {
  await db.transaction('rw', db.transactions, db.imports, db.skippedImports, async () => {
    const rows = (await db.transactions.bulkGet(ids)).filter((t): t is Transaction => t?.importId === importId)
    await db.transactions.bulkDelete(rows.map((t) => t.id))
    await db.skippedImports.bulkPut(rows.filter((t) => t.importKey).map((t) => ({ importKey: t.importKey!, merchant: '', deleted: true })))
    const left = await db.transactions.where('importId').equals(importId).count()
    if (left === 0) await db.imports.delete(importId)
  })
}
