// 4-1단계 실제 서버 시험 (npm run test:db): 여러 단계 SSH · 프록시 · 끊긴 연결 다시 잇기 · 잠금 대기 · 유지 보수 · 데이터 비교 · SSL 클라이언트 인증서
import { dialectOf } from '../src/shared/types'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { applyDiff, compareData } from '../src/main/datacompare'
import type { Session } from '../src/main/drivers/base'
import { maintenanceOps, maintenanceSql } from '../src/shared/maintenance'
import type { DriverKind, SshJump } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'
import { startProxy, type TestProxy } from './testproxy'

const ON = process.env.DBOARD_TEST_DBS === '1'
const rand = () => Math.random().toString(36).slice(2, 8)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const bastion = { enabled: true, host: '127.0.0.1', port: 22221, user: 'dboard', auth: 'password' as const, keyFile: '' }
const inner: SshJump = { id: 'j1', host: 'sshd', port: 22, user: 'dboard', auth: 'password', keyFile: '' }
const pgBehindSsh = (over = {}) => config('postgres', { host: 'postgres', port: 5432, database: 'dboard_test', ...over })

describe.skipIf(!ON)('ssh chain & proxy', () => {
  let socks: TestProxy
  let http: TestProxy
  beforeAll(async () => {
    socks = await startProxy('socks5', { user: 'pu', password: 'pp' })
    http = await startProxy('http', { user: 'hu', password: 'hp' })
  })
  afterAll(async () => {
    await socks.close()
    await http.close()
  })

  it('two hops: PC → sshd → sshd2 → postgres (each host key remembered, errors name the hop)', async () => {
    const keys = memoryKeys()
    const m = new Manager(keys)
    try {
      // 마지막 SSH 서버 = sshd2 (밖으로 안 열림), 경유 서버 1 = sshd(127.0.0.1:22221)
      const ssh = { ...bastion, host: 'sshd2', port: 22, jumps: [{ ...inner, host: '127.0.0.1', port: 22221 }] }
      const c = pgBehindSsh({ ssh })
      const r = resolved(c, { sshPassword: 'dboard_test', jumpSecrets: [{ password: 'dboard_test', passphrase: '' }] })
      const live = await m.connect('two', r)
      expect(live.newHostKey).toMatch(/^127\.0\.0\.1:22221 SHA256:\S+, sshd2:22 SHA256:\S+$/)
      expect([...keys.map.keys()].sort()).toEqual(['127.0.0.1:22221', 'sshd2:22'])
      const s = await m.editorSession('two', 'tab', 'dboard_test', 'public')
      expect((await s.query('SELECT 1 + 1')).rows[0][0]).toBe(2)
      await m.disconnect('two')
      // 두 번째 서버 비밀번호가 틀리면 그 서버 이름으로
      await expect(m.connect('two', resolved(c, { sshPassword: 'wrong', jumpSecrets: [{ password: 'dboard_test', passphrase: '' }] }))).rejects.toThrow(/SSH 연결 실패 \(sshd2:22\)/)
      // 첫 서버에서 다음 서버로 못 가면
      const bad = pgBehindSsh({ ssh: { ...ssh, host: 'no-such-host' } })
      await expect(m.connect('bad', resolved(bad, { sshPassword: 'dboard_test', jumpSecrets: [{ password: 'dboard_test', passphrase: '' }] }))).rejects.toThrow(/127\.0\.0\.1:22221에서 no-such-host:22로 가지 못했어요/)
      // DB 주소가 틀리면 드라이버의 "끊김" 대신 SSH 서버가 준 이유
      const noDb = pgBehindSsh({ host: 'no-such-db', ssh: bastion })
      await expect(m.connect('nodb', resolved(noDb, { sshPassword: 'dboard_test' }))).rejects.toThrow(/DB\(no-such-db:5432\)로 가지 못했어요/)
    } finally {
      await m.disconnectAll()
    }
  })

  it('ssh through a SOCKS5 proxy; proxy only (HTTP) to postgres and clickhouse', async () => {
    const m = new Manager(memoryKeys())
    try {
      const viaSocks = pgBehindSsh({ ssh: bastion, proxy: { type: 'socks5', host: '127.0.0.1', port: socks.port, user: 'pu' } })
      await m.connect('s', resolved(viaSocks, { sshPassword: 'dboard_test', proxyPassword: 'pp' }))
      expect((await (await m.editorSession('s', 'x', 'dboard_test', 'public')).query('SELECT 7')).rows[0][0]).toBe(7)
      const before = http.connections
      const pg = config('postgres', { database: 'dboard_test', proxy: { type: 'http', host: '127.0.0.1', port: http.port, user: 'hu' } })
      await m.connect('h', resolved(pg, { proxyPassword: 'hp' }))
      expect((await (await m.editorSession('h', 'x', 'dboard_test', 'public')).query('SELECT 8')).rows[0][0]).toBe(8)
      const ch = config('clickhouse', { proxy: { type: 'http', host: '127.0.0.1', port: http.port, user: 'hu' } })
      await m.connect('ch', resolved(ch, { proxyPassword: 'hp' }))
      expect(String((await (await m.editorSession('ch', 'x', 'dboard_test', '')).query('SELECT 9')).rows[0][0])).toBe('9')
      expect(http.connections).toBeGreaterThan(before)
      // 프록시 비밀번호가 틀리면 그 이유가 그대로
      await expect(m.connect('bad', resolved(pg, { proxyPassword: 'nope' }))).rejects.toThrow(/프록시 로그인 실패/)
    } finally {
      await m.disconnectAll()
    }
  })

  it('reconnects after the network drops (tunnel too); manual commit loss is reported once', async () => {
    const p = await startProxy('socks5')
    const m = new Manager(memoryKeys())
    try {
      // 1) 프록시만: 연결이 끊기면 다음에 쓸 때 새로 연다
      const pg = config('postgres', { database: 'dboard_test', keepAlive: 30, proxy: { type: 'socks5', host: '127.0.0.1', port: p.port, user: '' } })
      await m.connect('p', resolved(pg))
      const s1 = await m.editorSession('p', 'e', 'dboard_test', 'public')
      const pid1 = Number((await s1.query('SELECT pg_backend_pid()')).rows[0][0])
      p.dropAll()
      await sleep(300)
      const s2 = await m.editorSession('p', 'e', 'dboard_test', 'public')
      expect(s2).not.toBe(s1)
      expect(Number((await s2.query('SELECT pg_backend_pid()')).rows[0][0])).not.toBe(pid1)
      // 시스템 표 연결도
      expect((await (await m.get('p').metaSession()).query('SELECT 1')).rows[0][0]).toBe(1)

      // 2) 수동 커밋 중에 끊기면: 한 번 알리고, 다음에는 새로 연결
      await s2.setManualCommit(true)
      await s2.runManaged('SELECT 1', 10)
      p.dropAll()
      await sleep(300)
      await expect(m.editorSession('p', 'e', 'dboard_test', 'public')).rejects.toThrow(/커밋하지 않은 작업이 사라졌어요/)
      expect((await (await m.editorSession('p', 'e', 'dboard_test', 'public')).query('SELECT 2')).rows[0][0]).toBe(2)

      // 3) SSH 터널: 프록시가 끊으면 SSH도 끊긴다 → 터널부터 새로
      const viaSsh = pgBehindSsh({ ssh: bastion, proxy: { type: 'socks5', host: '127.0.0.1', port: p.port, user: '' } })
      await m.connect('t', resolved(viaSsh, { sshPassword: 'dboard_test' }))
      const t1 = await m.editorSession('t', 'e', 'dboard_test', 'public')
      expect((await t1.query('SELECT 3')).rows[0][0]).toBe(3)
      p.dropAll()
      await sleep(500)
      expect(t1.dead).toBe(true)
      const t2 = await m.editorSession('t', 'e', 'dboard_test', 'public')
      expect((await t2.query('SELECT 4')).rows[0][0]).toBe(4)
    } finally {
      await m.disconnectAll()
      await p.close()
    }
  })
})

