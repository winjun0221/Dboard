// 4-2단계 실제 서버 시험 (npm run test:db): SSH 에이전트·키 파일 로그인 · MySQL 메타데이터 잠금 · 새 개체 종류(타입·도메인·확장·시노님·DB 링크)
// · 구체화 뷰 · 파티션 · 테이블스페이스 · 시험 데이터(PostgreSQL) · 쿼리 빌더 SQL(PostgreSQL)
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { AgentProtocol, utils, type AgentInboundRequest } from 'ssh2'
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import type { Session } from '../src/main/drivers/base'
import { insertFake } from '../src/main/fakedata'
import { dropExtraSql } from '../src/shared/alter'
import { guessGen, type FakeSpec } from '../src/shared/fakedata'
import { buildQuery, emptyModel } from '../src/shared/querybuilder'
import type { DriverKind } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const rand = () => Math.random().toString(36).slice(2, 8)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!ON)('ssh agent and key file login', () => {
  it('agent (fake agent on a pipe/socket) and private key file', async () => {
    const keys = utils.generateKeyPairSync('ed25519', { comment: 'dboard-test' })
    const parsed = utils.parseKey(keys.private)
    if (parsed instanceof Error) throw parsed
    const key = Array.isArray(parsed) ? parsed[0] : parsed
    // 시험 SSH 서버(sshd)의 dboard 사용자에게 공개 키 등록
    execFileSync('docker', ['compose', '-f', 'test/docker-compose.yml', 'exec', '-T', 'sshd', 'sh', '-c', 'mkdir -p /home/dboard/.ssh && cat > /home/dboard/.ssh/authorized_keys && chown -R dboard /home/dboard/.ssh && chmod 700 /home/dboard/.ssh && chmod 600 /home/dboard/.ssh/authorized_keys'], { input: keys.public + '\n' })
    // 가짜 SSH 에이전트: 그 키 하나를 들고 서명해 준다
    const where = process.platform === 'win32' ? `\\\\.\\pipe\\dboard-agent-${rand()}` : path.join(os.tmpdir(), `dboard-agent-${rand()}.sock`)
    const agent = net.createServer((sock) => {
      const proto = new AgentProtocol(false)
      proto.on('identities', (req: AgentInboundRequest) => proto.getIdentitiesReply(req, [key]))
      proto.on('sign', (req: AgentInboundRequest, _pub: unknown, data: Buffer) => proto.signReply(req, key.sign(data)))
      sock.pipe(proto).pipe(sock)
    })
    await new Promise<void>((r) => agent.listen(where, () => r()))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-key-'))
    const saved = process.env.DBOARD_SSH_AGENT
    const m = new Manager(memoryKeys())
    try {
      process.env.DBOARD_SSH_AGENT = where
      const viaAgent = config('postgres', { host: 'postgres', port: 5432, database: 'dboard_test', ssh: { enabled: true, host: '127.0.0.1', port: 22221, user: 'dboard', auth: 'agent', keyFile: '' } })
      await m.connect('a', resolved(viaAgent))
      expect((await (await m.editorSession('a', 'x', 'dboard_test', 'public')).query('SELECT 1')).rows[0][0]).toBe(1)
      const keyFile = path.join(dir, 'id_ed25519')
      fs.writeFileSync(keyFile, keys.private)
      const viaKey = config('postgres', { host: 'postgres', port: 5432, database: 'dboard_test', ssh: { enabled: true, host: '127.0.0.1', port: 22221, user: 'dboard', auth: 'key', keyFile } })
      await m.connect('k', resolved(viaKey))
      expect((await (await m.editorSession('k', 'x', 'dboard_test', 'public')).query('SELECT 2')).rows[0][0]).toBe(2)
      // 에이전트에 키가 없으면 알아듣게
      await m.disconnectAll()
      const empty = net.createServer((sock) => {
        const proto = new AgentProtocol(false)
        proto.on('identities', (req: AgentInboundRequest) => proto.getIdentitiesReply(req, []))
        sock.pipe(proto).pipe(sock)
      })
      const where2 = where + '-empty'
      await new Promise<void>((r) => empty.listen(where2, () => r()))
      process.env.DBOARD_SSH_AGENT = where2
      await expect(m.connect('e', resolved(viaAgent))).rejects.toThrow(/SSH 에이전트의 키로 로그인하지 못했어요/)
      empty.close()
    } finally {
      if (saved === undefined) delete process.env.DBOARD_SSH_AGENT
      else process.env.DBOARD_SSH_AGENT = saved
      await m.disconnectAll()
      agent.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!ON)('mysql metadata lock wait', () => {
  it('ALTER waiting for an open transaction shows as METADATA lock', async () => {
    const m = new Manager(memoryKeys())
    const tn = 'mdl_' + rand()
    try {
      await m.connect('my', resolved(config('mysql', { database: 'dboard_test' })))
      const admin = await m.editorSession('my', 'adm', 'dboard_test', '')
      await admin.exec(`CREATE TABLE ${tn} (id INT PRIMARY KEY)`)
      const a = await m.editorSession('my', 'a', 'dboard_test', '')
      const b = await m.editorSession('my', 'b', 'dboard_test', '')
      const aid = String((await a.query('SELECT CONNECTION_ID()')).rows[0][0])
      await a.setManualCommit(true)
      await a.runManaged(`SELECT * FROM ${tn}`, 10)
      const alter = b.exec(`ALTER TABLE ${tn} ADD COLUMN z INT`).catch((e: Error) => e)
      let found = false
      for (let i = 0; i < 40 && !found; i++) {
        await sleep(250)
        const list = await m.get('my').mod.locks!(await m.get('my').metaSession())
        found = list.some((x) => x.lock.startsWith('METADATA') && x.blocking === aid && x.object.endsWith(tn))
      }
      expect(found).toBe(true)
      await a.endTransaction(false)
      expect(await alter).not.toBeInstanceOf(Error)
      await admin.exec(`DROP TABLE ${tn}`)
    } finally {
      await m.disconnectAll()
    }
  }, 60_000)
})

/** 개체 원본 → 지우기 → 원본으로 다시 만들기 → 다시 보이는지 */
async function roundTrip(m: Manager, id: string, s: Session, db: string, schema: string, kind: string, name: string) {
  const mod = m.get(id).mod
  const list = await mod.extras(s, db, schema)
  const x = list.find((e) => e.kind === kind && e.name.toLowerCase() === name.toLowerCase())
  expect(x, `${kind} ${name}`).toBeTruthy()
  const src = await mod.source(s, db, schema, x!.kind, x!.id)
  await s.exec(dropExtraSql(mod.dialect, { db, schema }, x!))
  for (const st of src.split(/;\s*$/m).map((q) => q.replace(/^--.*$/gm, '').trim()).filter(Boolean)) await s.exec(mod.dialect === 'oracle' && /^CREATE OR REPLACE (TYPE|PACKAGE)/i.test(st) ? st.replace(/\n\/$/, '') : st)
  const again = await mod.extras(s, db, schema)
  expect(again.some((e) => e.kind === kind && e.name.toLowerCase() === name.toLowerCase())).toBe(true)
  return src
}

describe.skipIf(!ON)('explorer object kinds', () => {
  it('postgres: types, domain, extension, materialized view, partitions, tablespaces', async () => {
    const m = new Manager(memoryKeys())
    const sc = 'ok_' + rand()
    try {
      await m.connect('pg', resolved(config('postgres', { database: 'dboard_test' })))
      const s = await m.editorSession('pg', 'x', 'dboard_test', sc)
      await s.exec(`CREATE SCHEMA ${sc}`)
      await s.exec(`CREATE TYPE ${sc}.mood AS ENUM ('sad', 'ok', 'happy')`)
      await s.exec(`CREATE TYPE ${sc}.pair AS (a integer, b text)`)
      await s.exec(`CREATE TYPE ${sc}.span AS RANGE (SUBTYPE = numeric)`)
      await s.exec(`CREATE DOMAIN ${sc}.pos AS integer DEFAULT 1 NOT NULL CHECK (VALUE > 0)`)
      await s.exec(`CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA ${sc}`)
      expect(await roundTrip(m, 'pg', s, 'dboard_test', sc, 'type', 'mood')).toContain("AS ENUM ('sad', 'ok', 'happy')")
      expect(await roundTrip(m, 'pg', s, 'dboard_test', sc, 'type', 'pair')).toMatch(/AS \(a integer, b text\)/)
      expect(await roundTrip(m, 'pg', s, 'dboard_test', sc, 'type', 'span')).toContain('SUBTYPE = numeric')
      expect(await roundTrip(m, 'pg', s, 'dboard_test', sc, 'domain', 'pos')).toMatch(/DEFAULT 1 NOT NULL CONSTRAINT \S+ CHECK/)
      expect(await roundTrip(m, 'pg', s, 'dboard_test', sc, 'extension', 'citext')).toMatch(/CREATE EXTENSION IF NOT EXISTS "citext" WITH SCHEMA/)
      // 구체화 뷰
      await s.exec(`CREATE TABLE ${sc}.ev (id int, d date, v int) PARTITION BY RANGE (d)`)
      await s.exec(`CREATE TABLE ${sc}.ev_2024 PARTITION OF ${sc}.ev FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')`)
      await s.exec(`CREATE TABLE ${sc}.ev_2025 PARTITION OF ${sc}.ev FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')`)
      await s.exec(`INSERT INTO ${sc}.ev VALUES (1, '2024-05-01', 3), (2, '2025-05-01', 4)`)
      await s.exec(`CREATE MATERIALIZED VIEW ${sc}.mv AS SELECT count(*) AS n FROM ${sc}.ev`)
      const objs = await m.get('pg').mod.objects(s, 'dboard_test', sc, { showSystem: false })
      expect(objs.find((o) => o.name === 'mv')).toMatchObject({ kind: 'view', materialized: true })
      expect(objs.some((o) => o.name === 'ev_2024')).toBe(false)
      await s.exec(`REFRESH MATERIALIZED VIEW "${sc}"."mv"`)
      const parts = await m.get('pg').mod.partitions!(s, { db: 'dboard_test', schema: sc, table: 'ev' })
      expect(parts.method).toBe('RANGE (d)')
      expect(parts.parts.map((p) => p.name)).toEqual(['ev_2024', 'ev_2025'])
      expect(parts.parts[0].bound).toBe("FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')")
      expect((await m.get('pg').mod.partitions!(s, { db: 'dboard_test', schema: sc, table: 'mv' })).parts).toEqual([])
      const ts = await m.get('pg').mod.tablespaces!(s)
      expect(ts.map((x) => x.name)).toEqual(expect.arrayContaining(['pg_default', 'pg_global']))
      expect(ts.find((x) => x.name === 'pg_default')!.size).toBeGreaterThan(0)
    } finally {
      const s = await m.editorSession('pg', 'x', 'dboard_test', 'public').catch(() => null)
      await s?.exec(`DROP SCHEMA ${sc} CASCADE`).catch(() => undefined)
      await m.disconnectAll()
    }
  }, 60_000)

  it('oracle: type, synonym, db link, materialized view, partitions, tablespaces', async () => {
    const m = new Manager(memoryKeys())
    const id = rand().toUpperCase()
    const S = 'SYSTEM'
    try {
      await m.connect('ora', resolved(config('oracle')))
      const s = await m.editorSession('ora', 'x', 'FREEPDB1', S)
      await s.exec(`CREATE TYPE PT_${id} AS OBJECT (x NUMBER, y NUMBER)`)
      await s.exec(`CREATE TABLE T_${id} (id NUMBER PRIMARY KEY, d DATE)`)
      await s.exec(`CREATE SYNONYM SY_${id} FOR ${S}.T_${id}`)
      await s.exec(`CREATE DATABASE LINK DL_${id} USING 'FREEPDB1'`)
      expect(await roundTrip(m, 'ora', s, 'FREEPDB1', S, 'type', `PT_${id}`)).toMatch(/CREATE OR REPLACE TYPE "SYSTEM"\."PT_\w+"\s+AS OBJECT/)
      expect(await roundTrip(m, 'ora', s, 'FREEPDB1', S, 'synonym', `SY_${id}`)).toBe(`CREATE OR REPLACE SYNONYM "SYSTEM"."SY_${id}" FOR "SYSTEM"."T_${id}";`)
      const ex = await m.get('ora').mod.extras(s, 'FREEPDB1', S)
      const dl = ex.find((e) => e.kind === 'dblink' && e.name.startsWith(`DL_${id}`))!
      expect(await m.get('ora').mod.source(s, 'FREEPDB1', S, 'dblink', dl.id)).toContain(`USING 'FREEPDB1'`)
      await s.exec(dropExtraSql('oracle', { db: 'FREEPDB1', schema: S }, dl))
      await s.exec(`CREATE MATERIALIZED VIEW MV_${id} AS SELECT COUNT(*) N FROM T_${id}`)
      const objs = await m.get('ora').mod.objects(s, 'FREEPDB1', S, { showSystem: false })
      expect(objs.find((o) => o.name === `MV_${id}`)).toMatchObject({ kind: 'view', materialized: true })
      expect(objs.some((o) => o.name === `MV_${id}` && o.kind === 'table')).toBe(false)
      await s.exec(`BEGIN DBMS_MVIEW.REFRESH('${S}.MV_${id}'); END;`)
      // 파티션 (이 판에서 안 되면 건너뜀)
      const partOk = await s.exec(`CREATE TABLE PA_${id} (id NUMBER, d DATE) PARTITION BY RANGE (d) (PARTITION p2024 VALUES LESS THAN (DATE '2025-01-01'), PARTITION pmax VALUES LESS THAN (MAXVALUE))`).then(() => true, () => false)
      if (partOk) {
        const p = await m.get('ora').mod.partitions!(s, { db: 'FREEPDB1', schema: S, table: `PA_${id}` })
        expect(p.method).toBe('RANGE (D)')
        expect(p.parts.map((x) => x.name)).toEqual(['P2024', 'PMAX'])
        expect(p.parts[1].bound).toBe('MAXVALUE')
      }
      expect((await m.get('ora').mod.tablespaces!(s)).map((x) => x.name)).toEqual(expect.arrayContaining(['SYSTEM']))
    } finally {
      const s = await m.editorSession('ora', 'x', 'FREEPDB1', S).catch(() => null)
      for (const q of [`DROP MATERIALIZED VIEW MV_${id}`, `DROP SYNONYM SY_${id}`, `DROP TABLE PA_${id} PURGE`, `DROP TABLE T_${id} PURGE`, `DROP TYPE PT_${id}`, `DROP DATABASE LINK DL_${id}`]) await s?.exec(q).catch(() => undefined)
      await m.disconnectAll()
    }
  }, 120_000)

  it('sql server: synonym, alias type, partitions', async () => {
    const m = new Manager(memoryKeys())
    const id = rand()
    try {
      await m.connect('ms', resolved(config('mssql')))
      const s = await m.editorSession('ms', 'x', 'master', 'dbo')
      await s.exec(`CREATE TABLE t_${id} (id INT PRIMARY KEY)`)
      await s.exec(`CREATE SYNONYM sy_${id} FOR dbo.t_${id}`)
      await s.exec(`CREATE TYPE ty_${id} FROM NVARCHAR(20) NOT NULL`)
      expect(await roundTrip(m, 'ms', s, 'master', 'dbo', 'synonym', `sy_${id}`)).toBe(`CREATE SYNONYM [dbo].[sy_${id}] FOR [dbo].[t_${id}];`)
      expect(await roundTrip(m, 'ms', s, 'master', 'dbo', 'type', `ty_${id}`)).toBe(`CREATE TYPE [dbo].[ty_${id}] FROM nvarchar(20) NOT NULL;`)
      await s.exec(`CREATE PARTITION FUNCTION pf_${id} (INT) AS RANGE LEFT FOR VALUES (100, 200)`)
      await s.exec(`CREATE PARTITION SCHEME ps_${id} AS PARTITION pf_${id} ALL TO ([PRIMARY])`)
      await s.exec(`CREATE TABLE p_${id} (id INT NOT NULL, v INT) ON ps_${id} (id)`)
      await s.exec(`INSERT INTO p_${id} VALUES (1, 1), (150, 2), (500, 3)`)
      const p = await m.get('ms').mod.partitions!(s, { db: 'master', schema: 'dbo', table: `p_${id}` })
      expect(p.parts.map((x) => [x.bound, x.rows])).toEqual([['<= 100', 1], ['<= 200', 1], ['', 1]])
      expect((await m.get('ms').mod.partitions!(s, { db: 'master', schema: 'dbo', table: `t_${id}` })).parts).toEqual([])
    } finally {
      const s = await m.editorSession('ms', 'x', 'master', 'dbo').catch(() => null)
      for (const q of [`DROP TABLE p_${id}`, `DROP PARTITION SCHEME ps_${id}`, `DROP PARTITION FUNCTION pf_${id}`, `DROP SYNONYM sy_${id}`, `DROP TYPE ty_${id}`, `DROP TABLE t_${id}`]) await s?.exec(q).catch(() => undefined)
      await m.disconnectAll()
    }
  }, 60_000)

  for (const kind of ['mysql', 'mariadb'] as DriverKind[]) {
    it(`${kind}: partitions`, async () => {
      const m = new Manager(memoryKeys())
      const tn = 'pt_' + rand()
      try {
        await m.connect(kind, resolved(config(kind, { database: 'dboard_test' })))
        const s = await m.editorSession(kind, 'x', 'dboard_test', '')
        await s.exec(`CREATE TABLE ${tn} (id INT NOT NULL, y INT NOT NULL) PARTITION BY RANGE (y) (PARTITION p0 VALUES LESS THAN (2024), PARTITION p1 VALUES LESS THAN MAXVALUE)`)
        const p = await m.get(kind).mod.partitions!(s, { db: 'dboard_test', schema: '', table: tn })
        expect(p.method).toBe('RANGE (`y`)')
        expect(p.parts.map((x) => [x.name, x.bound])).toEqual([['p0', 'LESS THAN (2024)'], ['p1', 'LESS THAN (MAXVALUE)']])
        await s.exec(`DROP TABLE ${tn}`)
      } finally {
        await m.disconnectAll()
      }
    })
  }
})

describe.skipIf(!ON)('test data and query builder on postgres', () => {
  it('fills parent and child tables, then a builder query runs', async () => {
    const m = new Manager(memoryKeys())
    const sc = 'fk_' + rand()
    try {
      await m.connect('pg', resolved(config('postgres', { database: 'dboard_test' })))
      const s = await m.editorSession('pg', 'x', 'dboard_test', sc)
      await s.exec(`CREATE SCHEMA ${sc}`)
      await s.exec(`CREATE TABLE ${sc}.customers (id SERIAL PRIMARY KEY, name VARCHAR(40) NOT NULL, email VARCHAR(80) UNIQUE, joined DATE, vip BOOLEAN, score NUMERIC(6,2))`)
      await s.exec(`CREATE TABLE ${sc}.orders (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, customer_id INT NOT NULL REFERENCES ${sc}.customers(id), total NUMERIC(10,2) NOT NULL, ordered TIMESTAMP)`)
      const mod = m.get('pg').mod
      const plan = async (table: string, rows: number): Promise<FakeSpec> => {
        const ref = { db: 'dboard_test', schema: sc, table }
        const d = await mod.design(s, ref)
        const fks = new Set((await mod.foreignKeys(s, ref)).flatMap((f) => f.columns))
        const uq = new Set(d.indexes.filter((ix) => ix.unique && ix.columns.length === 1).map((ix) => ix.columns[0]))
        return { rows, seed: 5, locale: 'en', columns: d.columns.map((c) => guessGen('postgres', c, { fk: fks.has(c.name), unique: uq.has(c.name), pk: d.primaryKey.length === 1 && d.primaryKey[0] === c.name })) }
      }
      const cp = await plan('customers', 300)
      expect(cp.columns.find((c) => c.column === 'id')!.kind).toBe('skip')
      expect(await insertFake(mod, s, { db: 'dboard_test', schema: sc, table: 'customers' }, cp, () => false)).toBe(300)
      expect(await insertFake(mod, s, { db: 'dboard_test', schema: sc, table: 'orders' }, await plan('orders', 1000), () => false)).toBe(1000)
      const c = (await s.query(`SELECT COUNT(*), COUNT(DISTINCT email), COUNT(*) FILTER (WHERE vip IS NOT NULL) FROM ${sc}.customers`)).rows[0]
      expect(c.map(Number)).toEqual([300, 300, 300])
      expect(Number((await s.query(`SELECT COUNT(*) FROM ${sc}.orders o LEFT JOIN ${sc}.customers c ON c.id = o.customer_id WHERE c.id IS NULL`)).rows[0][0])).toBe(0)
      const q = buildQuery('postgres', {
        ...emptyModel(),
        tables: [{ alias: 'c', ref: { db: 'dboard_test', schema: sc, table: 'customers' }, x: 0, y: 0 }, { alias: 'o', ref: { db: 'dboard_test', schema: sc, table: 'orders' }, x: 0, y: 0 }],
        joins: [{ type: 'INNER', left: 'c', leftCol: 'id', right: 'o', rightCol: 'customer_id' }],
        columns: [{ alias: 'c', column: 'vip', agg: '', as: '', sort: 'ASC' }, { alias: 'o', column: '*', agg: 'COUNT', as: 'n', sort: '' }],
        limit: 5,
      })
      const r = await s.query(q)
      expect(r.rows.reduce((sum, x) => sum + Number(x[1]), 0)).toBe(1000)
    } finally {
      const s = await m.editorSession('pg', 'x', 'dboard_test', 'public').catch(() => null)
      await s?.exec(`DROP SCHEMA ${sc} CASCADE`).catch(() => undefined)
      await m.disconnectAll()
    }
  }, 60_000)
})
