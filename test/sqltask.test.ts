import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import type { Session } from '../src/main/drivers/base'
import { checkTask } from '../src/main/guard'
import { replaceFile, runSqlTask } from '../src/main/sqltask'
import { taskConns, type CsvWriteOptions, type SavedTask } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const CSV: CsvWriteOptions = { format: 'csv', table: 't', dialect: 'sqlite', delimiter: ',', header: true, bom: false, nullText: '' }

describe('SQL task settings', () => {
  const file = path.join(os.tmpdir(), 'a_{date}.csv')
  const task = { id: '', name: '밤마다', kind: 'sql', sql: { connId: 'c1', db: 'main', schema: '', sql: 'SELECT 1', atomic: true, result: { options: CSV, file } } }
  it('checks what is saved', () => {
    const ok = checkTask(task) as SavedTask
    expect(ok.sql).toEqual(task.sql)
    expect(taskConns(ok)).toEqual(['c1'])
    expect(checkTask({ ...task, sql: { ...task.sql, result: null, atomic: undefined } }).sql).toMatchObject({ result: null, atomic: false })
    for (const bad of [{ sql: ' ' }, { result: { options: CSV, file: 'a.csv' } }, { result: { options: CSV, file: file.replace('.csv', '.exe') } }, { result: { options: { ...CSV, format: 'xlsx' }, file } }, { connId: '../x' }]) {
      expect(() => checkTask({ ...task, sql: { ...task.sql, ...bad } }), JSON.stringify(bad)).toThrow()
    }
  })

  it('a failed write leaves the last file alone', async () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-task-')), 'r.csv')
    fs.writeFileSync(f, 'old')
    await expect(replaceFile(f, async (tmp) => { fs.writeFileSync(tmp, 'half'); throw new Error('stop') })).rejects.toThrow('stop')
    expect(fs.readFileSync(f, 'utf8')).toBe('old')
    await replaceFile(f, async (tmp) => fs.writeFileSync(tmp, 'new'))
    expect(fs.readFileSync(f, 'utf8')).toBe('new')
    expect(fs.readdirSync(path.dirname(f))).toEqual(['r.csv'])
  })
})

for (const kind of ['sqlite', 'duckdb'] as const) {
  describe(`SQL task (${kind})`, () => {
    let m: Manager
    let s: Session
    let dir: string
    const db = kind === 'sqlite' ? 'main' : 'a'
    const session = () => m.editorSession('c', `task-${Math.random().toString(36).slice(2, 8)}`, db, kind === 'sqlite' ? '' : 'main')
    const count = async () => Number((await s.query('SELECT COUNT(*) FROM t')).rows[0][0])
    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-task-'))
      const file = path.join(dir, 'a.db')
      if (kind === 'sqlite') fs.writeFileSync(file, '')
      m = new Manager(memoryKeys())
      await m.connect('c', resolved(config(kind, { file })))
      s = await m.editorSession('c', 'ed', db, kind === 'sqlite' ? '' : 'main')
      await s.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v VARCHAR(20))')
    })
    afterEach(() => m.disconnectAll())

    it('runs in order and saves the last result', async () => {
      const out = path.join(dir, 'r.csv')
      const r = await runSqlTask(await session(), { sql: "INSERT INTO t VALUES (1, '가'), (2, '나');\nUPDATE t SET v = '다' WHERE id = 2;\nSELECT id, v FROM t ORDER BY id;", atomic: true, options: CSV }, out)
      expect(r).toEqual({ statements: 3, changed: 3, rows: 2 })
      expect(fs.readFileSync(out, 'utf8')).toBe('id,v\r\n1,가\r\n2,다\r\n')
      expect(await count()).toBe(2)
      expect(await runSqlTask(await session(), { sql: 'DELETE FROM t', atomic: true, options: null }, '')).toEqual({ statements: 1, changed: 2, rows: null })
      expect(await count()).toBe(0)
    })

    it('all or nothing, or as far as it got', async () => {
      const sql = "INSERT INTO t VALUES (1, 'a');\n\nINSERT INTO t VALUES (1, 'b');\nINSERT INTO t VALUES (3, 'c')"
      const err = await runSqlTask(await session(), { sql, atomic: true, options: null }, '').then(() => '', (e: Error) => e.message)
      expect(err).toContain('2번째 문장(3번째 줄)')
      expect(err).toContain('커밋하지 않고')
      expect(await count()).toBe(0)
      await expect(runSqlTask(await session(), { sql, atomic: false, options: null }, '')).rejects.toThrow('앞의 1개')
      expect(await count()).toBe(1)
    })

    it('keeps nothing when the file cannot be written, and says when COMMIT is missing', async () => {
      const gone = path.join(dir, 'no', 'r.csv')
      await expect(runSqlTask(await session(), { sql: "INSERT INTO t VALUES (1, 'a'); SELECT * FROM t", atomic: true, options: CSV }, gone)).rejects.toThrow()
      expect(await count()).toBe(0)
      await expect(runSqlTask(await session(), { sql: "INSERT INTO t VALUES (1, 'a'); INSERT INTO t VALUES (2, 'b')", atomic: true, options: CSV }, path.join(dir, 'r.csv'))).rejects.toThrow('결과가 없어서')
      expect(await count()).toBe(0)
      await expect(runSqlTask(await session(), { sql: "BEGIN TRANSACTION; INSERT INTO t VALUES (1, 'a')", atomic: false, options: null }, '')).rejects.toThrow('COMMIT')
      expect(await count()).toBe(0)
      await runSqlTask(await session(), { sql: "BEGIN TRANSACTION; INSERT INTO t VALUES (1, 'a'); COMMIT", atomic: false, options: null }, '')
      await runSqlTask(await session(), { sql: "BEGIN TRANSACTION; INSERT INTO t VALUES (2, 'a'); COMMIT; INSERT INTO t VALUES (3, 'a')", atomic: true, options: null }, '')
      expect(await count()).toBe(3)
      let n = 0
      await expect(runSqlTask(await session(), { sql: 'DELETE FROM t; DELETE FROM t', atomic: true, options: null }, '', () => n++ > 0)).rejects.toThrow('취소')
      expect(await count()).toBe(3)
      expect(fs.readdirSync(dir).filter((f) => f.includes('.csv'))).toEqual([])
    })
  })
}