// ───────── 잠금 대기 · 유지 보수 ─────────

const SERVERS: DriverKind[] = ['postgres', 'mysql', 'mariadb', 'mssql', 'oracle']
const OWN_ID: Record<string, string> = {
  postgres: 'SELECT pg_backend_pid()',
  mysql: 'SELECT CONNECTION_ID()',
  mssql: 'SELECT @@SPID',
  oracle: "SELECT SYS_CONTEXT('USERENV', 'SID') FROM dual",
}

/** 시험 DB·스키마 (Oracle은 system 스키마, 나머지는 dboard_test) */
const place = (k: DriverKind) => {
  if (k === 'oracle') return { db: 'FREEPDB1', schema: 'SYSTEM' }
  if (k === 'mssql') return { db: 'master', schema: 'dbo' }
  return { db: 'dboard_test', schema: k === 'postgres' ? 'public' : '' }
}

describe.skipIf(!ON)('lock waits & maintenance', () => {
  for (const kind of SERVERS) {
    it(kind, async () => {
      const m = new Manager(memoryKeys())
      const d = dialectOf(kind)
      const table = (d === 'oracle' ? 'LK_' : 'lk_') + rand().toUpperCase()
      const name = d === 'oracle' ? table.toUpperCase() : table
      const { db, schema } = place(kind)
      const q = (n: string) => (d === 'mysql' ? '`' + n + '`' : d === 'mssql' ? `[${n}]` : `"${n}"`)
      let admin: Session | null = null
      try {
        await m.connect(kind, resolved(config(kind, d === 'postgres' || d === 'mysql' ? { database: 'dboard_test' } : {})))
        admin = await m.editorSession(kind, 'admin', db, schema)
        await admin.exec(`CREATE TABLE ${q(name)} (id INT PRIMARY KEY, v VARCHAR(20))`)
        await admin.exec(`INSERT INTO ${q(name)} (id, v) VALUES (1, 'a')`)
        if (d === 'oracle') await admin.exec('COMMIT').catch(() => undefined)
        const a = await m.editorSession(kind, 'lock-a', db, schema)
        const b = await m.editorSession(kind, 'lock-b', db, schema)
        const aid = String((await a.query(OWN_ID[d])).rows[0][0])
        await a.setManualCommit(true)
        await b.setManualCommit(true)
        await a.runManaged(`UPDATE ${q(name)} SET v = 'A' WHERE id = 1`, 10)
        const waiting = b.runManaged(`UPDATE ${q(name)} SET v = 'B' WHERE id = 1`, 10).catch((e: Error) => e)
        const mod = m.get(kind).mod
        let found = false
        for (let i = 0; i < 40 && !found; i++) {
          await sleep(250)
          const list = await mod.locks!(await m.get(kind).metaSession())
          found = list.some((x) => (d === 'oracle' ? x.blocking.startsWith(aid + ',') : x.blocking === aid) && x.waiting !== x.blocking)
        }
        expect(found).toBe(true)
        await a.endTransaction(false)
        const r = await waiting
        expect(r).not.toBeInstanceOf(Error)
        await b.endTransaction(false)
        await m.closeEditor('lock-a')
        await m.closeEditor('lock-b')
        // 유지 보수: 모든 작업이 실행된다 (검사는 결과 표를 준다)
        const ref = { db, schema: d === 'mysql' ? '' : schema, table: name }
        for (const op of maintenanceOps(d)) {
          for (const sql of maintenanceSql(d, ref, op.id)) await admin.run(sql, 100)
        }
      } finally {
        if (admin) await admin.exec(`DROP TABLE ${q(name)}`).catch(() => undefined)
        await m.disconnectAll()
      }
    }, 60_000)
  }

  it('clickhouse maintenance', async () => {
    const m = new Manager(memoryKeys())
    const name = 'mt_' + rand()
    try {
      await m.connect('ch', resolved(config('clickhouse')))
      const s = await m.editorSession('ch', 'x', 'dboard_test', '')
      await s.exec(`CREATE TABLE ${name} (id UInt32, v String) ENGINE = MergeTree ORDER BY id`)
      await s.exec(`INSERT INTO ${name} VALUES (1, 'a')`)
      await s.exec(`INSERT INTO ${name} VALUES (2, 'b')`)
      for (const op of maintenanceOps('clickhouse')) for (const sql of maintenanceSql('clickhouse', { db: 'dboard_test', schema: '', table: name }, op.id)) await s.run(sql, 100)
      await s.exec(`DROP TABLE ${name}`)
    } finally {
      await m.disconnectAll()
    }
  })
})

