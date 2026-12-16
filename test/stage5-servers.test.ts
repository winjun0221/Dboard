// 5단계 실제 서버 시험 (npm run test:db): SQL 검사(실행하지 않고 EXPLAIN으로 물어보기)가 서버마다
// 잘못된 열·표를 찾고, 바꾸는 문장도 실제로 실행하지 않는지
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { checkStatements } from '../src/main/explain'
import type { DriverKind } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const rand = () => Math.random().toString(36).slice(2, 8)

interface Case {
  kind: DriverKind
  db: string
  schema: string
  /** 표 만들기 + 한 행 */
  setup: (t: string) => string[]
  drop: (t: string) => string
  /** 바꾸는 문장 (검사만 하고 실행되면 안 됨) */
  change: (t: string) => string
}

const CASES: Case[] = [
  { kind: 'postgres', db: 'dboard_test', schema: 'public', setup: (t) => [`CREATE TABLE ${t} (id INT PRIMARY KEY, name VARCHAR(20))`, `INSERT INTO ${t} VALUES (1, 'a')`], drop: (t) => `DROP TABLE ${t}`, change: (t) => `UPDATE ${t} SET name = 'b' WHERE id = 1` },
  { kind: 'mysql', db: 'dboard_test', schema: '', setup: (t) => [`CREATE TABLE ${t} (id INT PRIMARY KEY, name VARCHAR(20))`, `INSERT INTO ${t} VALUES (1, 'a')`], drop: (t) => `DROP TABLE ${t}`, change: (t) => `UPDATE ${t} SET name = 'b' WHERE id = 1` },
  { kind: 'mariadb', db: 'dboard_test', schema: '', setup: (t) => [`CREATE TABLE ${t} (id INT PRIMARY KEY, name VARCHAR(20))`, `INSERT INTO ${t} VALUES (1, 'a')`], drop: (t) => `DROP TABLE ${t}`, change: (t) => `DELETE FROM ${t} WHERE id = 1` },
  { kind: 'mssql', db: 'master', schema: 'dbo', setup: (t) => [`CREATE TABLE ${t} (id INT PRIMARY KEY, name NVARCHAR(20))`, `INSERT INTO ${t} VALUES (1, N'a')`], drop: (t) => `DROP TABLE ${t}`, change: (t) => `UPDATE ${t} SET name = N'b' WHERE id = 1` },
  { kind: 'oracle', db: 'FREEPDB1', schema: 'SYSTEM', setup: (t) => [`CREATE TABLE ${t} (id NUMBER PRIMARY KEY, name VARCHAR2(20))`, `INSERT INTO ${t} VALUES (1, 'a')`, 'COMMIT'], drop: (t) => `DROP TABLE ${t} PURGE`, change: (t) => `DELETE FROM ${t} WHERE id = 1` },
  { kind: 'clickhouse', db: 'dboard_test', schema: '', setup: (t) => [`CREATE TABLE ${t} (id Int32, name String) ENGINE = MergeTree ORDER BY id`, `INSERT INTO ${t} VALUES (1, 'a')`], drop: (t) => `DROP TABLE ${t}`, change: (t) => `ALTER TABLE ${t} DELETE WHERE id = 1` },
]

describe.skipIf(!ON)('sql check (explain without running)', () => {
  for (const c of CASES) {
    it(c.kind, async () => {
      const m = new Manager(memoryKeys())
      const t = c.kind === 'oracle' ? `CHK_${rand().toUpperCase()}` : `chk_${rand()}`
      try {
        await m.connect(c.kind, resolved(config(c.kind)))
        const s = await m.editorSession(c.kind, 'x', c.db, c.schema)
        for (const q of c.setup(t)) await s.exec(q)
        const text = [
          `SELECT id, name FROM ${t}`,
          `SELECT nope_col FROM ${t}`,
          `SELECT * FROM no_such_${t}`,
          c.change(t),
          `CREATE TABLE never_${t} (a INT)`,
          `SELECT * FROM ${t} WHERE id = :id`,
          // SQL Server: 따로 선언한 변수를 쓰는 문장은 건너뜀
          ...(c.kind === 'mssql' ? ['DECLARE @n INT = 1', `SELECT * FROM ${t} WHERE id = @n`] : []),
        ].join(';\n') + ';'
        const chk = await m.editorSession(c.kind, 'chk', c.db, c.schema)
        const r = await checkStatements(chk, text)
        const bad = r.issues.map((x) => text.slice(x.from, x.to))
        // ClickHouse: ALTER … DELETE는 EXPLAIN이 안 돼서 건너뜀
        expect(r.checked).toBe(c.kind === 'clickhouse' ? 3 : 4)
        expect(r.skipped).toBe(c.kind === 'clickhouse' ? 3 : c.kind === 'mssql' ? 4 : 2)
        expect(bad.length).toBe(2)
        expect(bad[0]).toContain('nope_col')
        expect(bad[1]).toContain('no_such_')
        // 바꾸는 문장도, 만드는 문장도 실행되지 않음
        expect((await s.query(`SELECT name FROM ${t}`)).rows).toEqual([['a']])
        expect((await s.query(`SELECT COUNT(*) FROM ${t}`)).rows[0].map(Number)).toEqual([1])
        // 검사한 연결은 그대로 쓸 수 있음 (SQL Server SHOWPLAN이 꺼졌는지)
        expect((await chk.query(`SELECT COUNT(*) FROM ${t}`)).rows[0].map(Number)).toEqual([1])
        await s.exec(c.drop(t))
      } finally {
        await m.disconnectAll()
      }
    }, 120_000)
  }
})
