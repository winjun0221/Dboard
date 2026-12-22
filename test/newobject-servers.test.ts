import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { runStatements } from '../src/main/dump'
import { setLang } from '../src/shared/i18n'
import { quoteIdent } from '../src/shared/dialect'
import { newKinds, newObjectSql, triggerTimings, type NewObject } from '../src/shared/newobject'
import { splitSql } from '../src/shared/sql'
import { dialectOf, type DriverKind } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const KINDS: DriverKind[] = ['mysql', 'mariadb', 'postgres', 'mssql', 'oracle', 'clickhouse', 'firebird']

describe.skipIf(!ON)('new object templates on real servers', () => {
  it.each(KINDS)('%s', { timeout: 60_000 }, async (kind) => {
    const m = new Manager(memoryKeys())
    const d = dialectOf(kind)
    const q = (n: string) => quoteIdent(d, n)
    const tag = 'nw' + Math.random().toString(36).slice(2, 7)
    const base = kind === 'postgres' ? config(kind, { database: 'dboard_test' }) : config(kind)
    const live = await m.connect('x', resolved(base))
    const own = d === 'mysql' || d === 'mssql' || d === 'clickhouse'
    const db = own ? tag : base.database
    const schema = d === 'postgres' ? tag : d === 'oracle' ? tag.toUpperCase() : d === 'mssql' ? 'dbo' : ''
    const admin = async (sql: string) => (await live.metaSession(own ? undefined : db)).exec(sql)
    // Firebird has neither databases nor schemas to put these in, so the names carry the tag
    const T = d === 'firebird' ? `${tag} T`.toUpperCase() : 'order'
    const nm = (x: string) => (d === 'firebird' ? `${tag}_${x}` : x)
    if (own) await admin(`CREATE DATABASE ${q(db)}`)
    if (d === 'postgres') await admin(`CREATE SCHEMA ${q(schema)}`)
    if (d === 'oracle') await admin(`CREATE USER ${q(schema)} IDENTIFIED BY dboard_test QUOTA UNLIMITED ON USERS`).then(() => admin(`GRANT CREATE TABLE TO ${q(schema)}`))
    const s = await m.editorSession('x', 'work', db, schema)
    const made: [string, string][] = []
    try {
      await runStatements(s, d, [`CREATE TABLE ${q(T)} (${q('id')} INT${d === 'clickhouse' ? '' : ' NOT NULL PRIMARY KEY'}, ${q('user name')} VARCHAR(20))${d === 'clickhouse' ? ' ENGINE = MergeTree ORDER BY id' : ''}`])
      const make = async (o: Partial<NewObject> & Pick<NewObject, 'kind' | 'name'>) => {
        const text = newObjectSql(d, { schema, table: '', columns: [], timing: 'AFTER', event: 'INSERT', ...o })
        // As the editor runs it with Alt+X
        for (const st of splitSql(text, d)) await s.runManaged(st.text, 10).catch((e: Error) => { throw new Error(`${e.message}\n${st.text}`) })
        made.push([o.kind === 'mview' ? 'MATERIALIZED VIEW' : o.kind, d === 'oracle' || d === 'firebird' ? o.name.toUpperCase() : o.name])
      }
      for (const lang of ['ko', 'en'] as const) {
        setLang(lang)
        for (const k of newKinds(kind).filter((x) => x !== 'trigger')) {
          await make({ kind: k, name: nm(`${k}_${lang}`) })
          if (k === 'view' || (k === 'mview' && lang === 'ko')) await make({ kind: k, name: nm(`${k}2_${lang}`), table: T, columns: ['id', 'user name'] })
        }
        if (newKinds(kind).includes('trigger')) {
          for (const timing of triggerTimings(d).filter((x) => x !== 'INSTEAD OF')) for (const event of ['INSERT', 'UPDATE', 'DELETE'] as const) await make({ kind: 'trigger', name: nm(`tr_${timing}_${event}_${lang}`), table: T, columns: ['user name', 'id'], timing, event })
        }
      }
      if (d !== 'clickhouse') {
        await s.runManaged(`INSERT INTO ${q(T)} VALUES (1, 'a')`, 1)
        await s.runManaged(`UPDATE ${q(T)} SET ${q('user name')} = 'b'`, 1)
        const v = d === 'oracle' || d === 'firebird' ? nm('view2_ko').toUpperCase() : 'view2_ko'
        expect((await s.query(`SELECT * FROM ${schema ? q(schema) + '.' : ''}${q(v)}`)).rows).toEqual([[1, 'b']])
        await s.runManaged(`DELETE FROM ${q(T)}`, 1)
        expect(Number((await s.query(`SELECT COUNT(*) FROM ${q(T)}`)).rows[0][0])).toBe(0)
      }
      const meta = await live.metaSession(db)
      const names = [...(await live.mod.objects(meta, db, schema, { showSystem: false })), ...(await live.mod.extras(meta, db, schema))].map((x) => x.name)
      for (const [, n] of made) expect(names).toContain(n)
      // Nothing was left behind half compiled
      if (d === 'oracle') expect((await meta.query('SELECT name, text FROM all_errors WHERE owner = :1', [schema])).rows).toEqual([])
    } finally {
      setLang('ko')
      const drop = async (sql: string) => { await s.exec(sql).catch(() => undefined) }
      if (d === 'firebird') for (const [k, n] of made.reverse()) await drop(`DROP ${k.toUpperCase()} ${q(n)}`)
      if (d === 'firebird') await drop(`DROP TABLE ${q(T)}`)
      await m.closeEditor('work')
      if (d === 'postgres') await admin(`DROP SCHEMA ${q(schema)} CASCADE`)
      if (d === 'oracle') await admin(`DROP USER ${q(schema)} CASCADE`).catch(() => undefined)
      if (own) await admin(d === 'mssql' ? `ALTER DATABASE ${q(db)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${q(db)}` : `DROP DATABASE ${q(db)}`).catch(() => undefined)
      await m.disconnectAll()
    }
  })
})
