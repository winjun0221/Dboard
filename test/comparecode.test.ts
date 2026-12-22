import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { compareSchemas } from '../src/main/compare'
import { runStatements } from '../src/main/dump'
import { asScript, codeSql, moveCode, normCode, type CodeObject, type Home } from '../src/shared/comparecode'
import { diffLines } from '../src/shared/linediff'
import { splitSql } from '../src/shared/sql'
import type { CompareResult, Dialect } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const home = (db: string, schema: string, ...names: string[]): Home => ({ db, schema, names: new Set(names) })
const obj = (kind: CodeObject['kind'], name: string, sql: string, over: Partial<CodeObject['x']> = {}): CodeObject => ({ kind, sql, x: { kind: 'function', name, id: name, table: '', args: '', ...over, ...(kind === 'view' ? {} : { kind }) } })

describe('definitions as text', () => {
  it('sees through layout, case, comments, owner and place, but not through strings', () => {
    const h = home('shop', 'dbo', 'items', 'v')
    const base = normCode('mssql', "CREATE VIEW v AS SELECT id, 'A' AS x FROM items", h)
    expect(normCode('mssql', "-- made by\ncreate  or alter view [dbo].[V]\nas select ID, 'A' as x from shop.dbo.[items];", h)).toBe(base)
    expect(normCode('mssql', "CREATE VIEW v AS SELECT id, 'a' AS x FROM items", h)).not.toBe(base)
    expect(normCode('mssql', 'CREATE PROC p AS SELECT 1', h)).toBe(normCode('mssql', 'CREATE PROCEDURE p AS SELECT 1', h))
    const my = home('a', '', 't', 'v')
    expect(normCode('mysql', 'CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `a`.`v` AS select `a`.`t`.`id` AS `id` from `a`.`t`', my))
      .toBe(normCode('mysql', 'CREATE ALGORITHM=UNDEFINED DEFINER=`app`@`localhost` SQL SECURITY DEFINER VIEW `b`.`v` AS select `b`.`t`.`id` AS `id` from `b`.`t`', { ...my, db: 'b' }))
    const long = `CREATE PROCEDURE p AS BEGIN ${'SELECT 1; '.repeat(9000)} SELECT 'end'; END`
    expect(normCode('mssql', long, h)).not.toBe(normCode('mssql', long.replace("'end'", "'End'"), h))
  })

  it('moves names to the other schema, but not columns, strings or aliases', () => {
    const [a, b] = [home('d', 'sales', 'orders', 'f', 'sales'), home('d', 'My Shop', 'orders')]
    expect(moveCode('postgres', "SELECT sales.id, 'sales.orders' FROM sales.sales JOIN \"sales\".orders o ON x.sales.orders", a, b)).toBe("SELECT sales.id, 'sales.orders' FROM \"My Shop\".sales JOIN \"My Shop\".orders o ON x.sales.orders")
    expect(moveCode('postgres', 'CREATE FUNCTION sales.f() RETURNS int LANGUAGE plpgsql AS $x$BEGIN RETURN (SELECT count(*) FROM sales.orders); END$x$', a, b)).toBe('CREATE FUNCTION "My Shop".f() RETURNS int LANGUAGE plpgsql AS $x$BEGIN RETURN (SELECT count(*) FROM "My Shop".orders); END$x$')
    expect(moveCode('postgres', 'CREATE FUNCTION sales.f() RETURNS int LANGUAGE plpython3u AS $x$ sales.orders $x$', a, b)).toContain('$x$ sales.orders $x$')
    expect(moveCode('mssql', 'SELECT * FROM d1.dbo.orders, dbo.orders', home('d1', 'dbo', 'orders'), home('d2', 'app'))).toBe('SELECT * FROM [d2].[app].orders, [app].orders')
  })

  it('SQL Server: alters in place and writes the real name', () => {
    const [a, b] = [home('d', 'dbo', 'p2'), home('d', 'dbo', 'p2')]
    const src = obj('procedure', 'p2', '/* note */ CREATE   PROC [dbo].old_name @x int AS SELECT @x')
    expect(codeSql('mssql', src, a, b, null).statements).toEqual(['/* note */ CREATE PROC [dbo].[p2] @x int AS SELECT @x'])
    expect(codeSql('mssql', src, a, b, obj('procedure', 'P2', 'x')).statements).toEqual(['/* note */ ALTER PROC [dbo].[P2] @x int AS SELECT @x'])
    const tr = (table: string) => obj('trigger', 'tr', `CREATE TRIGGER tr ON ${table} AFTER INSERT AS SELECT 1`, { table })
    expect(codeSql('mssql', tr('t1'), a, b, tr('t2')).statements).toEqual(['BEGIN TRANSACTION', 'DROP TRIGGER [dbo].[tr]', 'CREATE TRIGGER [dbo].[tr] ON t1 AFTER INSERT AS SELECT 1', 'COMMIT'])
  })

  it('PostgreSQL: a function with another signature is created again', () => {
    const h = home('d', 'public', 'f')
    const f = (args: string, ret: string, body: string) => obj('function', 'f', `CREATE OR REPLACE FUNCTION public.f(${args})\n RETURNS ${ret}\n LANGUAGE sql\nAS $function$ ${body} $function$;`, { args: 'integer' })
    expect(codeSql('postgres', f('a integer', 'integer', 'SELECT 1'), h, h, f('a integer', 'integer', 'SELECT 2'))).toMatchObject({ warnings: [], statements: [expect.stringMatching(/^CREATE OR REPLACE/)] })
    const r = codeSql('postgres', f('a integer', 'bigint', 'SELECT 1'), h, h, f('a integer', 'integer', 'SELECT 1'))
    expect(r.statements.map((x) => x.split(' ')[0])).toEqual(['BEGIN', 'DROP', 'CREATE', 'COMMIT'])
    expect(r.warnings).toHaveLength(1)
  })

  it('writes scripts that split back into the same statements', () => {
    const cases: [Dialect, string[]][] = [
      ['mysql', ['DROP PROCEDURE `p`', 'CREATE PROCEDURE `p`()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND', 'SELECT 1']],
      ['oracle', ['CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;', 'CREATE VIEW v AS SELECT 1 AS a FROM dual']],
      ['firebird', ['SET TRANSACTION WAIT', 'CREATE OR ALTER PROCEDURE p AS BEGIN EXIT; END', 'COMMIT']],
      ['mssql', ['CREATE PROC p AS SELECT 1; SELECT 2', 'DROP VIEW v']],
      ['postgres', ['CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$', 'DROP VIEW v']],
    ]
    for (const [d, list] of cases) expect(splitSql(asScript(d, list), d).map((x) => x.text.replace(/;$/, '')), d).toEqual(list.map((x) => x.replace(/;$/, '')))
  })

  it('diffs lines', () => {
    const show = (a: string, b: string) => diffLines(a, b).map((x) => x.op + x.text)
    expect(show('a\nb\nc\nd', 'a\nx\nc\ne\nd')).toEqual([' a', '-b', '+x', ' c', '+e', ' d'])
    expect(show('same\r\ntext', 'same\ntext')).toEqual([' same', ' text'])
    expect(show('', 'x')).toEqual(['-', '+x'])
    const big = Array.from({ length: 3000 }, (_, i) => 'l' + i).join('\n')
    expect(diffLines(big, big.replaceAll('l', 'm'))).toHaveLength(6000)
  })
})

