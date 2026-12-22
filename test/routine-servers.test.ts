import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { runStatements } from '../src/main/dump'
import { quoteIdent } from '../src/shared/dialect'
import { callSql, type ArgValue, type RoutineInfo } from '../src/shared/routine'
import { splitSql } from '../src/shared/sql'
import { dialectOf, type DriverKind, type StatementResult } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const rand = () => Math.random().toString(36).slice(2, 8)
const val = (text: string): ArgValue => ({ as: 'value', text })
const expr = (text: string): ArgValue => ({ as: 'expr', text })
const NUL: ArgValue = { as: 'null', text: '' }
const DEF: ArgValue = { as: 'default', text: '' }

const SETUP: Partial<Record<DriverKind, string[]>> = {
  mysql: [
    "CREATE PROCEDURE p_one(IN a INT, b VARCHAR(20), INOUT c INT, OUT d DATETIME) BEGIN SELECT a AS a, b AS b; SET c = c + a; SET d = '2026-01-02'; END",
    'CREATE FUNCTION f_one(x INT, y DECIMAL(10,2)) RETURNS DECIMAL(12,2) DETERMINISTIC RETURN x + y',
  ],
  mariadb: [
    "CREATE PROCEDURE p_one(IN a INT, b VARCHAR(20), INOUT c INT, OUT d DATETIME) BEGIN SELECT a AS a, b AS b; SET c = c + a; SET d = '2026-01-02'; END",
    "CREATE PROCEDURE p_def(a INT DEFAULT 5, b VARCHAR(20) DEFAULT 'x,y', c INT DEFAULT 7) SELECT a AS a, b AS b, c AS c",
    'CREATE FUNCTION f_one(x INT, y DECIMAL(10,2)) RETURNS DECIMAL(12,2) DETERMINISTIC RETURN x + y',
  ],
  postgres: [
    "CREATE TYPE mood AS ENUM ('ok', 'sad')",
    "CREATE FUNCTION f_one(a int, b text DEFAULT 'x,y', c mood DEFAULT 'ok') RETURNS text LANGUAGE sql AS $$ SELECT a || b || c::text $$",
    "CREATE FUNCTION f_one(a bigint) RETURNS text LANGUAGE sql AS $$ SELECT 'big' || a $$",
    'CREATE FUNCTION f_rows(n int, OUT id int, OUT twice int) RETURNS SETOF record LANGUAGE sql AS $$ SELECT i, i * 2 FROM generate_series(1, n) i $$',
    'CREATE FUNCTION f_sum(VARIADIC v int[]) RETURNS bigint LANGUAGE sql AS $$ SELECT SUM(x) FROM unnest(v) x $$',
    'CREATE FUNCTION f_any() RETURNS SETOF record LANGUAGE sql AS $$ SELECT 1, 2 $$',
    "CREATE PROCEDURE p_one(a int, OUT b int, INOUT c text DEFAULT 'q') LANGUAGE plpgsql AS $$ BEGIN b := a * 2; END $$",
    'CREATE FUNCTION tr_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
  ],
  mssql: [
    'CREATE TYPE dbo.ids AS TABLE (id int)',
    'CREATE TYPE dbo.phone FROM nvarchar(20)',
    "CREATE PROCEDURE p_one @a int, @b nvarchar(20) = N'x, AS y', @when datetime = NULL, @tel dbo.phone = '1', @out int = 5 OUTPUT AS BEGIN SELECT @a AS a, @b AS b, @when AS w; SET @out = ISNULL(@out, 0) + @a; RETURN 7 END",
    'CREATE PROCEDURE p_ids @list dbo.ids READONLY AS SELECT SUM(id) AS s FROM @list',
    'CREATE FUNCTION f_one(@x int, @y int = 10) RETURNS int AS BEGIN RETURN @x + @y END',
    'CREATE FUNCTION f_rows(@n int) RETURNS TABLE AS RETURN SELECT @n AS n, @n * 2 AS twice',
  ],
  oracle: [
    "CREATE PROCEDURE P_ONE(a IN NUMBER, b IN VARCHAR2 DEFAULT 'x', c IN OUT NUMBER, d OUT DATE, e OUT BOOLEAN, cur OUT SYS_REFCURSOR) AS BEGIN c := c + a; d := DATE '2026-01-02'; e := a > 1; OPEN cur FOR SELECT a AS a, b AS b FROM dual; END;",
    "CREATE FUNCTION F_ONE(a IN NUMBER, w IN DATE DEFAULT DATE '2026-01-01') RETURN VARCHAR2 AS BEGIN RETURN a || TO_CHAR(w, 'YYYY'); END;",
    'CREATE FUNCTION F_BOOL(a IN BOOLEAN) RETURN BOOLEAN AS BEGIN RETURN NOT a; END;',
    'CREATE PACKAGE PK AS PROCEDURE nothing; PROCEDURE over(x NUMBER, y OUT NUMBER); PROCEDURE over(x VARCHAR2, y OUT VARCHAR2); FUNCTION cur(n NUMBER) RETURN SYS_REFCURSOR; END;',
    "CREATE PACKAGE BODY PK AS PROCEDURE nothing IS BEGIN NULL; END; PROCEDURE over(x NUMBER, y OUT NUMBER) IS BEGIN y := x + 1; END; PROCEDURE over(x VARCHAR2, y OUT VARCHAR2) IS BEGIN y := x || '!'; END; FUNCTION cur(n NUMBER) RETURN SYS_REFCURSOR IS c SYS_REFCURSOR; BEGIN OPEN c FOR SELECT level AS n FROM dual CONNECT BY level <= cur.n; RETURN c; END; END;",
  ],
  firebird: [
    "CREATE PROCEDURE P_ROWS (N INTEGER, T VARCHAR(10) = 'x', K INTEGER = 2) RETURNS (I INTEGER, S VARCHAR(20)) AS BEGIN I = 1; WHILE (I <= N) DO BEGIN S = T || :K; SUSPEND; I = I + 1; END END",
    'CREATE PROCEDURE P_ONE (A INTEGER) RETURNS (C INTEGER) AS BEGIN C = A * 2; END',
    'CREATE FUNCTION F_ONE (A INTEGER, B INTEGER = 3) RETURNS INTEGER AS BEGIN RETURN A + B; END',
    'CREATE PACKAGE PK AS BEGIN PROCEDURE PP (A INTEGER) RETURNS (B INTEGER); FUNCTION FF (A INTEGER) RETURNS INTEGER; END',
    'CREATE PACKAGE BODY PK AS BEGIN PROCEDURE PP (A INTEGER) RETURNS (B INTEGER) AS BEGIN B = A + 1; END FUNCTION FF (A INTEGER) RETURNS INTEGER AS BEGIN RETURN A + 5; END END',
  ],
}

