import { describe, expect, it } from 'vitest'
import { createAsync, dropAsync } from 'node-firebird'
import { Manager, type Live } from '../src/main/conn'
import type { Session } from '../src/main/drivers/base'
import { buildResultChanges } from '../src/shared/edit'
import { applyResultEdits, rerunResult, resultSource } from '../src/main/resultedit'
import type { Cell, DriverKind, ResultEdit, ResultSource, StatementResult, TableRef } from '../src/shared/types'
import { config, memoryKeys, PASSWORDS, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const rand = () => Math.random().toString(36).slice(2, 8)

interface Case {
  kind: DriverKind
  db: string
  schema: string
  upper?: boolean
  types: string
  values: string
  begin?: string
}

const CASES: Case[] = [
  { kind: 'postgres', db: 'dboard_test', schema: 'public', types: 'n NUMERIC(10,2), f REAL, ts TIMESTAMP, b BOOLEAN, j JSONB', values: "12.50, 0.1, '2026-01-02 03:04:05', true, '{\"a\": 1}'", begin: 'BEGIN' },
  { kind: 'mysql', db: 'dboard_test', schema: '', types: 'n DECIMAL(10,2), f FLOAT, ts DATETIME(3), b TINYINT(1), j JSON', values: "12.50, 0.1, '2026-01-02 03:04:05.120', 1, '{\"a\": 1}'", begin: 'START TRANSACTION' },
  { kind: 'mariadb', db: 'dboard_test', schema: '', types: 'n DECIMAL(10,2), f FLOAT, ts DATETIME(3), b TINYINT(1), j BIGINT', values: "12.50, 0.1, '2026-01-02 03:04:05.120', 1, 9007199254740993", begin: 'START TRANSACTION' },
  { kind: 'mssql', db: 'master', schema: 'dbo', types: 'n DECIMAL(10,2), f REAL, ts DATETIME2(3), b BIT, j BIGINT', values: "12.50, 0.1, '2026-01-02T03:04:05.120', 1, 9007199254740993", begin: 'BEGIN TRANSACTION' },
  { kind: 'oracle', db: 'FREEPDB1', schema: 'SYSTEM', upper: true, types: 'n NUMBER(10,2), f BINARY_FLOAT, ts TIMESTAMP(3), b NUMBER(1), j CLOB', values: "12.50, 0.1, TIMESTAMP '2026-01-02 03:04:05.120', 1, 'long'" },
  { kind: 'firebird', db: '', schema: '', upper: true, types: 'n DECIMAL(10,2), f FLOAT, ts TIMESTAMP, b BOOLEAN, j BLOB SUB_TYPE TEXT', values: "12.50, 0.1, '2026-01-02 03:04:05.12', true, 'long'", begin: 'SET TRANSACTION' },
]

const fbServer = (database: string) => ({ host: '127.0.0.1', port: 30501, database, user: 'SYSDBA', password: PASSWORDS.firebird, encoding: 'UTF8' as const })
const run = async (s: Session, sql: string): Promise<StatementResult> => (await s.runManaged(sql, 500)).at(-1)!
const save = (live: Live, s: Session, ref: TableRef, edits: ResultEdit[]) => applyResultEdits(live, s, ref, { edits, deletes: [], inserts: [] })
const names = (r: StatementResult) => (r.columns ?? []).map((c) => c.name)

function edit(src: ResultSource, r: StatementResult, i: number, values: Record<string, Cell>) {
  const cells = Object.fromEntries(Object.entries(values).map(([k, v]) => [src.columns.findIndex((c) => c?.name === k), v]))
  return buildResultChanges(src, r.rows, { cells: { [i]: cells }, deleted: [], added: [] }).changes.edits[0]
}

describe.skipIf(!ON)('editing query results (server)', () => {
  for (const c of CASES) {
    it(c.kind, async () => {
      const m = new Manager(memoryKeys())
      const T = `re${rand()}`
      const N = (x: string) => (c.upper ? x.toUpperCase() : x)
      let db = c.db
      if (c.kind === 'firebird') {
        db = `/var/lib/firebird/data/t_${rand()}.fdb`
        await (await createAsync(fbServer(db))).detachAsync()
      }
      const live = await m.connect(c.kind, resolved(config(c.kind, c.kind === 'firebird' ? { database: db } : {})))
      const s = await m.editorSession(c.kind, 'a', db, c.schema)
      const other = await m.editorSession(c.kind, 'b', db, c.schema)
      const seen = async (x: Session) => (await x.query(`SELECT v FROM ${T} ORDER BY id`)).rows.map((r) => r[0])
      const sql = `SELECT t.*, id + 1 AS nxt FROM ${T} t ORDER BY id`
      const go = async (values: Record<string, Cell>, i = 0) => {
        const r = await run(s, sql)
        expect(r.place).toBe(s.place)
        const src = await resultSource(live, s, sql, names(r))
        return save(live, s, src.ref, [edit(src, r, i, values)])
      }
      try {
        await run(s, `CREATE TABLE ${T} (id INT NOT NULL PRIMARY KEY, v VARCHAR(20) NOT NULL, ${c.types})`)
        for (const [id, v] of [[1, 'a'], [2, 'b']]) await run(s, `INSERT INTO ${T} VALUES (${id}, '${v}', ${c.values})`)

        // Every type survives the "unchanged since shown" check
        const r = await run(s, sql)
        const src = await resultSource(live, s, sql, names(r))
        expect(src.ref.table).toBe(N(T))
        expect(src.columns.map((x) => x?.name ?? null)).toEqual([...['id', 'v', 'n', 'f', 'ts', 'b', 'j'].map(N), null])
        const done = await go({ [N('v')]: 'one', [N('n')]: '99.25' })
        expect(done.committed).toBe(true)
        expect(done.rows[0][N('v')]).toBe('one')
        expect(Number(done.rows[0][N('n')])).toBe(99.25)
        expect(await seen(other)).toEqual(['one', 'b'])

        // Changed elsewhere
        const old = await run(s, sql)
        await run(other, `UPDATE ${T} SET v = 'else' WHERE id = 2`)
        await expect(save(live, s, src.ref, [edit(src, old, 0, { [N('v')]: 'no' }), edit(src, old, 1, { [N('v')]: 'no' })])).rejects.toThrow('다른 곳에서')
        expect(await seen(other)).toEqual(['one', 'else'])

        // Typed BEGIN on autocommit: stays in that transaction
        if (c.begin) {
          await run(s, c.begin)
          expect((await go({ [N('v')]: 'tx' })).committed).toBe(false)
          expect(await seen(s)).toEqual(['tx', 'else'])
          await run(s, 'ROLLBACK')
          expect(await seen(s)).toEqual(['one', 'else'])
          expect((await go({ [N('v')]: 'two' })).committed).toBe(true)
          expect(await seen(other)).toEqual(['two', 'else'])
        }

        // Add, edit and delete in one save
        const mixed = await run(s, sql)
        const v = src.columns.findIndex((x) => x?.name === N('v'))
        const p = buildResultChanges(src, mixed.rows, { cells: { 0: { [v]: 'kept' } }, deleted: [1], added: [{ 0: 7, [v]: 'seven' }, { 0: 8, [v]: 'eight' }] })
        await expect(applyResultEdits(live, s, src.ref, { ...p.changes, inserts: [...p.changes.inserts, { [N('id')]: 7, [N('v')]: 'again' }] })).rejects.toThrow()
        const before = await seen(other)
        expect(before).toHaveLength(2)
        await applyResultEdits(live, s, src.ref, p.changes)
        expect(await seen(other)).toEqual(['kept', 'seven', 'eight'])
        const again = await rerunResult(live, s, sql, 500)
        expect(again?.rows.map((x) => x[v])).toEqual(['kept', 'seven', 'eight'])
        expect(again?.place).toBe(s.place)
        await run(other, `DELETE FROM ${T} WHERE id = 8`)
        await run(other, `UPDATE ${T} SET v = 'else' WHERE id = 7`)

        // Manual commit: a failed save keeps the earlier uncommitted edit
        await s.setManualCommit(true)
        expect((await go({ [N('v')]: 'manual' })).committed).toBe(false)
        await expect(go({ [N('v')]: null }, 1)).rejects.toThrow()
        expect(await seen(s)).toEqual(['manual', 'else'])
        await s.endTransaction(true)
        expect(await seen(other)).toEqual(['manual', 'else'])
        await s.setManualCommit(false)
      } finally {
        if (c.kind === 'firebird') {
          await m.disconnectAll()
          await dropAsync(fbServer(db)).catch((e) => console.warn(String(e)))
        } else {
          await s.run(`DROP TABLE ${T}${c.kind === 'oracle' ? ' PURGE' : ''}`, 1).catch(() => undefined)
          await m.disconnectAll()
        }
      }
    })
  }

  it('PostgreSQL: search_path decides which table changes', async () => {
    const m = new Manager(memoryKeys())
    const [T, S] = [`re${rand()}`, `sc${rand()}`]
    const live = await m.connect('postgres', resolved(config('postgres')))
    const s = await m.editorSession('postgres', 'a', 'dboard_test', 'public')
    try {
      await run(s, `CREATE SCHEMA ${S}`)
      for (const x of ['public', S]) {
        await run(s, `CREATE TABLE ${x}.${T} (id INT PRIMARY KEY, v TEXT)`)
        await run(s, `INSERT INTO ${x}.${T} VALUES (1, 'same')`)
      }
      const sql = `SELECT * FROM ${T}`
      const first = await run(s, sql)
      await run(s, `SET search_path = ${S}`)
      expect(first.place).not.toBe(s.place)
      const r = await run(s, sql)
      const src = await resultSource(live, s, sql, names(r))
      expect(src.ref.schema).toBe(S)
      await save(live, s, src.ref, [edit(src, r, 0, { v: 'mine' })])
      expect((await s.query(`SELECT a.v, b.v FROM ${S}.${T} a, public.${T} b`)).rows).toEqual([['mine', 'same']])
    } finally {
      await s.run(`DROP SCHEMA ${S} CASCADE`, 1).catch(() => undefined)
      await s.run(`DROP TABLE public.${T}`, 1).catch(() => undefined)
      await m.disconnectAll()
    }
  })

  it('SQL Server: USE inside a batch makes its result read-only', async () => {
    const m = new Manager(memoryKeys())
    const T = `re${rand()}`
    const live = await m.connect('mssql', resolved(config('mssql')))
    const s = await m.editorSession('mssql', 'a', 'master', 'dbo')
    try {
      for (const x of ['master', 'tempdb']) {
        await run(s, `CREATE TABLE ${x}.dbo.${T} (id INT PRIMARY KEY, v NVARCHAR(10))`)
        await run(s, `INSERT INTO ${x}.dbo.${T} VALUES (1, '${x}')`)
      }
      expect((await run(s, `USE tempdb; SELECT * FROM ${T}`)).place).not.toBe(s.place)
      const r = await run(s, `SELECT * FROM ${T}`)
      const src = await resultSource(live, s, `SELECT * FROM ${T}`, names(r))
      expect(src.ref).toEqual({ db: 'tempdb', schema: 'dbo', table: T })
      await save(live, s, src.ref, [edit(src, r, 0, { v: 'x' })])
      expect((await s.query(`SELECT a.v, b.v FROM master.dbo.${T} a, tempdb.dbo.${T} b`)).rows).toEqual([['master', 'x']])
      await run(s, `SELECT 1 AS id INTO #t`)
      await expect(resultSource(live, s, 'SELECT * FROM #t', ['id'])).rejects.toThrow('임시 표')
      await expect(resultSource(live, s, `SELECT 1 AS id; SELECT * FROM ${T};`, ['id', 'v'])).rejects.toThrow('한 배치')
      expect((await resultSource(live, s, `SELECT * FROM ${T}; -- a; b\n`, ['id', 'v'])).ref.table).toBe(T)
    } finally {
      for (const x of ['master', 'tempdb']) await s.run(`DROP TABLE ${x}.dbo.${T}`, 1).catch(() => undefined)
      await m.disconnectAll()
    }
  })
})
