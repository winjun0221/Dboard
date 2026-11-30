// 4-2단계 (서버 없이): ~/.ssh/config 읽기 · SSH 에이전트 주소 · 시험 데이터(생성기·SQLite에 넣기) · 쿼리 빌더 SQL(SQLite에서 실행) · 저장한 작업
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { insertFake, previewFake } from '../src/main/fakedata'
import { checkTask } from '../src/main/guard'
import { parseSshConfig, readSshConfigHosts, resolveSshHost, sshConfigAliases } from '../src/main/sshconfig'
import { Store } from '../src/main/store'
import { sshAgentPath } from '../src/main/tunnel'
import { generateRows, guessGen, type FakeSpec } from '../src/shared/fakedata'
import { buildQuery, emptyModel, newAlias, type QbModel } from '../src/shared/querybuilder'
import type { DesignColumn } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-42-'))

describe('ssh config', () => {
  const text = `
# 맨 위: 모든 호스트
ServerAliveInterval 30

Host bastion
  HostName bastion.example.com
  User jump
  Port 2222
  IdentityFile ~/.ssh/jump_key

Host inner
  HostName 10.0.0.5
  ProxyJump bastion

Host db-*
  User admin
  ProxyJump bastion,inner

Host db-main
  HostName db.internal
  Port 22

Host deep
  ProxyJump db-main

Host *.corp !skip.corp
  User corpuser

Host legacy
  ProxyCommand ssh -W %h:%p gw

Host *
  User fallback
`
  const blocks = parseSshConfig(text)

  it('aliases without wildcards, in order', () => {
    expect(sshConfigAliases(blocks)).toEqual(['bastion', 'inner', 'db-main', 'deep', 'legacy'])
  })

  it('first value wins, wildcard blocks fill the rest, ~ expands', () => {
    const b = resolveSshHost(blocks, 'bastion')
    expect(b).toMatchObject({ alias: 'bastion', host: 'bastion.example.com', port: 2222, user: 'jump', auth: 'key', jumps: [] })
    expect(b.keyFile).toBe(path.join(os.homedir(), '.ssh', 'jump_key'))
    expect(resolveSshHost(blocks, 'inner').user).toBe('fallback')
    expect(resolveSshHost(blocks, 'x.corp').user).toBe('corpuser')
    expect(resolveSshHost(blocks, 'skip.corp').user).toBe('fallback')
  })

  it('ProxyJump: aliases resolved, lists in order, jumps of the first jump come first', () => {
    const inner = resolveSshHost(blocks, 'inner')
    expect(inner.jumps.map((j) => `${j.user}@${j.host}:${j.port}`)).toEqual(['jump@bastion.example.com:2222'])
    const db = resolveSshHost(blocks, 'db-main')
    expect(db).toMatchObject({ host: 'db.internal', user: 'admin' })
    expect(db.jumps.map((j) => j.host)).toEqual(['bastion.example.com', '10.0.0.5'])
    // deep → db-main(→ bastion, inner의 경유) : db-main 자신의 ProxyJump(bastion,inner)가 먼저
    expect(resolveSshHost(blocks, 'deep').jumps.map((j) => j.host)).toEqual(['bastion.example.com', '10.0.0.5', 'db.internal'])
    expect(resolveSshHost(blocks, 'legacy').proxyCommand).toBe(true)
  })

  it('user@host:port in ProxyJump, Include, missing file', () => {
    const dir = tmp()
    try {
      fs.writeFileSync(path.join(dir, 'extra.conf'), 'Host extra\n  HostName extra.example\n')
      fs.writeFileSync(path.join(dir, 'config'), 'Include extra.conf\nHost via\n  HostName target\n  ProxyJump ops@gw.example:2200\n')
      const hosts = readSshConfigHosts(path.join(dir, 'config'))
      expect(hosts.map((h) => h.alias)).toEqual(['extra', 'via'])
      expect(hosts[1].jumps[0]).toMatchObject({ host: 'gw.example', port: 2200, user: 'ops' })
      expect(readSshConfigHosts(path.join(dir, 'none'))).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('agent path: override, SSH_AUTH_SOCK, Windows fallback', () => {
    const saved = { a: process.env.DBOARD_SSH_AGENT, b: process.env.SSH_AUTH_SOCK }
    try {
      process.env.DBOARD_SSH_AGENT = '/tmp/agent.sock'
      expect(sshAgentPath()).toBe('/tmp/agent.sock')
      delete process.env.DBOARD_SSH_AGENT
      process.env.SSH_AUTH_SOCK = '/tmp/other.sock'
      expect(sshAgentPath()).toBe('/tmp/other.sock')
      delete process.env.SSH_AUTH_SOCK
      if (process.platform === 'win32') expect(['pageant', '\\\\.\\pipe\\openssh-ssh-agent']).toContain(sshAgentPath())
    } finally {
      if (saved.a === undefined) delete process.env.DBOARD_SSH_AGENT
      else process.env.DBOARD_SSH_AGENT = saved.a
      if (saved.b === undefined) delete process.env.SSH_AUTH_SOCK
      else process.env.SSH_AUTH_SOCK = saved.b
    }
  })
})

const col = (name: string, type: string, o: Partial<DesignColumn> = {}): DesignColumn => ({ name, type, nullable: true, default: '', autoIncrement: false, comment: '', generated: false, orig: name, ...o })

describe('fake data generator', () => {
  it('guesses generators from type and name', () => {
    const g = (c: DesignColumn, o = { fk: false, unique: false, pk: false }) => guessGen('postgres', c, o)
    expect(g(col('id', 'integer'), { fk: false, unique: false, pk: true }).kind).toBe('sequence')
    expect(g(col('id', 'integer', { autoIncrement: true }), { fk: false, unique: false, pk: true }).kind).toBe('skip')
    expect(g(col('customer_id', 'integer'), { fk: true, unique: false, pk: false }).kind).toBe('fk')
    expect(g(col('email', 'varchar(120)'))).toMatchObject({ kind: 'email', maxLen: 120 })
    expect(g(col('name', 'text')).kind).toBe('name')
    expect(g(col('phone', 'varchar(20)')).kind).toBe('phone')
    expect(g(col('price', 'numeric(10,2)'))).toMatchObject({ kind: 'decimal', scale: 2 })
    expect(g(col('created', 'timestamp')).kind).toBe('datetime')
    expect(g(col('born', 'date')).kind).toBe('date')
    expect(g(col('active', 'boolean')).kind).toBe('bool')
    expect(g(col('status', 'varchar(10)')).kind).toBe('list')
    expect(guessGen('mysql', col('flag', 'tinyint(1)'), { fk: false, unique: false, pk: false }).kind).toBe('bool')
  })

  it('same seed → same rows; any batch gives the same row; unique and length limits', () => {
    const spec: FakeSpec = {
      rows: 20, seed: 42, locale: 'ko',
      columns: [
        { ...guessGen('sqlite', col('id', 'INTEGER'), { fk: false, unique: false, pk: true }) },
        { ...guessGen('sqlite', col('email', 'VARCHAR(20)'), { fk: false, unique: true, pk: false }) },
        { ...guessGen('sqlite', col('name', 'TEXT'), { fk: false, unique: false, pk: false }), nullPct: 50 },
        { ...guessGen('sqlite', col('ok', 'BOOLEAN'), { fk: false, unique: false, pk: false }) },
      ],
    }
    const ctx = { fkRows: {}, fkCol: {}, seqStart: { id: 100 } }
    const all = generateRows('sqlite', spec, ctx, 0, 20)
    expect(generateRows('sqlite', spec, ctx, 0, 20)).toEqual(all)
    expect(generateRows('sqlite', spec, ctx, 5, 3)).toEqual(all.slice(5, 8))
    expect(all.map((r) => r[0])).toEqual(Array.from({ length: 20 }, (_, i) => 100 + i))
    expect(new Set(all.map((r) => r[1])).size).toBe(20)
    expect(all.every((r) => String(r[1]).length <= 20)).toBe(true)
    expect(all.some((r) => r[2] === null) && all.some((r) => typeof r[2] === 'string')).toBe(true)
    expect(all.every((r) => r[3] === 0 || r[3] === 1)).toBe(true)
    expect(generateRows('postgres', spec, ctx, 0, 3).every((r) => typeof r[3] === 'boolean')).toBe(true)
    expect(generateRows('sqlite', { ...spec, seed: 43 }, ctx, 0, 20)).not.toEqual(all)
  })

  it('composite foreign key columns come from the same referenced row', () => {
    const spec: FakeSpec = { rows: 30, seed: 1, locale: 'en', columns: [
      { column: 'a', kind: 'fk', min: '', max: '', scale: 0, text: '', nullPct: 0, unique: false, maxLen: 0 },
      { column: 'b', kind: 'fk', min: '', max: '', scale: 0, text: '', nullPct: 0, unique: false, maxLen: 0 },
    ] }
    const pairs = [[1, 'x'], [2, 'y'], [3, 'z']]
    const rows = generateRows('sqlite', spec, { fkRows: { fk1: pairs }, fkCol: { a: ['fk1', 0], b: ['fk1', 1] }, seqStart: {} }, 0, 30)
    expect(rows.every((r) => pairs.some((p) => p[0] === r[0] && p[1] === r[1]))).toBe(true)
  })

  it('inserts into SQLite with foreign keys; sequence continues after the max', async () => {
    const dir = tmp()
    const file = path.join(dir, 'f.db')
    fs.writeFileSync(file, '')
    const m = new Manager(memoryKeys())
    try {
      await m.connect('f', resolved(config('sqlite', { id: 'f', file, initSql: 'PRAGMA foreign_keys = ON' })))
      const s = await m.editorSession('f', 'x', 'main', '')
      await s.exec('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email VARCHAR(80) UNIQUE, city TEXT)')
      await s.exec('CREATE TABLE orders (no INTEGER NOT NULL PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), total NUMERIC(10,2), status VARCHAR(10), ordered DATE)')
      await s.exec("INSERT INTO customers VALUES (7, 'seed', 'seed@example.com', NULL)")
      const mod = m.get('f').mod
      const plan = async (table: string): Promise<FakeSpec> => {
        const d = await mod.design(s, { db: 'main', schema: '', table })
        const fks = new Set((await mod.foreignKeys(s, { db: 'main', schema: '', table })).flatMap((f) => f.columns))
        const uq = new Set(d.indexes.filter((ix) => ix.unique && ix.columns.length === 1).map((ix) => ix.columns[0]))
        return { rows: 200, seed: 9, locale: 'ko', columns: d.columns.map((c) => guessGen('sqlite', c, { fk: fks.has(c.name), unique: uq.has(c.name), pk: d.primaryKey.length === 1 && d.primaryKey[0] === c.name })) }
      }
      const cust = await plan('customers')
      // INTEGER PRIMARY KEY는 rowid라 자동 증가로 보일 수 있다 → 순번으로
      cust.columns = cust.columns.map((c) => (c.column === 'id' ? { ...c, kind: 'sequence', min: '1' } : c))
      expect(await insertFake(mod, s, { db: 'main', schema: '', table: 'customers' }, cust, () => false)).toBe(200)
      const ids = (await s.query('SELECT MIN(id), MAX(id), COUNT(DISTINCT email) FROM customers WHERE id > 7')).rows[0]
      expect(ids).toEqual([8, 207, 200])
      const ord = await plan('orders')
      expect(ord.columns.find((c) => c.column === 'customer_id')!.kind).toBe('fk')
      const pv = await previewFake(mod, s, { db: 'main', schema: '', table: 'orders' }, ord)
      expect(pv.rows).toHaveLength(10)
      expect(await insertFake(mod, s, { db: 'main', schema: '', table: 'orders' }, ord, () => false)).toBe(200)
      const orphan = await s.query('SELECT COUNT(*) FROM orders o LEFT JOIN customers c ON c.id = o.customer_id WHERE c.id IS NULL')
      expect(orphan.rows[0][0]).toBe(0)
      expect((await s.query("SELECT COUNT(*) FROM orders WHERE status IN ('new', 'active', 'done')")).rows[0][0]).toBe(200)
      // 참조 표가 비면 알려 줌
      await s.exec('CREATE TABLE empty_p (id INTEGER PRIMARY KEY)')
      await s.exec('CREATE TABLE child (id INTEGER PRIMARY KEY, p INTEGER REFERENCES empty_p(id))')
      await expect(insertFake(mod, s, { db: 'main', schema: '', table: 'child' }, await plan('child'), () => false)).rejects.toThrow(/비어 있어서/)
      await expect(insertFake(mod, s, { db: 'main', schema: '', table: 'orders' }, ord, () => true)).rejects.toThrow(/취소/)
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('query builder', () => {
  const ref = (table: string) => ({ db: 'main', schema: '', table })
  const model = (): QbModel => ({
    ...emptyModel(),
    tables: [{ alias: 'o', ref: ref('orders'), x: 0, y: 0 }, { alias: 'c', ref: ref('customers'), x: 0, y: 0 }],
    joins: [{ type: 'LEFT', left: 'c', leftCol: 'id', right: 'o', rightCol: 'customer_id' }],
  })

  it('builds joins (from the placed table), aggregates with GROUP BY, filters, order, limit per dialect', () => {
    const m: QbModel = {
      ...model(),
      columns: [
        { alias: 'c', column: 'city', agg: '', as: '', sort: 'ASC' },
        { alias: 'o', column: 'total', agg: 'SUM', as: 'sum total', sort: 'DESC' },
        { alias: 'o', column: '*', agg: 'COUNT', as: 'n', sort: '' },
      ],
      filters: [
        { alias: 'o', column: 'status', op: 'IN', value: "new, 'done'" },
        { alias: 'c', column: 'name', op: 'LIKE', value: '%김%' },
        { alias: 'c', column: 'city', op: 'IS NOT NULL', value: '' },
        { alias: 'o', column: 'total', op: '>=', value: ':min' },
      ],
      limit: 10,
    }
    expect(buildQuery('postgres', m)).toBe([
      'SELECT "c"."city",',
      '       SUM("o"."total") AS "sum total",',
      '       COUNT(*) AS "n"',
      'FROM "orders" "o"',
      'RIGHT JOIN "customers" "c" ON "c"."id" = "o"."customer_id"',
      `WHERE "o"."status" IN ('new', 'done')`,
      `  AND "c"."name" LIKE '%김%'`,
      '  AND "c"."city" IS NOT NULL',
      '  AND "o"."total" >= :min',
      'GROUP BY "c"."city"',
      'ORDER BY "c"."city" ASC, SUM("o"."total") DESC',
      'LIMIT 10',
    ].join('\n'))
    expect(buildQuery('mssql', m)).toMatch(/^SELECT TOP \(10\) \[c\]\.\[city\]/)
    expect(buildQuery('oracle', { ...m, tables: m.tables.map((x) => ({ ...x, ref: { db: '', schema: 'APP', table: x.ref.table } })) })).toMatch(/SUM\("o"\."total"\) "sum total"[\s\S]*FROM "APP"\."orders" "o"[\s\S]*FETCH FIRST 10 ROWS ONLY$/)
    // 이어지지 않은 표는 CROSS JOIN, 아무 열도 안 고르면 모든 열
    const cross = buildQuery('sqlite', { ...emptyModel(), tables: [{ alias: 'a', ref: ref('t1'), x: 0, y: 0 }, { alias: 'b', ref: ref('t2'), x: 0, y: 0 }] })
    expect(cross).toBe('SELECT "a".*,\n       "b".*\nFROM "main"."t1" "a"\nCROSS JOIN "main"."t2" "b"')
    expect(buildQuery('sqlite', emptyModel())).toBe('')
  })

  it('new aliases do not collide', () => {
    const m = { ...emptyModel(), tables: [{ alias: 'o', ref: ref('orders'), x: 0, y: 0 }] }
    expect(newAlias(m, 'order_items')).toBe('oi')
    expect(newAlias(m, 'orders')).toBe('o2')
    expect(newAlias(emptyModel(), '고객')).toBe('고')
  })

  it('generated SQL runs on SQLite', async () => {
    const dir = tmp()
    const file = path.join(dir, 'q.db')
    fs.writeFileSync(file, '')
    const m = new Manager(memoryKeys())
    try {
      await m.connect('q', resolved(config('sqlite', { id: 'q', file })))
      const s = await m.editorSession('q', 'x', 'main', '')
      await s.exec("CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, city TEXT)")
      await s.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, total NUMERIC, status TEXT)")
      await s.exec("INSERT INTO customers VALUES (1, '김민준', '서울'), (2, '이서연', '부산'), (3, 'Kim', NULL)")
      await s.exec("INSERT INTO orders VALUES (1, 1, 10, 'new'), (2, 1, 5, 'done'), (3, 2, 7, 'new'), (4, 2, 1, 'void')")
      const q: QbModel = {
        ...model(),
        joins: [{ type: 'INNER', left: 'c', leftCol: 'id', right: 'o', rightCol: 'customer_id' }],
        columns: [{ alias: 'c', column: 'city', agg: '', as: '', sort: 'ASC' }, { alias: 'o', column: 'total', agg: 'SUM', as: 'total', sort: '' }],
        filters: [{ alias: 'o', column: 'status', op: 'IN', value: 'new, done' }],
      }
      const r = await s.query(buildQuery('sqlite', q))
      expect(r.rows).toEqual([['부산', 7], ['서울', 15]])
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('saved tasks', () => {
  it('store and validation', () => {
    const dir = tmp()
    try {
      const store = new Store(dir, { available: () => true, encrypt: (s) => s, decrypt: (s) => s })
      const file = path.join(dir, 'out_{date}.csv')
      const task = checkTask({
        id: '', name: '고객 내보내기', kind: 'export',
        export: { connId: 'c1', ref: { db: 'main', schema: '', table: 'customers' }, filter: 'id > 1', order: [{ column: 'id', desc: true }], options: { format: 'csv', table: '', dialect: 'sqlite', delimiter: ',', header: true, bom: true, nullText: '' }, file },
      })
      const saved = store.saveTask(task)
      expect(saved.id).toMatch(/^[\w-]{8,}$/)
      expect(store.tasks()).toHaveLength(1)
      store.saveTask({ ...saved, lastRun: { at: 1, ok: true, message: 'ok', ms: 3 } })
      // 이름을 바꿔 저장해도 마지막 실행은 남는다
      store.saveTask({ ...saved, name: '새 이름' })
      expect(store.tasks()[0]).toMatchObject({ name: '새 이름', lastRun: { ok: true } })
      store.deleteTask(saved.id)
      expect(store.tasks()).toEqual([])
      expect(() => checkTask({ ...task, export: { ...task.export, file: 'relative.csv' } })).toThrow(/다시 골라/)
      expect(() => checkTask({ ...task, export: { ...task.export, file: path.join(dir, 'x.exe') } })).toThrow(/다시 골라/)
      expect(() => checkTask({ kind: 'nope' })).toThrow()
      const cmp = checkTask({ name: '', kind: 'compare', compare: { srcConn: 'a', src: { db: 'd', schema: 's', table: 't' }, dstConn: 'b', dst: { db: 'd', schema: 's', table: 't' }, key: ['id'], apply: { insert: true } } })
      expect(cmp).toMatchObject({ name: 'compare', compare: { apply: { insert: true, update: false, delete: false } } })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
