import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { argError, callSql, headerDefaults, initialArg, type ArgValue, type RoutineInfo, type RoutineParam } from '../src/shared/routine'
import type { Dialect } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const p = (name: string, type: string, o: Partial<RoutineParam> = {}): RoutineParam => ({ name, type, mode: 'in', optional: false, default: '', ...o })
const f = (params: RoutineParam[], o: Partial<RoutineInfo> = {}): RoutineInfo => ({ kind: 'function', name: 'f', pkg: '', params, returns: 'int', rows: false, ...o })
const val = (text: string): ArgValue => ({ as: 'value', text })
const DEF: ArgValue = { as: 'default', text: '' }
const at = { db: 'db1', schema: 's' }

describe('arguments', () => {
  it('checks what was typed against the type', () => {
    const err = (d: Dialect, type: string, text: string, as: ArgValue['as'] = 'value') => !!argError(d, p('x', type), { as, text })
    expect(err('postgres', 'integer', '12')).toBe(false)
    expect(err('postgres', 'integer', '1; DROP TABLE t')).toBe(true)
    expect(err('postgres', 'integer', '')).toBe(true)
    expect(err('postgres', 'text', '')).toBe(false)
    expect(err('mssql', 'bit', '2')).toBe(true)
    expect(err('mssql', 'bit', 'true')).toBe(false)
    expect(err('postgres', 'bit(3)', '101')).toBe(false)
    expect(err('mysql', 'varbinary(10)', '0x0')).toBe(true)
    expect(err('mysql', 'varbinary(10)', '0x00ff')).toBe(false)
    expect(err('oracle', 'DATE', '')).toBe(true)
    expect(err('oracle', 'PLS_INTEGER', 'a')).toBe(true)
    expect(err('oracle', 'DATE', '', 'null')).toBe(false)
    expect(err('oracle', 'DATE', ' ', 'expr')).toBe(true)
  })

  it('starts from the default, NULL for SQL Server OUTPUT, or an empty value', () => {
    expect(initialArg('mssql', p('a', 'int', { optional: true })).as).toBe('default')
    expect(initialArg('mssql', p('a', 'int', { mode: 'inout' })).as).toBe('null')
    expect(initialArg('mysql', p('a', 'int', { mode: 'inout' })).as).toBe('value')
    expect(initialArg('oracle', p('a', 'S.T', { opaque: true })).as).toBe('expr')
  })

  it('quotes text, so a value cannot change the statement', () => {
    expect(callSql('mysql', at, f([p('x', 'varchar(9)')]), [val("a\\'; DROP TABLE t; --")])).toBe("SELECT `db1`.`f`('a\\\\''; DROP TABLE t; --') AS `f`;")
    expect(callSql('postgres', at, f([p('x', 'text')]), [val("a'b")])).toBe(`SELECT "s"."f"('a''b'::text) AS "f";`)
  })

  it('writes dates the way each DB reads them', () => {
    const one = (d: Dialect, type: string, text: string) => callSql(d, at, f([p('x', type)]), [val(text)])
    expect(one('oracle', 'DATE', '2026-01-02')).toContain("DATE '2026-01-02'")
    expect(one('oracle', 'DATE', '2026-01-02T03:04:05')).toContain("TO_DATE('2026-01-02 03:04:05', 'YYYY-MM-DD HH24:MI:SS')")
    expect(one('oracle', 'TIMESTAMP', '2026-01-02 03:04:05.5')).toContain("TO_TIMESTAMP('2026-01-02 03:04:05.5'")
    expect(one('mssql', 'datetime', '2026-01-02')).toContain("N'20260102'")
    expect(one('mssql', 'datetime', '2026-01-02 03:04:05')).toContain("N'2026-01-02T03:04:05'")
  })
})

