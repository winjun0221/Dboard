import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { runStatements } from '../src/main/dump'
import { designSql } from '../src/shared/alter'
import { checkUses, normCheck, renameInCheck } from '../src/shared/check'
import { quoteIdent } from '../src/shared/dialect'
import { dialectOf, type DesignColumn, type Dialect, type DriverKind, type TableDesign } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const KINDS: DriverKind[] = ['mysql', 'mariadb', 'postgres', 'mssql', 'oracle', 'clickhouse', 'firebird']
/** int, bigint, text */
const TYPES: Partial<Record<Dialect, [string, string, string]>> = {
  mysql: ['int', 'bigint', 'varchar(50)'], postgres: ['integer', 'bigint', 'text'], mssql: ['int', 'bigint', 'nvarchar(50)'],
  oracle: ['NUMBER(10)', 'NUMBER(19)', 'VARCHAR2(50 CHAR)'], clickhouse: ['Int32', 'Int64', 'String'], firebird: ['INTEGER', 'BIGINT', 'VARCHAR(50)'],
}
const clone = (x: TableDesign) => JSON.parse(JSON.stringify(x)) as TableDesign
const col = (name: string, type: string, o: Partial<DesignColumn> = {}): DesignColumn => ({ name, type, nullable: true, default: '', autoIncrement: false, comment: '', generated: false, orig: null, ...o })

