import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { runSqlTask } from '../src/main/sqltask'
import type { CsvWriteOptions, DriverKind } from '../src/shared/types'
import { features } from '../src/shared/features'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const CSV: CsvWriteOptions = { format: 'csv', table: 't', dialect: 'sqlite', delimiter: ',', header: true, bom: false, nullText: '' }
const PLACE: [DriverKind, string, string][] = [
  ['postgres', 'dboard_test', 'public'], ['mysql', 'dboard_test', ''], ['mariadb', 'dboard_test', ''], ['mssql', 'master', 'dbo'],
  ['oracle', 'FREEPDB1', 'SYSTEM'], ['clickhouse', 'dboard_test', ''], ['firebird', '', ''],
]

describe.skipIf(!ON)('SQL task (servers)', () => {
  for (const [kind, db, schema] of PLACE) {
    it(kind, async () => {
      const m = new Manager(memoryKeys())
      const up = kind === 'oracle' || kind === 'firebird'
      const t = `task_${Math.random().toString(36).slice(2, 8)}`
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-task-'))
      const out = path.join(dir, 'r.csv')
      const sep = kind === 'mssql' ? '\nGO\n' : ';\n'
      let k = 0
      const run = (list: string[], atomic: boolean, options: CsvWriteOptions | null = null) => m.editorSession('c', `task-${++k}`, db, schema).then((s) => runSqlTask(s, { sql: list.join(sep), atomic, options }, out))
      try {
        await m.connect('c', resolved(config(kind)))
        const s = await m.editorSession('c', 'ed', db, schema)
        const d = s.dialect
        const count = async () => Number((await s.query(`SELECT COUNT(*) FROM ${t}`)).rows[0][0])
        const int = kind === 'oracle' ? 'NUMBER(9)' : kind === 'clickhouse' ? 'Int32' : 'INTEGER'
        await s.run(`CREATE TABLE ${t} (id ${int} NOT NULL${kind === 'clickhouse' ? '' : ' PRIMARY KEY'})${kind === 'clickhouse' ? ' ENGINE = MergeTree ORDER BY id' : ''}`, 1)
        try {
          const add = (n: number | string) => `INSERT INTO ${t} (id) VALUES (${n})`
          const r = await run([add(1), add(2), `SELECT id AS n FROM ${t} ORDER BY id`], true, CSV)
          expect(r.rows).toBe(2)
          expect(fs.readFileSync(out, 'utf8')).toBe(`${up ? 'N' : 'n'}\r\n1\r\n2\r\n`)
          expect(await count()).toBe(2)
          const bad = [add(3), kind === 'clickhouse' ? 'SELECT no_such_column' : add(1)]
          await expect(run(bad, true)).rejects.toThrow('2번째 문장(2번째 줄)'.replace('2번째 줄', kind === 'mssql' ? '3번째 줄' : '2번째 줄'))
          expect(await count()).toBe(features(d).transactions ? 2 : 3)
          await expect(run([kind === 'clickhouse' ? 'SELECT 1' : add(4), ...bad.slice(1)], false)).rejects.toThrow('앞의 1개')
          expect(await count()).toBe(3)
          if (kind === 'mssql') {
            // A batch with variables, two results and a procedure: the last result counts
            const b = await run([`DECLARE @n int = 5; ${add('@n')}; SELECT 1 AS a; SELECT id FROM ${t} WHERE id = @n`], true, CSV)
            expect([b.rows, fs.readFileSync(out, 'utf8')]).toEqual([1, 'id\r\n5\r\n'])
            expect((await run(['SELECT 1 AS a; SELECT 2 AS b'], true, CSV)).rows).toBe(1)
            expect(fs.readFileSync(out, 'utf8')).toBe('b\r\n2\r\n')
            await expect(run([`BEGIN TRANSACTION; ${add(6)}`], false)).rejects.toThrow('COMMIT')
            expect(await count()).toBe(4)
          }
          if (kind === 'postgres') {
            // Every row of a middle SELECT is read, so functions in it run for all of them
            await s.run(`CREATE FUNCTION ${t}_f(n int) RETURNS int LANGUAGE sql AS 'INSERT INTO ${t} VALUES ($1) RETURNING id'`, 1)
            await run([`SELECT ${t}_f(100 + g) FROM generate_series(1, 1500) g`, `DELETE FROM ${t} WHERE id < 100`], true)
            expect(await count()).toBe(1500)
            const ret = await run([`DELETE FROM ${t} WHERE id < 111 RETURNING id`], true, CSV)
            expect([ret.rows, await count()]).toEqual([10, 1490])
            await s.run(`DROP FUNCTION ${t}_f`, 1)
          }
          expect(fs.readdirSync(dir)).toEqual(['r.csv'])
        } finally {
          await s.run(`DROP TABLE ${t}`, 1)
        }
      } finally {
        await m.disconnectAll()
      }
    }, 60_000)
  }

  it('redis and mongodb', async () => {
    const m = new Manager(memoryKeys())
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-task-')), 'r.csv')
    const k = `task_${Math.random().toString(36).slice(2, 8)}`
    try {
      await m.connect('r', resolved(config('redis')))
      const r = await runSqlTask(await m.editorSession('r', 'task-1', 'db0', ''), { sql: `HSET ${k} a 1 b 2\nHGETALL ${k}`, atomic: true, options: CSV }, out)
      expect([r.statements, r.rows]).toEqual([2, 2])
      expect(fs.readFileSync(out, 'utf8')).toBe('field,value\r\na,1\r\nb,2\r\n')
      await runSqlTask(await m.editorSession('r', 'task-2', 'db0', ''), { sql: `DEL ${k}`, atomic: false, options: null }, '')
      await m.connect('m', resolved(config('mongodb')))
      const x = await runSqlTask(await m.editorSession('m', 'task-1', 'dboard_test', ''), { sql: `db.${k}.insertMany([{ _id: 1, n: '가' }, { _id: 2, n: '나' }])\ndb.${k}.find({}).sort({ _id: 1 })`, atomic: true, options: CSV }, out)
      expect([x.changed, x.rows]).toEqual([2, 2])
      expect(fs.readFileSync(out, 'utf8')).toBe('_id,n\r\n1,가\r\n2,나\r\n')
      await runSqlTask(await m.editorSession('m', 'task-2', 'dboard_test', ''), { sql: `db.${k}.drop()`, atomic: false, options: null }, '')
    } finally {
      await m.disconnectAll()
    }
  }, 60_000)
})
