import { describe, expect, it } from 'vitest'
import { createAsync, dropAsync } from 'node-firebird'
import { Manager } from '../src/main/conn'
import type { DriverKind } from '../src/shared/types'
import { config, memoryKeys, PASSWORDS, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const rand = () => Math.random().toString(36).slice(2, 8)

interface Case {
  kind: DriverKind
  db: string
  schema: string
  upper?: boolean
}

const CASES: Case[] = [
  { kind: 'postgres', db: 'dboard_test', schema: 'public' },
  { kind: 'mysql', db: 'dboard_test', schema: '' },
  { kind: 'mariadb', db: 'dboard_test', schema: '' },
  { kind: 'mssql', db: 'master', schema: 'dbo' },
  { kind: 'oracle', db: 'FREEPDB1', schema: 'SYSTEM', upper: true },
  { kind: 'firebird', db: '', schema: '', upper: true },
]

const fbServer = (database: string) => ({ host: '127.0.0.1', port: 30501, database, user: 'SYSDBA', password: PASSWORDS.firebird, encoding: 'UTF8' as const })

describe.skipIf(!ON)('schema-wide foreign keys (server)', () => {
  for (const c of CASES) {
    it(c.kind, async () => {
      const m = new Manager(memoryKeys())
      const p = `fk${rand()}`
      const N = (x: string) => (c.upper ? x.toUpperCase() : x)
      const [parent, child, pair] = [`${p}_parent`, `${p}_child`, `${p}_pair`]
      let db = c.db
      if (c.kind === 'firebird') {
        db = `/var/lib/firebird/data/t_${rand()}.fdb`
        await (await createAsync(fbServer(db))).detachAsync()
      }
      const s0 = await m.connect(c.kind, resolved(config(c.kind, c.kind === 'firebird' ? { database: db } : {}))).then(() => m.editorSession(c.kind, 'x', db, c.schema))
      const ddl = [
        `CREATE TABLE ${parent} (id INT NOT NULL PRIMARY KEY, a INT NOT NULL, b INT NOT NULL, CONSTRAINT ${p}_uq UNIQUE (a, b))`,
        `CREATE TABLE ${child} (id INT NOT NULL PRIMARY KEY, parent_id INT, CONSTRAINT ${p}_f1 FOREIGN KEY (parent_id) REFERENCES ${parent} (id))`,
        `CREATE TABLE ${pair} (x INT, y INT, CONSTRAINT ${p}_f2 FOREIGN KEY (x, y) REFERENCES ${parent} (a, b))`,
      ]
      try {
        for (const q of ddl) await s0.run(q, 1)
        const live = m.get(c.kind)
        const fks = await live.mod.schemaForeignKeys!(await live.metaSession(db), db, c.schema)
        const mine = fks.filter((f) => f.table.toLowerCase().startsWith(p)).map((f) => `${f.table}(${f.columns}) → ${f.ref.table}(${f.refColumns})`).sort()
        expect(mine).toEqual([`${N(child)}(${N('parent_id')}) → ${N(parent)}(${N('id')})`, `${N(pair)}(${N('x')},${N('y')}) → ${N(parent)}(${N('a')},${N('b')})`])
      } finally {
        if (c.kind === 'firebird') {
          await m.disconnectAll()
          await dropAsync(fbServer(db)).catch((e) => console.warn(String(e)))
        } else {
          for (const t of [pair, child, parent]) await s0.run(`DROP TABLE ${t}${c.kind === 'oracle' ? ' PURGE' : ''}`, 1).catch(() => undefined)
          await m.disconnectAll()
        }
      }
    })
  }
})