describe.skipIf(!ON)('CHECK constraints on real servers', () => {
  it.each(KINDS)('%s', { timeout: 60_000 }, async (kind) => {
    const m = new Manager(memoryKeys())
    const d = dialectOf(kind)
    const q = (n: string) => quoteIdent(d, n)
    const tag = 'ck' + Math.random().toString(36).slice(2, 7)
    const base = kind === 'postgres' ? config(kind, { database: 'dboard_test' }) : config(kind)
    const live = await m.connect('x', resolved(base))
    const own = d === 'mysql' || d === 'mssql' || d === 'clickhouse'
    const db = own ? tag : base.database
    const schema = d === 'postgres' ? tag : d === 'oracle' ? tag.toUpperCase() : d === 'mssql' ? 'dbo' : ''
    const admin = async (sql: string) => (await live.metaSession(own ? undefined : db)).exec(sql)
    const T = `${tag} items`
    const [INT, BIG, TEXT] = TYPES[d]!
    if (own) await admin(`CREATE DATABASE ${q(db)}`)
    if (d === 'postgres') await admin(`CREATE SCHEMA ${q(schema)}`)
    if (d === 'oracle') await admin(`CREATE USER ${q(schema)} IDENTIFIED BY dboard_test QUOTA UNLIMITED ON USERS`)
    const s = await m.editorSession('x', 'work', db, schema)
    const tables = [T]
    const design = async (table = T) => live.mod.design(await live.metaSession(db), { db, schema, table })
    const apply = async (b: TableDesign | null, a: TableDesign) => {
      const list = designSql(d, { db, schema }, b, a).statements
      await runStatements(s, d, list).catch((e: Error) => { throw new Error(`${e.message}\n${list.join('\n')}`) })
      return list
    }
    const home = schema && d !== 'mssql' ? q(schema) + '.' : ''
    const put = (...v: (number | string | null)[]) => s.runManaged(`INSERT INTO ${home}${q(T)} VALUES (${v.map((x) => (x === null ? 'NULL' : typeof x === 'number' ? x : `'${x.replace(/'/g, "''")}'`)).join(', ')})`, 1)
    try {
      await apply(null, {
        name: T, comment: '', primaryKey: ['id'], pkName: '', indexes: [], foreignKeys: [], unsupported: [],
        columns: [col('id', INT, { nullable: false }), col('price', INT, { nullable: false }), col('user name', TEXT, { nullable: false })],
        checks: [{ name: 'ck_price', expr: `${q('price')} > 0 AND ${q('price')} < 1000`, orig: null }, { name: 'ck_name', expr: `${q('user name')} <> 'it''s) x'`, orig: null }],
      })
      await put(1, 10, 'a')
      await expect(put(2, 0, 'a')).rejects.toThrow()
      await expect(put(2, 10, "it's) x")).rejects.toThrow()

      const before = await design()
      expect(before.checks.map((c) => c.name).sort()).toEqual(['ck_name', 'ck_price'])
      expect(before.checks.map((c) => c.orig).sort()).toEqual(['ck_name', 'ck_price'])
      expect(designSql(d, { db, schema }, before, clone(before)).statements).toEqual([])
      const ck = (x: TableDesign, n: string) => x.checks.find((c) => c.name === n)!

      // Rename a checked column, widen it, change one condition, drop one and add one on a new column
      const after = clone(before)
      Object.assign(after.columns[1], { name: 'unit price', type: BIG })
      after.columns.push(col('note', TEXT))
      ck(after, 'ck_price').expr = renameInCheck(d, ck(after, 'ck_price').expr, new Map([['price', 'unit price']]))
      after.checks = after.checks.filter((c) => c.name !== 'ck_name')
      after.checks.push({ name: 'ck_note', expr: `${q('note')} <> 'no'`, orig: null })
      await apply(before, after)
      await put(3, 999, "it's) x", 'yes')
      await expect(put(4, 1000, 'a', 'yes')).rejects.toThrow()
      await expect(put(4, 10, 'a', 'no')).rejects.toThrow()
      const now = await design()
      expect(now.checks.map((c) => c.name).sort()).toEqual(['ck_note', 'ck_price'])
      expect(checkUses(d, ck(now, 'ck_price').expr, 'unit price')).toBe(true)

      const tighter = clone(now)
      ck(tighter, 'ck_price').expr = `${q('unit price')} BETWEEN 1 AND 5000`
      await apply(now, tighter)
      await put(5, 5000, 'a', 'yes')
      await expect(put(6, 5001, 'a', 'yes')).rejects.toThrow()

      // The design as read makes the same table again
      const read = await design()
      tables.push(`${tag} copy`)
      await apply(null, { ...clone(read), name: `${tag} copy`, pkName: '', columns: read.columns.map((c) => ({ ...c, orig: null })), checks: read.checks.map((c) => ({ ...c, name: c.name + '2', orig: null })) })
      const copy = await design(`${tag} copy`)
      expect(copy.checks.map((c) => normCheck(d, c.expr)).sort()).toEqual(read.checks.map((c) => normCheck(d, c.expr)).sort())

      if (d !== 'clickhouse') {
        // A name made by the server
        await s.runManaged(`ALTER TABLE ${home}${q(T)} ADD CHECK (${q('id')} < 100)`, 1)
        const auto = (await design()).checks.find((c) => checkUses(d, c.expr, 'id'))!
        expect(auto.name).not.toBe('')
        expect(auto.auto === true).toBe(d === 'mssql' || d === 'oracle' || d === 'firebird')
        const b = await design()
        const a = clone(b)
        a.checks.find((c) => checkUses(d, c.expr, 'id'))!.expr = `${q('id')} < 200`
        await apply(b, a)
        await put(150, 10, 'a', 'yes')
        await expect(put(200, 10, 'a', 'yes')).rejects.toThrow()
      }

      // Turned-off constraints stay off
      const OFF: Partial<Record<Dialect, string>> = { mysql: kind === 'mysql' ? 'ALTER CHECK `ck_price` NOT ENFORCED' : '', mssql: 'NOCHECK CONSTRAINT [ck_price]', oracle: 'DISABLE CONSTRAINT "ck_price"' }
      if (OFF[d]) {
        await s.runManaged(`ALTER TABLE ${home}${q(T)} ${OFF[d]}`, 1)
        const b = await design()
        expect(ck(b, 'ck_price').extra).toBeTruthy()
        const a = clone(b)
        ck(a, 'ck_price').expr = `${q('unit price')} < 3`
        await apply(b, a)
        await put(50, 9999, 'a', 'yes')
        expect(ck(await design(), 'ck_price')).toMatchObject({ extra: ck(b, 'ck_price').extra })
      }
      if (d === 'postgres') {
        await s.runManaged(`ALTER TABLE ${home}${q(T)} ADD CONSTRAINT ck_old CHECK (id > 1) NOT VALID`, 1)
        expect(ck(await design(), 'ck_old')).toEqual({ name: 'ck_old', orig: 'ck_old', expr: 'id > 1', extra: 'NOT VALID' })
      }

      if (kind === 'mariadb') {
        // Written with the column: part of its definition, so changing the column must not lose it
        const C = `${tag} col`
        tables.push(C)
        await s.runManaged(`CREATE TABLE ${q(C)} (qty INT CHECK (qty > 0), j JSON, CHECK (qty < 100))`, 1)
        const b = await design(C)
        expect(b.columns.map((c) => c.check)).toEqual(['`qty` > 0', 'json_valid(`j`)'])
        expect(b.checks.map((c) => c.expr)).toEqual(['`qty` < 100'])
        const a = clone(b)
        Object.assign(a.columns[0], { name: 'n', type: 'bigint(20)', check: '`n` > 0' })
        a.columns[1].comment = 'data'
        a.checks[0].expr = '`n` < 100'
        await apply(b, a)
        const x = (await design(C))
        expect(x.columns.map((c) => c.check)).toEqual(['`n` > 0', 'json_valid(`j`)'])
        for (const v of ["0, '{}'", "100, '{}'", "5, '{'"]) await expect(s.runManaged(`INSERT INTO ${q(C)} VALUES (${v})`, 1)).rejects.toThrow()
        const off = clone(x)
        delete off.columns[0].check
        await apply(x, off)
        await s.runManaged(`INSERT INTO ${q(C)} VALUES (0, '{}')`, 1)
      }
      if (d === 'mssql') {
        const text = await live.mod.ddl(await live.metaSession(db), { db, schema, table: T }, 'table')
        expect(text).toMatch(/CONSTRAINT \[ck_note\] CHECK \(\[note\]<>N?'no'\)/)
        expect(text).toContain('NOCHECK CONSTRAINT [ck_price]')
      }
    } finally {
      if (d === 'firebird') for (const t of tables.reverse()) await s.exec(`DROP TABLE ${q(t)}`).catch(() => undefined)
      await m.closeEditor('work')
      if (d === 'postgres') await admin(`DROP SCHEMA ${q(schema)} CASCADE`)
      if (d === 'oracle') await admin(`DROP USER ${q(schema)} CASCADE`).catch(() => undefined)
      if (own) await admin(d === 'mssql' ? `ALTER DATABASE ${q(db)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${q(db)}` : `DROP DATABASE ${q(db)}`).catch(() => undefined)
      await m.disconnectAll()
    }
  })
})
