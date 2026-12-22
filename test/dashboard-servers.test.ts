import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { DashSessions } from '../src/main/dashboard'
import type { DriverKind } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const rand = () => Math.random().toString(36).slice(2, 8)

/** A function that writes, called from a SELECT: passes the text check, so the session has to stop it */
const WRITES: Partial<Record<DriverKind, (t: string) => string[]>> = {
  postgres: (t) => [`CREATE FUNCTION ${t}_f() RETURNS int LANGUAGE sql AS 'INSERT INTO ${t} VALUES (9); SELECT 1'`],
  mysql: (t) => [`CREATE FUNCTION ${t}_f() RETURNS INT DETERMINISTIC MODIFIES SQL DATA BEGIN INSERT INTO ${t} VALUES (9); RETURN 1; END`],
  mariadb: (t) => [`CREATE FUNCTION ${t}_f() RETURNS INT DETERMINISTIC MODIFIES SQL DATA BEGIN INSERT INTO ${t} VALUES (9); RETURN 1; END`],
}
const PLACE: [DriverKind, string, string, string][] = [
  ['postgres', 'dboard_test', 'public', 'pg_sleep(20)'],
  ['mysql', 'dboard_test', '', 'SLEEP(20)'],
  ['mariadb', 'dboard_test', '', 'SLEEP(20)'],
  ['mssql', 'master', 'dbo', ''],
  ['oracle', 'FREEPDB1', 'SYSTEM', ''],
  ['clickhouse', 'dboard_test', '', 'sleepEachRow(1) FROM numbers(20) SETTINGS max_block_size = 1, function_sleep_max_microseconds_per_block = 0'],
  ['firebird', '', '', ''],
]

describe.skipIf(!ON)('dashboard queries (servers)', () => {
  for (const [kind, db, schema, sleep] of PLACE) {
    it(kind, async () => {
      const m = new Manager(memoryKeys())
      const dash = new DashSessions(m)
      const up = kind === 'oracle' || kind === 'firebird'
      const t = up ? `DASH_${rand().toUpperCase()}` : `dash_${rand()}`
      try {
        await m.connect('c', resolved(config(kind)))
        const s = await m.editorSession('c', 'ed', db, schema)
        const int = kind === 'oracle' ? 'NUMBER(9)' : kind === 'clickhouse' ? 'Int32' : 'INTEGER'
        await s.exec(`CREATE TABLE ${t} (a ${int})${kind === 'clickhouse' ? ' ENGINE = MergeTree ORDER BY a' : ''}`)
        await s.exec(`INSERT INTO ${t} VALUES (1)`)
        if (kind === 'oracle') await s.exec('COMMIT')
        try {
          const q = `SELECT a, a + 1 AS b FROM ${t}`
          const many = await Promise.all([0, 0, 1, 2, 1].map((slot) => dash.query('da-1', slot, 'c', db, schema, q)))
          for (const r of many) expect(r.rows.map((x) => x.map(Number))).toEqual([[1, 2]])
          if (WRITES[kind]) {
            for (const x of WRITES[kind](t)) await s.exec(x)
            await expect(dash.query('da-1', 0, 'c', db, schema, `SELECT ${t}_f() AS x`)).rejects.toThrow(/read[- ]only/i)
            await s.exec(`DROP FUNCTION ${t}_f`)
          }
          expect((await s.run(q, 10))[0].rows).toHaveLength(1)
          if (sleep) {
            const all = Promise.allSettled([dash.query('da-1', 0, 'c', db, schema, `SELECT ${sleep}`), dash.query('da-1', 0, 'c', db, schema, `SELECT ${sleep}`)])
            await new Promise((r) => setTimeout(r, 500))
            const t0 = Date.now()
            await dash.cancel('da-1')
            const done = await all
            expect(Date.now() - t0).toBeLessThan(5000)
            // MySQL ends an interrupted SLEEP() with a row instead of an error
            if (kind !== 'mysql' && kind !== 'mariadb') expect(done[0].status).toBe('rejected')
            expect(done[1].status).toBe('rejected')
            expect((await dash.query('da-1', 0, 'c', db, schema, q)).rows).toHaveLength(1)
          }
        } finally {
          await dash.close('da-1')
          await s.exec(`DROP TABLE ${t}`)
          if (kind === 'oracle') await s.exec('COMMIT')
        }
      } finally {
        await m.disconnectAll()
      }
    }, 60_000)
  }

  it('two databases at once on one server', async () => {
    const m = new Manager(memoryKeys())
    const dash = new DashSessions(m)
    try {
      await m.connect('c', resolved(config('mysql', { user: 'root' })))
      const q = 'SELECT DATABASE() AS d'
      const dbs = ['dboard_test', 'mysql', 'information_schema', 'mysql', 'dboard_test', 'information_schema']
      const rows = await Promise.all(dbs.map((db) => dash.query('da-1', 0, 'c', db, '', q)))
      expect(rows.map((r) => r.rows[0][0])).toEqual(dbs)
    } finally {
      await m.disconnectAll()
    }
  })

  it('Redis and MongoDB', async () => {
    const m = new Manager(memoryKeys())
    const dash = new DashSessions(m)
    try {
      await m.connect('r', resolved(config('redis')))
      await m.connect('m', resolved(config('mongodb')))
      const key = 'dash:' + rand()
      const s = await m.editorSession('r', 'ed', 'db6', '')
      await s.run(`SET ${key} 42`, 10)
      const r = await dash.query('da-1', 0, 'r', 'db6', '', `GET ${key}`)
      expect(r.rows.flat()).toContain('42')
      await expect(dash.query('da-1', 0, 'r', 'db6', '', `DEL ${key}`)).rejects.toThrow('조회하는 문장만')
      await s.run(`DEL ${key}`, 10)
      const e = await m.editorSession('m', 'ed', 'dboard_test', '')
      await e.run(`db.${key.replace(':', '_')}.insertMany([{ city: 'a', n: 1 }, { city: 'b', n: 2 }])`, 10)
      const d = await dash.query('da-1', 0, 'm', 'dboard_test', '', `db.${key.replace(':', '_')}.find({}, { _id: 0 }).sort({ n: 1 })`)
      expect(d.columns!.map((c) => c.name)).toEqual(['city', 'n'])
      expect(d.rows).toEqual([['a', 1], ['b', 2]])
      await e.run(`db.${key.replace(':', '_')}.drop()`, 10)
    } finally {
      await m.disconnectAll()
    }
  }, 30_000)
})
