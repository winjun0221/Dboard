import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { runStatements } from '../src/main/dump'
import { designSql } from '../src/shared/alter'
import { checkUses, closedExpr, normCheck, parseChecks, renameInCheck, unwrapCheck } from '../src/shared/check'
import { alignDesign, convertDesign, describeDiff } from '../src/shared/compare'
import type { DesignColumn, Dialect, TableDesign } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const col = (name: string, type: string, o: Partial<DesignColumn> = {}): DesignColumn => ({ name, type, nullable: true, default: '', autoIncrement: false, comment: '', generated: false, orig: null, ...o })
const table = (o: Partial<TableDesign> = {}): TableDesign => ({ name: 't', comment: '', primaryKey: [], pkName: '', indexes: [], foreignKeys: [], checks: [], unsupported: [], columns: [col('a', 'int'), col('b', 'int')], ...o })
const loaded = (x: TableDesign): TableDesign => ({ ...x, columns: x.columns.map((c) => ({ ...c, orig: c.name })), checks: x.checks.map((c) => ({ ...c, orig: c.orig ?? c.name })) })
const clone = (x: TableDesign) => JSON.parse(JSON.stringify(x)) as TableDesign

describe('conditions', () => {
  it('unwraps, compares and checks parentheses', () => {
    expect(unwrapCheck('postgres', ' ((a > 0) AND (b > 0)) ')).toBe('(a > 0) AND (b > 0)')
    expect(unwrapCheck('postgres', "(((a <> ')')))")).toBe("a <> ')'")
    expect(normCheck('mssql', '([price]>(0))')).toBe(normCheck('mssql', 'Price > (0)'))
    expect(normCheck('postgres', '"a" > 0')).toBe(normCheck('postgres', 'A>0'))
    expect(normCheck('postgres', '"A" > 0')).not.toBe(normCheck('postgres', 'A > 0'))
    expect(normCheck('oracle', '"A" > 0')).toBe(normCheck('oracle', 'a > 0'))
    expect(normCheck('mysql', "a = 'x'")).not.toBe(normCheck('mysql', "a = 'X'"))
    expect(closedExpr('postgres', "a > 0 AND b <> ')'")).toBe(true)
    for (const bad of ['a > 0) , c int', '(a > 0', "a = 'x", ') (']) expect(closedExpr('postgres', bad)).toBe(false)
    expect(closedExpr('postgres', 'a > 0 -- why')).toBe(true)
  })

  it('follows renamed columns and leaves functions, strings, casts and other names alone', () => {
    const one = (d: Dialect, expr: string, a: string, b: string) => renameInCheck(d, expr, new Map([[a, b]]))
    expect(one('postgres', "text(x) <> 'text' AND text > '1'::text AND t.text IS NOT NULL", 'text', 'body')).toBe(`text(x) <> 'text' AND "body" > '1'::text AND t."body" IS NOT NULL`)
    expect(one('postgres', 'A > 0 AND "A" > 1', 'a', 'z')).toBe('"z" > 0 AND "A" > 1')
    expect(one('oracle', 'a > 0 AND "a" > 1', 'A', 'Z')).toBe('"Z" > 0 AND "a" > 1')
    expect(one('mssql', '([Price]>(0))', 'price', 'unit price')).toBe('([unit price]>(0))')
    expect(one('mysql', '`and` > 0 AND x', 'and', 'or')).toBe('`or` > 0 AND x')
    // Swapping two names in one go
    expect(renameInCheck('sqlite', 'a > b', new Map([['a', 'b'], ['b', 'a']]))).toBe('"b" > "a"')
    expect(checkUses('sqlite', "len(b) > 0 OR 'a' = 'a'", 'a')).toBe(false)
    expect(checkUses('sqlite', '"A" > 0', 'a')).toBe(true)
  })

  it('reads CREATE TABLE of SQLite, MySQL, MariaDB and ClickHouse', () => {
    expect(parseChecks('sqlite', `CREATE TABLE "a(b" (x INT CHECK (x > 0) CONSTRAINT nn NOT NULL, "check" TEXT DEFAULT ('CHECK (1)'), y AS (x + 1) CONSTRAINT up CHECK (y < 10), -- CHECK (no)
      CONSTRAINT "two words" CHECK ((x > 1) AND (x < 5)), CHECK (lower("check") <> ')'))`)).toEqual([
      { name: '', expr: 'x > 0', column: null, extra: '' }, { name: 'up', expr: 'y < 10', column: null, extra: '' },
      { name: 'two words', expr: '(x > 1) AND (x < 5)', column: null, extra: '' }, { name: '', expr: `lower("check") <> ')'`, column: null, extra: '' },
    ])
    expect(parseChecks('mysql', "CREATE TABLE `t` (\n  `a` int DEFAULT NULL COMMENT 'x CHECK (y)',\n  CONSTRAINT `c1` CHECK ((`a` > 0)),\n  CONSTRAINT `c2` CHECK ((`a` <> 5)) /*!80016 NOT ENFORCED */\n) ENGINE=InnoDB")).toEqual([
      { name: 'c1', expr: '`a` > 0', column: null, extra: '' }, { name: 'c2', expr: '`a` <> 5', column: null, extra: 'NOT ENFORCED' },
    ])
    expect(parseChecks('mysql', 'CREATE TABLE `t` (\n  `j` longtext DEFAULT NULL CHECK (json_valid(`j`)),\n  CONSTRAINT `CONSTRAINT_1` CHECK (`j` <> \'\')\n)')).toEqual([
      { name: '', expr: 'json_valid(`j`)', column: 'j', extra: '' }, { name: 'CONSTRAINT_1', expr: "`j` <> ''", column: null, extra: '' },
    ])
    expect(parseChecks('clickhouse', 'CREATE TABLE d.t\n(\n    `a` Int32,\n    CONSTRAINT c1 CHECK a > 0,\n    CONSTRAINT c2 CHECK in(a, (1, 2)) AND (a < 9),\n    CONSTRAINT c3 ASSUME a > 0\n)\nENGINE = MergeTree\nORDER BY a')).toEqual([
      { name: 'c1', expr: 'a > 0', column: null, extra: '' }, { name: 'c2', expr: 'in(a, (1, 2)) AND (a < 9)', column: null, extra: '' },
    ])
  })
})