// ───────── 데이터 비교 (PostgreSQL → 다른 DB) ─────────

const CREATE: Record<string, (n: string) => string> = {
  postgres: (n) => `CREATE TABLE ${n} (id INT PRIMARY KEY, name VARCHAR(50), price NUMERIC(10,2), made TIMESTAMP, flag BOOLEAN)`,
  mysql: (n) => `CREATE TABLE ${n} (id INT PRIMARY KEY, name VARCHAR(50), price DECIMAL(10,2), made DATETIME(3), flag TINYINT(1))`,
  mssql: (n) => `CREATE TABLE ${n} (id INT PRIMARY KEY, name NVARCHAR(50), price DECIMAL(10,2), made DATETIME2, flag BIT)`,
  // Oracle은 참거짓 열 없이 (PostgreSQL의 flag는 비교하지 않는 열로)
  oracle: (n) => `CREATE TABLE ${n} (ID NUMBER(10) PRIMARY KEY, NAME VARCHAR2(50), PRICE NUMBER(10,2), MADE TIMESTAMP)`,
}

describe.skipIf(!ON)('data compare across servers', () => {
  for (const kind of ['mysql', 'mssql', 'oracle'] as const) {
    it(`postgres → ${kind}`, async () => {
      const m = new Manager(memoryKeys())
      const n = 'dc_' + rand()
      const tn = kind === 'oracle' ? n.toUpperCase() : n
      const { db, schema } = place(kind)
      let ds: Session | null = null
      let ps: Session | null = null
      try {
        await m.connect('pg', resolved(config('postgres', { database: 'dboard_test' })))
        await m.connect(kind, resolved(config(kind, kind === 'mysql' ? { database: 'dboard_test' } : {})))
        ps = await m.editorSession('pg', 'dc-src', 'dboard_test', 'public')
        ds = await m.editorSession(kind, 'dc', db, schema)
        await ps.exec(CREATE.postgres(n))
        await ds.exec(CREATE[kind](tn))
        await ps.exec(`INSERT INTO ${n} VALUES (1, '사과', 1.5, '2024-01-01 10:00:00', true), (2, '배', 2.25, '2024-02-03 04:05:06.5', false), (3, '감', NULL, NULL, NULL)`)
        // 1: 같음 (표기만 다름) · 2: 값 다름 · 4: 대상에만 · 3: 원본에만
        const VALUES: Record<typeof kind, string[]> = {
          mysql: ["1, '사과', 1.50, '2024-01-01 10:00:00', 1", "2, '배?', 2.25, '2024-02-03 04:05:06.5', 0", "4, '귤', 9, NULL, NULL"],
          mssql: ["1, N'사과', 1.50, '2024-01-01T10:00:00', 1", "2, N'배?', 2.25, '2024-02-03 04:05:06.5', 0", "4, N'귤', 9, NULL, NULL"],
          oracle: ["1, '사과', 1.50, TIMESTAMP '2024-01-01 10:00:00'", "2, '배?', 2.25, TIMESTAMP '2024-02-03 04:05:06.5'", "4, '귤', 9, NULL"],
        }
        for (const v of VALUES[kind]) await ds.exec(`INSERT INTO ${tn} VALUES (${v})`)
        if (kind === 'oracle') await ds.exec('COMMIT')
        const src = { mod: m.get('pg').mod, s: ps, ref: { db: 'dboard_test', schema: 'public', table: n } }
        const dst = { mod: m.get(kind).mod, s: ds, ref: { db, schema: kind === 'mysql' ? '' : schema, table: tn } }
        const first = await compareData(src, dst, { key: [], columns: [], sample: 10 }, () => false)
        expect(first.result).toMatchObject({ same: 1, inserts: 1, updates: 1, deletes: 1 })
        expect(first.result.sample.find((x) => x.kind === 'update')!.changed).toEqual([1])
        if (kind === 'oracle') expect(first.result.ignored.source).toEqual(['flag'])
        await applyDiff(first.diff, ds, { insert: true, update: true, delete: true }, () => false)
        const again = await compareData(src, dst, { key: [], columns: [], sample: 10 }, () => false)
        expect(again.result).toMatchObject({ same: 3, inserts: 0, updates: 0, deletes: 0 })
      } finally {
        await ps?.exec(`DROP TABLE ${n}`).catch(() => undefined)
        await ds?.exec(`DROP TABLE ${tn}`).catch(() => undefined)
        await m.disconnectAll()
      }
    }, 60_000)
  }
})

