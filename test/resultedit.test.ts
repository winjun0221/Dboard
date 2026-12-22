import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'
import { Manager, type Live } from '../src/main/conn'
import type { Session } from '../src/main/drivers/base'
import { setSqliteWorkerCode } from '../src/main/drivers/sqlite'
import { buildResultChanges, patchRows, resultChangesAsSql } from '../src/shared/edit'
import { applyResultEdits, rerunResult, resultSource } from '../src/main/resultedit'
import type { Cell, ResultEdit, ResultSource, StatementResult, TableRef } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

let clean: (() => Promise<void>) | null = null
afterEach(async () => {
  await clean?.()
  clean = null
})

/** cancel() only exists for the worker thread the app uses */
async function buildWorker(): Promise<string> {
  const r = await build({ entryPoints: ['src/main/sqlite-worker.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' })
  return r.outputFiles[0].text
}

async function open(kind: 'sqlite' | 'duckdb') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-edit-'))
  const file = path.join(dir, kind === 'sqlite' ? 'a.db' : 'a.duckdb')
  if (kind === 'sqlite') fs.writeFileSync(file, '')
  const m = new Manager(memoryKeys())
  clean = async () => {
    await m.disconnectAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const live = await m.connect('k', resolved(config(kind, { id: 'k', file })))
  const s = await m.editorSession('k', 'tab', kind === 'sqlite' ? 'main' : 'a', kind === 'sqlite' ? '' : 'main')
  const other = await m.editorSession('k', 'other', kind === 'sqlite' ? 'main' : 'a', kind === 'sqlite' ? '' : 'main')
  return { live, s, other }
}

const run = async (s: Session, sql: string): Promise<StatementResult> => (await s.runManaged(sql, 500)).at(-1)!
const save = (live: Live, s: Session, ref: TableRef, edits: ResultEdit[]) => applyResultEdits(live, s, ref, { edits, deletes: [], inserts: [] })
const names = (r: StatementResult) => (r.columns ?? []).map((c) => c.name)
const rows = async (s: Session, sql: string) => (await s.query(sql)).rows

/** Edit as the screen does: `values` by table column on result row `i` */
function edit(src: ResultSource, r: StatementResult, i: number, values: Record<string, Cell>) {
  const cells = Object.fromEntries(Object.entries(values).map(([k, v]) => [src.columns.findIndex((c) => c?.name === k), v]))
  return buildResultChanges(src, r.rows, { cells: { [i]: cells }, deleted: [], added: [] }).changes.edits[0]
}

describe('editing query results', () => {
  for (const kind of ['sqlite', 'duckdb'] as const) {
    it(`${kind}: saves on the editor's connection and refuses what it cannot be sure of`, async () => {
      const { live, s, other } = await open(kind)
      await run(s, 'CREATE TABLE items (id INTEGER PRIMARY KEY, name VARCHAR(50), price DOUBLE)')
      await run(s, 'CREATE TABLE plain (a INTEGER)')
      await run(s, "INSERT INTO items VALUES (1, 'a', 1.5), (2, 'b', 2.5), (3, NULL, 3.5)")

      const sql = 'SELECT i.name AS label, i.*, price * 2 AS twice FROM items i WHERE id < 10 ORDER BY id'
      const r = await run(s, sql)
      const src = await resultSource(live, s, sql, names(r))
      expect(src.key).toEqual(['id'])
      expect(src.columns.map((c) => c && [c.name, c.writable])).toEqual([['name', true], ['id', true], ['name', false], ['price', true], null])

      const done = await save(live, s, src.ref, [edit(src, r, 0, { name: "it's" }), edit(src, r, 1, { name: null, price: 9 })])
      expect(done).toMatchObject({ committed: true, rows: [{ id: 1, name: "it's", price: 1.5 }, { id: 2, name: null, price: 9 }] })
      expect(await rows(other, 'SELECT id, name, price FROM items ORDER BY id')).toEqual([[1, "it's", 1.5], [2, null, 9], [3, null, 3.5]])
      // Shown again in both places; the expression keeps its old value until the query runs again
      expect(patchRows(src, r.rows, done.rows.map((values, row) => ({ row, values })))).toEqual([["it's", 1, "it's", 1.5, 3], [null, 2, null, 9, 5], [null, 3, null, 3.5, 7]])

      // Row changed elsewhere since it was shown: nothing is saved, the valid edit included
      const r2 = await run(s, 'SELECT * FROM items ORDER BY id')
      await run(other, "UPDATE items SET name = 'new' WHERE id = 2")
      await expect(save(live, s, src.ref, [edit(src, { ...r2, rows: r2.rows.map((x) => [x[1], ...x, null]) }, 0, { price: 100 }), edit(src, { ...r2, rows: r2.rows.map((x) => [x[1], ...x, null]) }, 1, { price: 100 })])).rejects.toThrow('다른 곳에서')
      expect(await rows(other, 'SELECT count(*) FROM items WHERE price = 100')).toEqual([[0]])

      const why = async (q: string) => resultSource(live, s, q, names(await run(s, q))).then(() => 'ok', (e: Error) => e.message)
      expect(await why('SELECT name, price FROM items')).toContain('기본 키 열(id)')
      // price shown as id must not be taken for the key
      expect(await why('SELECT price AS id, name FROM items')).toContain('기본 키 열(id)')
      expect(await why('SELECT * FROM plain')).toContain('기본 키가 없어서')
      expect(await why('SELECT DISTINCT * FROM items')).toContain('표 하나를')
      expect(await why('SELECT i.* FROM items i JOIN plain p ON p.a = i.id')).toContain('표 하나를')
      expect(await why('SELECT id, name FROM items')).toBe('ok')
    })

    it(`${kind}: adds and deletes rows together with edits, or saves none of them`, async () => {
      const { live, s, other } = await open(kind)
      await run(s, `CREATE TABLE items (id INTEGER PRIMARY KEY${kind === 'duckdb' ? " DEFAULT 100" : ''}, name VARCHAR(50) NOT NULL, price DOUBLE DEFAULT 9.5)`)
      await run(s, "INSERT INTO items VALUES (1, 'a', 1.5), (2, 'b', 2.5), (3, 'c', 3.5)")
      const sql = 'SELECT id, name, price * 2 AS twice, price FROM items ORDER BY id'
      const r = await run(s, sql)
      const src = await resultSource(live, s, sql, names(r))
      const p = buildResultChanges(src, r.rows, { cells: { 0: { 1: 'gone too' }, 2: { 1: 'C' } }, deleted: [1, 0], added: [{ 1: 'new', 2: 'ignored' }, { 0: 50, 1: 'fifty', 3: null }] })
      expect(p.rows).toEqual([2])
      expect(resultChangesAsSql(live.mod.dialect, src, p.changes).map((x) => x.split(' ')[0])).toEqual(['UPDATE', 'DELETE', 'DELETE', 'INSERT', 'INSERT'])
      const bad = { ...p.changes, inserts: [...p.changes.inserts, { id: 50, name: 'twice' }] }
      await expect(applyResultEdits(live, s, src.ref, bad)).rejects.toThrow()
      expect(await rows(other, 'SELECT id, name FROM items ORDER BY id')).toEqual([[1, 'a'], [2, 'b'], [3, 'c']])

      expect((await applyResultEdits(live, s, src.ref, p.changes)).rows).toEqual([{ id: 3, name: 'C', price: 3.5 }])
      const id = kind === 'duckdb' ? 100 : 4
      expect((await rows(other, 'SELECT * FROM items ORDER BY id')).map((x) => x.map(String))).toEqual([['3', 'C', '3.5'], [String(id), 'new', '9.5'], ['50', 'fifty', 'null']].sort((a, b) => Number(a[0]) - Number(b[0])))
      const again = await rerunResult(live, s, sql, 500)
      expect(again?.rows).toHaveLength(3)
      expect(again?.place).toBe(r.place)
      expect(await rerunResult(live, s, 'DELETE FROM items', 500)).toBeNull()

      // Deleting a row someone else changed
      await run(other, "UPDATE items SET name = 'theirs' WHERE id = 3")
      const del = buildResultChanges(src, again!.rows, { cells: {}, deleted: [0], added: [] }).changes
      await expect(applyResultEdits(live, s, src.ref, del)).rejects.toThrow('다른 곳에서')
    })

    it(`${kind}: a temp table with the same name is the one that changes`, async () => {
      const { live, s, other } = await open(kind)
      await run(s, 'CREATE TABLE t (id INTEGER PRIMARY KEY, v VARCHAR(10))')
      await run(s, "INSERT INTO t VALUES (1, 'real')")
      const before = s.place
      await run(s, 'CREATE TEMP TABLE t (id INTEGER PRIMARY KEY, v VARCHAR(10))')
      // Results read before the temp table existed are no longer editable
      expect(s.place).not.toBe(before)
      await run(s, "INSERT INTO temp.t VALUES (1, 'temp')")
      const r = await run(s, 'SELECT * FROM t')
      expect(r.rows).toEqual([[1, 'temp']])
      expect(r.place).toBe(s.place)
      const src = await resultSource(live, s, 'SELECT * FROM t', names(r))
      await save(live, s, src.ref, [edit(src, r, 0, { v: 'x' })])
      expect(await rows(s, 'SELECT v FROM temp.t')).toEqual([['x']])
      expect(await rows(other, 'SELECT v FROM t')).toEqual([['real']])
    })

    it(`${kind}: joins the user's transaction instead of committing it`, async () => {
      const { live, s, other } = await open(kind)
      await run(s, 'CREATE TABLE t (id INTEGER PRIMARY KEY, v VARCHAR(10) NOT NULL)')
      await run(s, "INSERT INTO t VALUES (1, 'a'), (2, 'b')")
      const go = async (v: Cell, i = 0) => {
        const r = await run(s, 'SELECT * FROM t ORDER BY id')
        const src = await resultSource(live, s, 'SELECT * FROM t ORDER BY id', names(r))
        return save(live, s, src.ref, [edit(src, r, i, { v })])
      }
      // Typed BEGIN on autocommit
      await run(s, 'BEGIN')
      expect((await go('tx')).committed).toBe(false)
      expect(await rows(other, 'SELECT v FROM t ORDER BY id')).toEqual([['a'], ['b']])
      await run(s, 'ROLLBACK')
      expect(await rows(s, 'SELECT v FROM t ORDER BY id')).toEqual([['a'], ['b']])
      expect((await go('auto')).committed).toBe(true)

      await s.setManualCommit(true)
      expect((await go('manual')).committed).toBe(false)
      if (kind === 'sqlite') {
        // A failed save leaves the earlier uncommitted work alone (DuckDB has no savepoints)
        await expect(go(null, 1)).rejects.toThrow()
        expect(await rows(s, 'SELECT v FROM t ORDER BY id')).toEqual([['manual'], ['b']])
      }
      expect(await rows(other, 'SELECT v FROM t ORDER BY id')).toEqual([['auto'], ['b']])
      await s.endTransaction(true)
      expect(await rows(other, 'SELECT v FROM t ORDER BY id')).toEqual([['manual'], ['b']])
    })
  }

  it('SQLite: manual commit after BEGIN was typed, and after a cancel reopened the connection', async () => {
    const code = await buildWorker()
    setSqliteWorkerCode(code)
    try {
      const { live, s, other } = await open('sqlite')
      await run(s, 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
      await run(s, 'BEGIN')
      await s.setManualCommit(true)
      await run(s, "INSERT INTO t VALUES (1, 'a')")
      expect(await rows(other, 'SELECT * FROM t')).toEqual([])
      await s.endTransaction(true)
      expect(await rows(other, 'SELECT * FROM t')).toEqual([[1, 'a']])

      await run(s, "INSERT INTO t VALUES (2, 'lost')")
      const old = await run(s, 'SELECT * FROM t')
      await s.cancel()
      expect(old.place).not.toBe(s.place)
      // Still manual: neither a statement nor a result edit may reach the DB by itself
      const r = await run(s, 'SELECT * FROM t')
      const src = await resultSource(live, s, 'SELECT * FROM t', names(r))
      expect((await save(live, s, src.ref, [edit(src, r, 0, { v: 'b' })])).committed).toBe(false)
      expect(await rows(other, 'SELECT * FROM t')).toEqual([[1, 'a']])
      await expect(s.endTransaction(true)).rejects.toThrow('되돌려졌어요')
      await s.endTransaction(true)
      expect(await rows(other, 'SELECT * FROM t')).toEqual([[1, 'b']])
    } finally {
      setSqliteWorkerCode(null)
    }
  })

  it('SQLite: columns named like built-in object members', async () => {
    const { live, s } = await open('sqlite')
    await run(s, 'CREATE TABLE f1 (constructor TEXT PRIMARY KEY, valueOf TEXT, points INTEGER)')
    await run(s, "INSERT INTO f1 VALUES ('red', 'x', 10)")
    const sql = 'SELECT * FROM f1'
    const r = await run(s, sql)
    const src = await resultSource(live, s, sql, names(r))
    const e = edit(src, r, 0, { points: 11 })
    expect(e).toEqual({ key: ['red'], values: { points: 11 }, before: { constructor: 'red', valueOf: 'x', points: 10 } })
    const done = await save(live, s, src.ref, [e])
    expect(patchRows(src, r.rows, [{ row: 0, values: done.rows[0] }])).toEqual([['red', 'x', 11]])
    expect(patchRows(src, r.rows, [{ row: 0, values: { points: 12 } }])).toEqual([['red', 'x', 12]])
  })

  it('SQLite: composite, renamed and generated columns', async () => {
    const { live, s } = await open('sqlite')
    await run(s, 'CREATE TABLE "Odd Name" (a INT, b TEXT, "my col" TEXT, g INT AS (a * 2), PRIMARY KEY (a, b))')
    await run(s, `INSERT INTO "Odd Name" (a, b, "my col") VALUES (1, 'x', 'p'), (1, 'y', 'q')`)
    const sql = 'SELECT b, a, "my col" mine, g FROM "Odd Name"'
    const r = await run(s, sql)
    const src = await resultSource(live, s, sql, names(r))
    expect(src.columns.map((c) => c?.writable)).toEqual([true, true, true, false])
    // Changing part of the key: the row is read back under its new key
    const done = await save(live, s, src.ref, [edit(src, r, 1, { 'my col': 'z', b: 'yy' })])
    expect(done.rows).toEqual([{ a: 1, b: 'yy', 'my col': 'z', g: 2 }])
    expect(await rows(s, 'SELECT b, "my col" FROM "Odd Name" ORDER BY b')).toEqual([['x', 'p'], ['yy', 'z']])
  })
})