describe('SQL', () => {
  const W = { db: 'd', schema: 's' }
  const ddl = (d: Dialect, b: TableDesign | null, a: TableDesign) => designSql(d, W, b, a).statements.filter((x) => !/^(BEGIN|COMMIT|SET TRANSACTION)/.test(x))

  it('changes, renames and drops', () => {
    const before = loaded(table({ checks: [{ name: 'c1', expr: 'a > 0', orig: null }, { name: 'c2', expr: 'b > 0', orig: null }] }))
    const after = clone(before)
    after.checks = [{ ...after.checks[0], expr: 'a > 5' }, { name: 'c3', expr: 'a < b -- both', orig: null }]
    expect(ddl('postgres', before, after)).toEqual([
      'ALTER TABLE "s"."t" DROP CONSTRAINT "c1"', 'ALTER TABLE "s"."t" DROP CONSTRAINT "c2"',
      'ALTER TABLE "s"."t" ADD CONSTRAINT "c1" CHECK (a > 5)', 'ALTER TABLE "s"."t" ADD CONSTRAINT "c3" CHECK (a < b -- both\n)',
    ])
    expect(ddl('mysql', before, after)).toEqual([
      'ALTER TABLE `d`.`t` DROP CONSTRAINT `c1`, DROP CONSTRAINT `c2`', 'ALTER TABLE `d`.`t`\n  ADD CONSTRAINT `c1` CHECK (a > 5),\n  ADD CONSTRAINT `c3` CHECK (a < b -- both\n)',
    ])
    expect(() => ddl('duckdb', before, after)).toThrow(/CHECK/)
    // Only the spelling changed
    const spelled = clone(before)
    spelled.checks[0].expr = '( A>0 )'
    expect(ddl('postgres', before, spelled)).toEqual([])
  })

  it('renaming a column recreates the constraint only where the server cannot follow', () => {
    const before = loaded(table({ checks: [{ name: 'c1', expr: 'a > 0', orig: null }] }))
    const after = clone(before)
    after.columns[0].name = 'z'
    after.checks[0].expr = renameInCheck('postgres', after.checks[0].expr, new Map([['a', 'z']]))
    expect(ddl('postgres', before, after)).toEqual(['ALTER TABLE "s"."t" RENAME COLUMN "a" TO "z"'])
    expect(ddl('duckdb', before, after)).toEqual(['ALTER TABLE "d"."s"."t" RENAME COLUMN "a" TO "z"'])
    after.checks[0].expr = '[z] > 0'
    expect(ddl('mssql', before, after)).toEqual(['ALTER TABLE [s].[t] DROP CONSTRAINT [c1]', "EXEC sp_rename N'[s].[t].[a]', N'z', N'COLUMN'", 'ALTER TABLE [s].[t] ADD CONSTRAINT [c1] CHECK ([z] > 0)'])
  })

  it('Firebird: commits the drop first when a checked column is renamed', () => {
    const before = loaded(table({ checks: [{ name: 'c1', expr: '"a" > 0', orig: null }, { name: 'c2', expr: '"b" > 0', orig: null }] }))
    const after = clone(before)
    after.columns[0].name = 'z'
    after.checks = [{ ...after.checks[0], expr: '"z" > 0' }]
    const r = designSql('firebird', W, before, after)
    expect(r.statements.map((x) => x.replace('ALTER TABLE "t" ', ''))).toEqual([
      expect.stringMatching(/^SET TRANSACTION/), 'DROP CONSTRAINT "c1"', 'COMMIT', expect.stringMatching(/^SET TRANSACTION/),
      'DROP CONSTRAINT "c2"', 'ALTER COLUMN "a" TO "z"', 'ADD CONSTRAINT "c1" CHECK ("z" > 0)', 'COMMIT',
    ])
    expect(r.warnings).toHaveLength(1)
    after.columns[0].name = 'a'
    expect(designSql('firebird', W, before, after).warnings).toEqual([])
  })

  it('SQL Server: altering a column takes its constraints off first and keeps a disabled one disabled', () => {
    const before = loaded(table({ checks: [{ name: 'c1', expr: '[a]>(0)', orig: null, extra: 'NOCHECK', auto: true }, { name: 'c2', expr: '[b]>(0)', orig: null }] }))
    const after = clone(before)
    after.columns[0].type = 'bigint'
    expect(ddl('mssql', before, after)).toEqual([
      'ALTER TABLE [s].[t] DROP CONSTRAINT [c1]', 'ALTER TABLE [s].[t] ALTER COLUMN [a] bigint NULL',
      'ALTER TABLE [s].[t] WITH NOCHECK ADD CONSTRAINT [c1] CHECK ([a]>(0))', 'ALTER TABLE [s].[t] NOCHECK CONSTRAINT [c1]',
    ])
  })

  it('leaves server-made names out, and refuses broken designs', () => {
    const x = table({ checks: [{ name: 'SYS_C1', expr: 'a > 0', orig: null, auto: true }, { name: '', expr: 'b > 0', orig: null }] })
    expect(ddl('oracle', null, x)[0]).toContain('  CHECK (a > 0),\n  CHECK (b > 0)')
    expect(() => ddl('clickhouse', null, x)).toThrow()
    for (const checks of [[{ name: 'c', expr: ' ', orig: null }], [{ name: 'c', expr: 'a > 0) CHECK (b > 0', orig: null }], [{ name: 'c', expr: 'a > 0', orig: null }, { name: 'C', expr: 'b > 0', orig: null }]]) expect(() => ddl('postgres', null, table({ checks }))).toThrow(/CHECK/)
  })

  it('compares by condition first, then by name', () => {
    const dst = loaded(table({ checks: [{ name: 'CK__t__1', expr: '([a]>(0))', orig: null, auto: true }, { name: 'keep', expr: '[b]>(0)', orig: null }, { name: 'gone', expr: '[b]<(9)', orig: null }] }))
    const src = loaded(table({ checks: [{ name: 'CK__t__2', expr: '[a]>(0)', orig: null, auto: true }, { name: 'keep', expr: '[b]>(1)', orig: null }, { name: 'fresh', expr: '[a]<[b]', orig: null }] }))
    const after = alignDesign(src, dst, (s) => s, 'mssql')
    expect(describeDiff(dst, after, 'mssql')).toEqual(['CHECK 바뀜: keep', 'CHECK 추가: fresh', 'CHECK 지우기: gone'])
    expect(ddl('mssql', dst, after).map((x) => x.replace('ALTER TABLE [s].[t] ', ''))).toEqual(['DROP CONSTRAINT [keep]', 'DROP CONSTRAINT [gone]', 'ADD CONSTRAINT [keep] CHECK ([b]>(1))', 'ADD CONSTRAINT [fresh] CHECK ([a]<[b])'])
    expect(convertDesign(src, 'mssql', 'postgres').checks).toEqual([])
  })
})