// ───────── SSL 클라이언트 인증서 (MySQL이 스스로 만든 CA·클라이언트 인증서) ─────────

describe.skipIf(!ON)('ssl certificate files', () => {
  it('mysql: REQUIRE X509 user logs in only with the client certificate', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-ssl-'))
    const m = new Manager(memoryKeys())
    const user = 'x509_' + rand()
    try {
      for (const f of ['ca.pem', 'client-cert.pem', 'client-key.pem']) {
        execFileSync('docker', ['compose', '-f', 'test/docker-compose.yml', 'cp', `mysql:/var/lib/mysql/${f}`, path.join(dir, f)])
      }
      await m.connect('root', resolved(config('mysql', { database: 'dboard_test' })))
      const root = await m.get('root').metaSession()
      await root.exec(`CREATE USER '${user}'@'%' IDENTIFIED BY 'pw_${user}' REQUIRE X509`)
      await root.exec(`GRANT SELECT ON dboard_test.* TO '${user}'@'%'`)
      const files = { ca: path.join(dir, 'ca.pem'), cert: path.join(dir, 'client-cert.pem'), key: path.join(dir, 'client-key.pem'), wallet: '' }
      const c = config('mysql', { id: 'x', user, database: 'dboard_test', ssl: 'verify', sslFiles: files })
      const live = await m.connect('x', resolved(c, { password: 'pw_' + user }))
      expect(String((await (await live.metaSession()).query('SELECT CURRENT_USER()')).rows[0][0])).toContain(user)
      // 인증서 없이는 거부
      const noCert = config('mysql', { id: 'y', user, database: 'dboard_test', ssl: 'require', sslFiles: { ...files, cert: '', key: '' } })
      await expect(m.connect('y', resolved(noCert, { password: 'pw_' + user }))).rejects.toThrow(/Access denied/i)
      // 다른 CA로 확인하면 거부 (자기 서명한 키를 CA로)
      const wrongCa = config('mysql', { id: 'z', user, database: 'dboard_test', ssl: 'verify', sslFiles: { ...files, ca: path.join(dir, 'client-cert.pem') } })
      await expect(m.connect('z', resolved(wrongCa, { password: 'pw_' + user }))).rejects.toThrow()
      // 파일이 없으면
      await expect(m.connect('w', resolved(config('mysql', { id: 'w', ssl: 'verify', sslFiles: { ...files, ca: path.join(dir, 'none.pem') } })))).rejects.toThrow(/SSL 인증서 파일을 읽지 못했어요/)
      await root.exec(`DROP USER '${user}'@'%'`)
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