describe('compare and apply', () => {
  let clean: (() => Promise<void>) | null = null
  afterEach(async () => {
    await clean?.()
    clean = null
  })
  const status = (r: CompareResult) => Object.fromEntries(r.items.filter((x) => x.status !== 'same').map((x) => [`${x.kind} ${x.name}`, x.status]))

  for (const kind of ['sqlite', 'duckdb'] as const) {
    it(`${kind}: views, macros and triggers`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-cc-'))
      const m = new Manager(memoryKeys())
      clean = async () => {
        await m.disconnectAll()
        fs.rmSync(dir, { recursive: true, force: true })
      }
      const [adb, bdb, schema] = kind === 'sqlite' ? ['main', 'main', ''] : ['a', 'b', 'main']
      for (const id of ['a', 'b']) {
        const file = path.join(dir, id + (kind === 'sqlite' ? '.db' : '.duckdb'))
        if (kind === 'sqlite') fs.writeFileSync(file, '')
        await m.connect(id, resolved(config(kind, { id, file })))
      }
      const run = async (id: string, list: string[]) => {
        await runStatements(await m.editorSession(id, 'w-' + id, id === 'a' ? adb : bdb, schema), kind, list)
      }
      const compare = async () => {
        const side = async (id: string, db: string) => ({ mod: m.get(id).mod, s: await m.get(id).metaSession(db), db, schema, o: { showSystem: false } })
        return compareSchemas(await side('a', adb), await side('b', bdb))
      }
      const lite = kind === 'sqlite'
      await run('a', [
        'CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)', 'CREATE TABLE log (n INTEGER)',
        'CREATE VIEW a_top AS SELECT * FROM z_base WHERE n > 1', 'CREATE VIEW same AS SELECT id FROM t', "CREATE VIEW txt AS SELECT 'A' AS x",
        ...(lite ? ['CREATE TRIGGER t_ins AFTER INSERT ON t BEGIN INSERT INTO log VALUES (NEW.n); INSERT INTO log VALUES (0); END', 'CREATE TRIGGER moved AFTER DELETE ON t BEGIN SELECT 1; END'] : ['CREATE MACRO twice(x) AS x * 2', 'CREATE SEQUENCE sq']),
      ].flatMap((x) => (x.includes('a_top') ? ['CREATE VIEW z_base AS SELECT id, n FROM t', x] : [x])))
      await run('b', [
        'CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)', 'CREATE TABLE gone (n INTEGER)',
        'create view  SAME as select id from t', "CREATE VIEW txt AS SELECT 'a' AS x", 'CREATE VIEW old_view AS SELECT * FROM gone',
        ...(lite ? ['CREATE TRIGGER t_ins AFTER INSERT ON t BEGIN SELECT 1; END', 'CREATE TRIGGER moved AFTER DELETE ON gone BEGIN SELECT 1; END', 'CREATE TRIGGER old_tr AFTER INSERT ON gone BEGIN SELECT 1; END'] : ['CREATE MACRO twice(x) AS x * 3', 'CREATE MACRO old_fn(x) AS x']),
      ])
      const r = await compare()
      expect(r.items.filter((x) => x.error)).toEqual([])
      expect(status(r)).toEqual({
        'table log': 'source', 'table gone': 'target', 'view z_base': 'source', 'view a_top': 'source', 'view txt': 'changed', 'view old_view': 'target',
        ...(lite ? { 'trigger t_ins': 'changed', 'trigger moved': 'changed', 'trigger old_tr': 'target' } : { 'function twice': 'changed', 'function old_fn': 'target', 'sequence sq': 'source' }),
      })
      expect(r.items.find((x) => x.name === 'txt')?.code?.source).toContain("'A'")
      await run('b', r.items.flatMap((x) => x.statements))
      expect(status(await compare())).toEqual({})
      if (lite) {
        await run('b', ['INSERT INTO t VALUES (1, 5)'])
        expect((await (await m.editorSession('b', 'q', 'main', '')).query('SELECT n FROM log')).rows).toEqual([[5], [0]])
      }
    })
  }
})