describe('on real files', () => {
  const open = async (kind: 'sqlite' | 'duckdb') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-ck-'))
    const file = path.join(dir, kind === 'sqlite' ? 'x.db' : 'x.duckdb')
    if (kind === 'sqlite') fs.writeFileSync(file, '')
    const m = new Manager(memoryKeys())
    const live = await m.connect('x', resolved(config(kind, { file })))
    const [db, schema] = kind === 'sqlite' ? ['main', ''] : ['x', 'main']
    const s = await m.editorSession('x', 'work', db, schema)
    return {
      s,
      design: async (t: string) => live.mod.design(await live.metaSession(db), { db, schema, table: t }),
      apply: async (b: TableDesign | null, a: TableDesign) => {
        const r = designSql(kind, { db, schema }, b, a)
        await runStatements(s, kind, r.statements)
        return r.statements.join('\n')
      },
      close: async () => {
        await m.disconnectAll()
        fs.rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  it('SQLite keeps every constraint through a rebuild', async () => {
    const x = await open('sqlite')
    try {
      await x.s.run("CREATE TABLE t (a INT CHECK (a > 0), b TEXT, CONSTRAINT \"b set\" CHECK (b <> 'it''s)' /* why */ -- end\n))", 1)
      await x.s.run("INSERT INTO t VALUES (1, 'x')", 1)
      const before = await x.design('t')
      expect(before.unsupported).toEqual([])
      expect(before.checks.map((c) => [c.name, c.orig])).toEqual([['', '#1'], ['b set', '#2']])
      const after = clone(before)
      after.columns[1].nullable = false
      after.columns[0].name = 'n'
      after.checks = after.checks.map((c) => ({ ...c, expr: renameInCheck('sqlite', c.expr, new Map([['a', 'n']])) }))
      after.checks.push({ name: 'ck_top', expr: 'n < 100', orig: null })
      expect(await x.apply(before, after)).toContain('_dboard_new_t')
      for (const v of ["0, 'x'", "100, 'x'", "5, 'it''s)'", '5, NULL']) await expect(x.s.run(`INSERT INTO t VALUES (${v})`, 1)).rejects.toThrow(/constraint/i)
      await x.s.run("INSERT INTO t VALUES (99, 'y')", 1)
      const now = await x.design('t')
      expect(now.checks.map((c) => c.name)).toEqual(['', 'b set', 'ck_top'])

      // Renaming alone needs no rebuild: SQLite follows the name itself
      const back = clone(now)
      back.columns[0].name = 'a'
      back.checks = back.checks.map((c) => ({ ...c, expr: renameInCheck('sqlite', c.expr, new Map([['n', 'a']])) }))
      expect(await x.apply(now, back)).not.toContain('_dboard_new_t')
      const last = await x.design('t')
      expect(last.checks.every((c, i) => normCheck('sqlite', c.expr) === normCheck('sqlite', back.checks[i].expr))).toBe(true)
      // Dropping a column goes with its constraints
      const fewer = clone(last)
      fewer.columns.shift()
      fewer.checks = fewer.checks.filter((c) => !checkUses('sqlite', c.expr, 'a'))
      await x.apply(last, fewer)
      expect((await x.design('t')).checks.map((c) => c.name)).toEqual(['b set'])
    } finally {
      await x.close()
    }
  })

  it('DuckDB makes them with a new table and follows a rename', async () => {
    const x = await open('duckdb')
    try {
      await x.apply(null, table({ checks: [{ name: 'c1', expr: 'a > 0', orig: null }, { name: 'c2', expr: "a <> 5 AND b < 10", orig: null }] }))
      await expect(x.s.run('INSERT INTO t VALUES (5, 1)', 1)).rejects.toThrow(/CHECK/)
      const before = await x.design('t')
      expect(before.checks.map((c) => normCheck('duckdb', c.expr).replace(/[() ]/g, ''))).toEqual(['a>0', 'a!=5andb<10'])
      const after = clone(before)
      after.columns[0].name = 'z z'
      after.checks = after.checks.map((c) => ({ ...c, expr: renameInCheck('duckdb', c.expr, new Map([['a', 'z z']])) }))
      await x.apply(before, after)
      expect((await x.design('t')).checks[0].expr).toContain('"z z"')
      await expect(x.s.run('INSERT INTO t VALUES (0, 1)', 1)).rejects.toThrow(/CHECK/)
    } finally {
      await x.close()
    }
  })
})
