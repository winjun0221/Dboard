import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { NEW_KINDS, newKinds, newObjectSql, triggerTimings, type NewObject } from '../src/shared/newobject'
import { splitSql } from '../src/shared/sql'
import type { Dialect } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const obj = (o: Partial<NewObject>): NewObject => ({ kind: 'view', name: 'x', schema: '', table: '', columns: [], timing: 'AFTER', event: 'UPDATE', ...o })

describe('new object SQL', () => {
  it('stays one statement per object when split', () => {
    const count = (d: Dialect, o: Partial<NewObject>) => splitSql(newObjectSql(d, obj({ schema: 's', table: 't', columns: ['id'], ...o })), d).length
    for (const kind of NEW_KINDS) {
      if (kind !== 'mview') for (const d of ['mysql', 'mssql', 'oracle', 'firebird'] as const) expect(count(d, { kind }), `${d} ${kind}`).toBe(1)
      expect(count('postgres', { kind })).toBe(kind === 'trigger' ? 2 : 1)
    }
  })
  it('writes names so that odd ones work, and plain ones fold as usual', () => {
    expect(newObjectSql('oracle', obj({ name: 'my_view', schema: 'S' }))).toContain('CREATE VIEW "S"."MY_VIEW" AS')
    expect(newObjectSql('oracle', obj({ name: 'My view', schema: 'S' }))).toContain('"S"."My view"')
    expect(newObjectSql('postgres', obj({ name: 'a"b', schema: 'public', table: 'order', columns: ['user'] }))).toBe('CREATE VIEW "public"."a""b" AS\nSELECT\n  "user"\nFROM "public"."order";')
    expect(newObjectSql('mssql', obj({ name: 'v', schema: 'dbo' }))).toBe('CREATE VIEW [dbo].[v] AS\nSELECT\n  1 AS id;')
  })
  it('offers what each DB has', () => {
    expect(newKinds('files')).toEqual([])
    expect(newKinds('mongodb')).toEqual([])
    expect(newKinds('mariadb')).toEqual(['view', 'procedure', 'function', 'trigger'])
    expect(triggerTimings('mssql')).toEqual(['AFTER', 'INSTEAD OF'])
  })
})

describe('on real files', () => {
  it('SQLite: view and triggers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dboard-new-'))
    const file = join(dir, 'a.db')
    writeFileSync(file, '')
    const m = new Manager(memoryKeys())
    try {
      const live = await m.connect('x', resolved(config('sqlite', { file })))
      const s = await m.editorSession('x', 'e', 'main', '')
      await s.exec('CREATE TABLE "order" (id INTEGER PRIMARY KEY, "user name" TEXT)')
      const run = async (o: Partial<NewObject>) => { for (const st of splitSql(newObjectSql('sqlite', obj({ table: 'order', columns: ['user name', 'id'], ...o })), 'sqlite')) await s.run(st.text, 1) }
      await run({ name: 'v 1' })
      let n = 0
      for (const timing of triggerTimings('sqlite')) for (const event of ['INSERT', 'UPDATE', 'DELETE'] as const) await run({ kind: 'trigger', name: `tr${++n}`, timing, event })
      await s.exec(`INSERT INTO "order" VALUES (1, 'a')`)
      await s.exec(`UPDATE "order" SET "user name" = 'b'`)
      expect((await s.query('SELECT * FROM "v 1"')).rows).toEqual([['b', 1]])
      await s.exec('DELETE FROM "order"')
      expect((await live.mod.extras(await live.metaSession('main'), 'main', '')).map((x) => x.name).sort()).toEqual(['tr1', 'tr2', 'tr3', 'tr4', 'tr5', 'tr6'])
    } finally {
      await m.disconnectAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('DuckDB: view and macro', async () => {
    const m = new Manager(memoryKeys())
    try {
      await m.connect('x', resolved(config('files', { file: process.cwd() + '/test' })))
      const s = await m.editorSession('x', 'e', 'memory', 'main')
      await s.run(newObjectSql('duckdb', obj({ kind: 'function', name: 'plus', schema: 'main' })), 1)
      await s.run(newObjectSql('duckdb', obj({ name: 'v', schema: 'main' })), 1)
      expect((await s.query('SELECT plus(id, 2) FROM v')).rows).toEqual([[3]])
    } finally {
      await m.disconnectAll()
    }
  })
})