describe.skipIf(!ON)('running procedures and functions on real servers', () => {
  for (const kind of ['mysql', 'mariadb', 'postgres', 'mssql', 'oracle', 'firebird'] as DriverKind[]) {
    it(kind, async () => {
      const m = new Manager(memoryKeys())
      const d = dialectOf(kind)
      const name = 'dboard_rt_' + rand()
      const own = kind === 'mysql' || kind === 'mariadb' || kind === 'mssql'
      const base = kind === 'postgres' ? config('postgres', { database: 'dboard_test' }) : config(kind)
      const live = await m.connect('x', resolved(base))
      const where = kind === 'postgres' ? { db: 'dboard_test', schema: name } : kind === 'oracle' ? { db: base.database, schema: name.toUpperCase() } : kind === 'mssql' ? { db: name, schema: 'dbo' } : kind === 'firebird' ? { db: base.database, schema: '' } : { db: name, schema: '' }
      const admin = async (sql: string) => (await live.metaSession(own ? undefined : where.db)).exec(sql)
      if (own) await admin(`CREATE DATABASE ${quoteIdent(d, name)}`)
      if (kind === 'postgres') await admin(`CREATE SCHEMA ${name}`)
      if (kind === 'oracle') {
        await admin(`CREATE USER ${where.schema} IDENTIFIED BY dboard_test QUOTA UNLIMITED ON USERS`)
      }
      const work = await m.editorSession('x', 'work', where.db, where.schema)
      try {
        await runStatements(work, d, SETUP[kind]!)
        const meta = await live.metaSession(where.db)
        const extras = await live.mod.extras(meta, where.db, where.schema)
        const infos = async (n: string, args?: string) => {
          const x = extras.find((e) => e.name === n && (args === undefined || e.args === args))!
          return live.mod.routines!(meta, where.db, where.schema, x.kind, x.id)
        }
        const call = async (r: RoutineInfo, args: ArgValue[], block = false): Promise<unknown[][][]> => {
          const out: StatementResult[] = []
          for (const st of splitSql(callSql(d, where, r, args, { block }), d)) out.push(...(await work.run(st.text, 100)))
          return out.filter((x) => x.columns).map((x) => [x.columns!.map((c) => c.name), ...x.rows])
        }

        if (d === 'mysql') {
          const [p] = await infos('p_one')
          expect(p.params.map((x) => [x.name, x.mode])).toEqual([['a', 'in'], ['b', 'in'], ['c', 'inout'], ['d', 'out']])
          expect(await call(p, [val('2'), val("it's"), val('40'), NUL])).toEqual([[['a', 'b'], [2, "it's"]], [['c', 'd'], ['42', '2026-01-02 00:00:00']]])
          const [f] = await infos('f_one')
          expect(f.returns).toMatch(/decimal\(12,2\)/)
          expect((await call(f, [val('-1'), expr('1 + 0.5')]))[0][1].map(Number)).toEqual([0.5])
          if (kind === 'mariadb') {
            const [q] = await infos('p_def')
            expect(q.params.map((x) => x.default)).toEqual(['5', "'x,y'", '7'])
            expect(await call(q, [DEF, DEF, DEF])).toEqual([[['a', 'b', 'c'], [5, 'x,y', 7]]])
            expect(await call(q, [val('1'), DEF, val('3')])).toEqual([[['a', 'b', 'c'], [1, 'x,y', 3]]])
          }
        }

        if (d === 'postgres') {
          const [f] = await infos('f_one', "a integer, b text, c " + `${name}.mood`)
          expect(f.params.map((x) => [x.name, x.type, x.optional])).toEqual([['a', 'integer', false], ['b', 'text', true], ['c', `${name}.mood`, true]])
          expect(await call(f, [val('-3'), DEF, DEF])).toEqual([[['f_one'], ['-3x,yok']]])
          expect(await call(f, [val('3'), DEF, val('sad')])).toEqual([[['f_one'], ['3x,ysad']]])
          const [big] = await infos('f_one', 'a bigint')
          expect(await call(big, [val('3')])).toEqual([[['f_one'], ['big3']]])
          const [rows] = await infos('f_rows')
          expect(await call(rows, [val('2'), NUL, NUL])).toEqual([[['id', 'twice'], [1, 2], [2, 4]]])
          expect(await call((await infos('f_sum'))[0], [expr('ARRAY[1, 2, 3]')])).toEqual([[['f_sum'], ['6']]])
          expect((await call((await infos('f_sum'))[0], [val('{4,5}')]))[0][1]).toEqual(['9'])
          expect((await call((await infos('f_any'))[0], []))[0][1]).toEqual(['(1,2)'])
          const [p] = await infos('p_one')
          expect(await call(p, [val('4'), NUL, DEF])).toEqual([[['b', 'c'], [8, 'q']]])
          expect(await call(p, [val('4'), NUL, val('z')])).toEqual([[['b', 'c'], [8, 'z']]])
          await expect(infos('tr_fn')).rejects.toThrow(/트리거 함수/)
        }

        if (d === 'mssql') {
          const [p] = await infos('p_one')
          expect(p.params.map((x) => [x.name, x.mode, x.default])).toEqual([['a', 'in', ''], ['b', 'in', "N'x, AS y'"], ['when', 'in', 'NULL'], ['tel', 'in', "'1'"], ['out', 'inout', '5']])
          expect(await call(p, [val('2'), DEF, DEF, DEF, DEF])).toEqual([[['a', 'b', 'w'], [2, 'x, AS y', null]], [['out', 'return_value'], [2, 7]]])
          const [a, b] = await call(p, [val('2'), val("가'나"), val('2026-01-31 09:00:00'), val('02'), val('40')])
          expect(a[1].slice(0, 2)).toEqual([2, "가'나"])
          expect(String(a[1][2])).toMatch(/^2026-01-31 09:00:00/)
          expect(b[1]).toEqual([42, 7])
          expect((await call(p, [expr('1 + 1'), NUL, val('2026-01-31'), DEF, NUL]))[0][1][0]).toBe(2)
          const [ids] = await infos('p_ids')
          expect(ids.params[0]).toMatchObject({ tableType: true, type: '[dbo].[ids]' })
          expect((await call(ids, [expr('SELECT 1 UNION ALL SELECT 2')]))[0]).toEqual([['s'], [3]])
          const [f] = await infos('f_one')
          expect(await call(f, [val('5'), DEF])).toEqual([[['f_one'], [15]]])
          expect(await call((await infos('f_rows'))[0], [val('5')])).toEqual([[['n', 'twice'], [5, 10]]])
        }

        if (d === 'oracle') {
          const [p] = await infos('P_ONE')
          expect(p.params.map((x) => [x.name, x.mode, x.optional])).toEqual([['A', 'in', false], ['B', 'in', true], ['C', 'inout', false], ['D', 'out', false], ['E', 'out', false], ['CUR', 'out', false]])
          expect(await call(p, [val('2'), DEF, val('40'), NUL, NUL, NUL])).toEqual([[['A', 'B'], [2, 'x']], [['C', 'D', 'E'], [42, '2026-01-02 00:00:00', 'TRUE']]])
          const [f] = await infos('F_ONE')
          expect(await call(f, [val('7'), DEF])).toEqual([[['F_ONE'], ['72026']]])
          expect(await call(f, [val('7'), val('2025-03-04 01:02:03')])).toEqual([[['F_ONE'], ['72025']]])
          expect(await call(f, [val('7'), val('2024-03-04')], true)).toEqual([[['F_ONE'], ['72024']]])
          expect(await call((await infos('F_BOOL'))[0], [val('true')])).toEqual([[['F_BOOL'], ['FALSE']]])
          const pk = await infos('PK')
          expect(pk.map((x) => `${x.kind} ${x.name}`)).toEqual(['procedure NOTHING', 'procedure OVER', 'procedure OVER', 'function CUR'])
          expect(await call(pk[0], [])).toEqual([])
          expect(await call(pk[1], [val('1'), NUL])).toEqual([[['Y'], [2]]])
          expect(await call(pk[2], [val('1'), NUL])).toEqual([[['Y'], ['1!']]])
          expect(await call(pk[3], [val('2')])).toEqual([[['N'], [1], [2]]])
        }

        if (d === 'firebird') {
          const [r] = await infos('P_ROWS')
          expect(r.params.map((x) => [x.name, x.mode, x.default])).toEqual([['N', 'in', ''], ['T', 'in', "'x'"], ['K', 'in', '2'], ['I', 'out', ''], ['S', 'out', '']])
          expect(await call(r, [val('1'), DEF, DEF, NUL, NUL])).toEqual([[['I', 'S'], [1, 'x2']]])
          expect(await call(r, [val('2'), DEF, val('9'), NUL, NUL])).toEqual([[['I', 'S'], [1, 'x9'], [2, 'x9']]])
          expect(await call((await infos('P_ONE'))[0], [val('4'), NUL])).toEqual([[['C'], [8]]])
          expect(await call((await infos('F_ONE'))[0], [val('4'), DEF])).toEqual([[['F_ONE'], [7]]])
          const pk = await infos('PK')
          expect(pk.map((x) => `${x.kind} ${x.pkg}.${x.name}`)).toEqual(['function PK.FF', 'procedure PK.PP'])
          expect(await call(pk[0], [val('4')])).toEqual([[['FF'], [9]]])
          expect(await call(pk[1], [val('4'), NUL])).toEqual([[['B'], [5]]])
        }
      } finally {
        if (kind === 'firebird') for (const x of ['PACKAGE PK', 'FUNCTION F_ONE', 'PROCEDURE P_ONE', 'PROCEDURE P_ROWS']) await work.exec('DROP ' + x).catch(() => undefined)
        await m.closeEditor('work')
        if (kind === 'postgres') await admin(`DROP SCHEMA ${name} CASCADE`).catch(() => undefined)
        if (kind === 'oracle') await admin(`DROP USER ${where.schema} CASCADE`).catch(() => undefined)
        if (kind === 'mssql') await admin(`ALTER DATABASE ${quoteIdent(d, name)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${quoteIdent(d, name)}`).catch(() => undefined)
        if (d === 'mysql') await admin(`DROP DATABASE ${quoteIdent(d, name)}`).catch(() => undefined)
        await m.disconnectAll()
      }
    })
  }
})