describe('defaults', () => {
  const three = f([p('a', 'integer', { optional: true, default: '1' }), p('b', 'integer', { optional: true, default: '2' }), p('c', 'integer', { optional: true, default: '3' })])
  it('leaves out trailing ones and writes out one in the middle', () => {
    expect(callSql('postgres', at, three, [DEF, DEF, DEF])).toBe('SELECT "s"."f"() AS "f";')
    expect(callSql('postgres', at, three, [val('9'), DEF, val('8')])).toBe('SELECT "s"."f"(9::integer, 2, 8::integer) AS "f";')
    expect(callSql('mssql', at, three, [val('9'), DEF, DEF])).toBe('SELECT [s].[f](9, DEFAULT, DEFAULT) AS [f];')
  })
  it('says so when a default in the middle is unknown', () => {
    expect(() => callSql('firebird', at, f([p('a', 'INTEGER', { optional: true }), p('b', 'INTEGER')]), [DEF, val('1')])).toThrow()
  })

  it('reads them from a SQL Server header', () => {
    const src = `-- @a int = 99
CREATE PROCEDURE [dbo].[p] /* @b = 1 */ @a AS int = 5, @ab varchar(10) = 'x, ) AS', @b decimal(10, 2) = 1.5 OUTPUT, @c nvarchar(max), @d datetime = NULL
WITH RECOMPILE AS
SELECT @c = 'z', @a = 3`
    expect(headerDefaults('mssql', src, ['a', 'ab', 'b', 'c', 'd'])).toEqual({ a: '5', ab: "'x, ) AS'", b: '1.5', d: 'NULL' })
    expect(headerDefaults('mssql', 'CREATE FUNCTION f(@x int, @y int = (1 + 2)) RETURNS int AS BEGIN DECLARE @z int = 4 RETURN @z END', ['x', 'y'])).toEqual({ y: '(1 + 2)' })
  })
  it('reads them from a MariaDB header', () => {
    expect(headerDefaults('mysql', "CREATE PROCEDURE `p`(`a` INT DEFAULT 5, b VARCHAR(20) DEFAULT 'x,y', c INT) SELECT a DEFAULT", ['a', 'b', 'c'])).toEqual({ a: '5', b: "'x,y'" })
  })
})

describe('scripts', () => {
  it('SQL Server: variables for OUTPUT, expressions and table types', () => {
    const r = f([p('id', 'int'), p('n', 'nvarchar(10)'), p('return_value', 'int', { mode: 'inout' }), p('t', '[dbo].[ids]', { tableType: true })], { kind: 'procedure', name: 'p' })
    expect(callSql('mssql', at, r, [{ as: 'expr', text: '1 + 1' }, val('x'), { as: 'null', text: '' }, { as: 'expr', text: '' }])).toBe(`DECLARE @id int = 1 + 1;
DECLARE @return_value int = NULL;
DECLARE @t [dbo].[ids];
DECLARE @return_value_2 int;
EXEC @return_value_2 = [s].[p]
  @id = @id,
  @n = N'x',
  @return_value = @return_value OUTPUT,
  @t = @t;
SELECT @return_value AS [return_value], @return_value_2 AS [return_value_2];`)
  })
  it('MySQL: user variables', () => {
    const r = f([p('a', 'int'), p('b c', 'int', { mode: 'out' })], { kind: 'procedure', name: 'p' })
    expect(callSql('mysql', at, r, [val('1'), DEF])).toBe('SET @`b c` = NULL;\nCALL `db1`.`p`(1, @`b c`);\nSELECT @`b c` AS `b c`;')
  })
  it('Oracle: a block only when needed', () => {
    const r = f([p('A', 'NUMBER')], { name: 'F', returns: 'NUMBER' })
    expect(callSql('oracle', { db: '', schema: 'S' }, r, [val('1')])).toBe('SELECT "S"."F"("A" => 1) AS "F" FROM dual;')
    expect(callSql('oracle', { db: '', schema: 'S' }, r, [val('1')], { block: true })).toMatch(/^DECLARE[\s\S]*v_result NUMBER;[\s\S]*v_result := "S"\."F"\("A" => 1\);[\s\S]*END;$/)
    expect(callSql('oracle', { db: '', schema: 'S' }, f([], { kind: 'procedure', name: 'P', returns: '' }), [])).toBe('BEGIN\n  "S"."P";\nEND;')
  })
})

describe('DuckDB macros', () => {
  it('reads and runs them', async () => {
    const m = new Manager(memoryKeys())
    try {
      const live = await m.connect('x', resolved(config('files', { file: process.cwd() + '/test' })))
      const s = await m.editorSession('x', 'e', 'memory', 'main')
      await s.exec('CREATE MACRO m1(a, b := 5) AS a + b')
      await s.exec('CREATE MACRO mt(n) AS TABLE SELECT * FROM range(n) r(i)')
      const meta = await live.metaSession('memory')
      const info = async (n: string) => (await live.mod.routines!(meta, 'memory', 'main', 'function', n))[0]
      const run = async (r: RoutineInfo, args: ArgValue[]) => (await s.run(callSql('duckdb', { db: 'memory', schema: 'main' }, r, args), 10))[0].rows.map((x) => x.map(Number))
      const m1 = await info('m1')
      expect(m1.params.map((x) => x.name)).toEqual(['a', 'b'])
      expect(await run(m1, [val('1'), DEF])).toEqual([[6]])
      expect(await run(m1, [val('1'), val('2')])).toEqual([[3]])
      const mt = await info('mt')
      expect(mt.rows).toBe(true)
      expect(await run(mt, [val('2')])).toEqual([[0], [1]])
    } finally {
      await m.disconnectAll()
    }
  })
})
