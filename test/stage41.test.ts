// 4-1단계 (서버 없이): 프록시(SOCKS5·HTTP) · 터널 오류 알림 · 내보내기(HTML·XML·TXT) · 비밀 값 이름
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { textWidth, writeExport } from '../src/main/export'
import { proxyConnect } from '../src/main/proxy'
import { startProxy, type TestProxy } from './testproxy'
import { openProxyForward } from '../src/main/tunnel'
import { Store } from '../src/main/store'
import { checkConfig, checkSecrets } from '../src/main/guard'
import { isConnectionLost } from '../src/main/drivers/base'
import { isSecretName, newConnection, type Cell, type CsvWriteOptions, type ProxyConfig } from '../src/shared/types'
import { Manager } from '../src/main/conn'
import { applyDiff, compareData, diffSql } from '../src/main/datacompare'
import { maintenanceOps, maintenanceSql } from '../src/shared/maintenance'
import { duckCatalog } from '../src/shared/features'
import { config, memoryKeys, resolved } from './exercise'

// 받은 것을 그대로 돌려주는 서버 (프록시 너머 목적지)
let echo: net.Server
let echoPort = 0
beforeAll(async () => {
  echo = net.createServer((s) => {
    s.on('error', () => undefined)
    s.pipe(s)
  })
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()))
  echoPort = (echo.address() as net.AddressInfo).port
})
afterAll(() => new Promise<void>((r) => echo.close(() => r())))

const roundTrip = (sock: net.Socket, text: string) => new Promise<string>((resolve, reject) => {
  sock.once('data', (d) => resolve(d.toString()))
  sock.once('error', reject)
  sock.write(text)
})

describe('proxy', () => {
  const proxies: TestProxy[] = []
  afterEach(async () => {
    await Promise.all(proxies.splice(0).map((p) => p.close()))
  })
  const cfg = (type: ProxyConfig['type'], port: number, user = ''): ProxyConfig => ({ type, host: '127.0.0.1', port, user })

  for (const type of ['socks5', 'http'] as const) {
    it(`${type}: no auth, host name and IP`, async () => {
      const p = await startProxy(type)
      proxies.push(p)
      for (const host of ['127.0.0.1', 'localhost']) {
        const s = await proxyConnect(cfg(type, p.port), '', host, echoPort)
        expect(await roundTrip(s, 'hello ' + host)).toBe('hello ' + host)
        s.destroy()
      }
    })

    it(`${type}: user and password`, async () => {
      const p = await startProxy(type, { user: 'kim', password: '비밀 pw' })
      proxies.push(p)
      const s = await proxyConnect(cfg(type, p.port, 'kim'), '비밀 pw', '127.0.0.1', echoPort)
      expect(await roundTrip(s, 'ok')).toBe('ok')
      s.destroy()
      await expect(proxyConnect(cfg(type, p.port, 'kim'), 'wrong', '127.0.0.1', echoPort)).rejects.toThrow(/프록시 로그인 실패/)
      if (type === 'socks5') await expect(proxyConnect(cfg(type, p.port), '', '127.0.0.1', echoPort)).rejects.toThrow(/로그인을 요구/)
    })

    it(`${type}: target refused → clear message`, async () => {
      const p = await startProxy(type)
      proxies.push(p)
      const dead = net.createServer()
      await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()))
      const port = (dead.address() as net.AddressInfo).port
      await new Promise<void>((r) => dead.close(() => r()))
      await expect(proxyConnect(cfg(type, p.port), '', '127.0.0.1', port)).rejects.toThrow(/프록시가 127\.0\.0\.1:\d+에 연결하지 못했어요/)
    })
  }

  it('proxy itself unreachable', async () => {
    await expect(proxyConnect(cfg('socks5', 1), '', '127.0.0.1', echoPort)).rejects.toThrow(/프록시 연결 실패/)
  })

  it('local forward port through proxy; dial errors are kept for the driver error', async () => {
    const p = await startProxy('socks5')
    proxies.push(p)
    const tn = await openProxyForward({ config: cfg('socks5', p.port), password: '' }, { host: '127.0.0.1', port: echoPort })
    try {
      const s = net.connect({ host: '127.0.0.1', port: tn.port })
      await new Promise((r) => s.once('connect', r))
      expect(await roundTrip(s, 'via forward')).toBe('via forward')
      s.destroy()
      expect(tn.takeError()).toBe('')
    } finally {
      tn.close()
    }
    // 목적지가 없으면: 로컬 포트는 받았다가 끊고, 이유는 takeError로
    const bad = await openProxyForward({ config: cfg('socks5', p.port), password: '' }, { host: '127.0.0.1', port: 1 })
    try {
      const s = net.connect({ host: '127.0.0.1', port: bad.port })
      await new Promise((r) => s.once('close', r))
      expect(bad.takeError()).toMatch(/연결하지 못했어요/)
      expect(bad.takeError()).toBe('')
    } finally {
      bad.close()
    }
    expect(bad.closed).toBe(true)
  })
})

describe('export html / xml / txt', () => {
  let dir = ''
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-s41-'))
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  const base: CsvWriteOptions = { format: 'csv', table: 'items', dialect: 'postgres', delimiter: ',', header: true, bom: false, nullText: '' }
  const cols = ['id', '이름', 'note']
  const rows: Cell[][] = [[1, '사과', '<b>&"x"</b>'], [22, '배', null], ['333', 'long\nline', { bin: '00ff', size: 2 }]]
  const run = (f: CsvWriteOptions['format'], o: Partial<CsvWriteOptions> = {}) => {
    const out = path.join(dir, 'out.' + f)
    return writeExport(out, { ...base, format: f, ...o }, async (onColumns, onRows) => {
      onColumns(cols)
      await onRows(rows.slice(0, 2))
      await onRows(rows.slice(2))
      return rows.length
    }).then((n) => ({ n, text: fs.readFileSync(out, 'utf8') }))
  }

  it('html: escaped table with header, null class, numbers right', async () => {
    const { n, text } = await run('html', { nullText: '(없음)' })
    expect(n).toBe(3)
    expect(text).toMatch(/^<!DOCTYPE html>/)
    expect(text).toContain('<title>items</title>')
    expect(text).toContain('<thead><tr><th>id</th><th>이름</th><th>note</th></tr></thead>')
    expect(text).toContain('<td>&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;</td>')
    expect(text).toContain('<td class="null">(없음)</td>')
    expect(text).toContain('<td class="num">22</td>')
    expect(text).toContain('<td>0x00FF</td>')
    expect(text.trimEnd()).toMatch(/<\/table>\s*<\/body>\s*<\/html>$/)
  })

  it('xml: value per column, null attribute, escaping', async () => {
    const { text } = await run('xml')
    expect(text).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<export table="items">/)
    expect(text).toContain('<value column="note">&lt;b&gt;&amp;"x"&lt;/b&gt;</value>')
    expect(text).toContain('<value column="note" null="true"/>')
    expect(text).toContain('<value column="이름">long\nline</value>')
    expect((text.match(/<row>/g) ?? []).length).toBe(3)
    expect(text.trimEnd().endsWith('</export>')).toBe(true)
  })

  it('txt: aligned columns (Korean = 2 cells), numbers right, newline marked', async () => {
    const { text } = await run('txt', { nullText: 'NULL' })
    const lines = text.trimEnd().split('\n')
    // 칸 폭은 첫 묶음(2행)에서: 뒤 묶음의 더 긴 값은 그 줄만 밀린다
    expect(lines[0]).toBe('id | 이름 | note')
    expect(lines[1]).toBe('---+------+------------')
    expect(lines[2]).toBe(' 1 | 사과 | <b>&"x"</b>')
    expect(lines[3]).toBe('22 | 배   | NULL')
    expect(lines[4]).toBe('333 | long↵line | 0x00FF')
    expect(textWidth('가a')).toBe(3)
  })
})

describe('connection settings', () => {
  it('checkConfig keeps jumps, proxy, ssl files, init sql and keep-alive (and fixes bad values)', () => {
    const c = checkConfig({
      ...newConnection('postgres'),
      ssh: { enabled: true, host: 'inner', port: 22, user: 'u', auth: 'password', keyFile: '', jumps: [{ id: 'j-1', host: 'bastion', port: 2222, user: 'b', auth: 'key', keyFile: 'C:\\k\\id' }] },
      proxy: { type: 'socks5', host: 'proxy', port: 99999, user: 'p' },
      sslFiles: { ca: 'C:\\ca.pem', cert: '', key: '', wallet: '' },
      initSql: 'SET x = 1',
      keepAlive: 99999,
    })
    expect(c.ssh.jumps).toEqual([{ id: 'j-1', host: 'bastion', port: 2222, user: 'b', auth: 'key', keyFile: 'C:\\k\\id' }])
    expect(c.proxy).toEqual({ type: 'socks5', host: 'proxy', port: 1080, user: 'p' })
    expect(c.sslFiles?.ca).toBe('C:\\ca.pem')
    expect(c.initSql).toBe('SET x = 1')
    expect(c.keepAlive).toBe(3600)
    expect(() => checkConfig({ ...newConnection('postgres'), sslFiles: { ca: 'relative.pem' } })).toThrow(/전체 경로/)
    expect(() => checkConfig({ ...newConnection('postgres'), ssh: { ...newConnection('postgres').ssh, jumps: [{ id: 'bad id!' }] } })).toThrow()
    expect(() => checkConfig({ ...newConnection('postgres'), ssh: { ...newConnection('postgres').ssh, jumps: Array.from({ length: 9 }, (_, i) => ({ id: 'j' + i })) } })).toThrow(/8개까지/)
  })

  it('secret names: fixed + per jump host', () => {
    expect(isSecretName('proxyPassword')).toBe(true)
    expect(isSecretName('jumpPassword:j-1')).toBe(true)
    expect(isSecretName('jumpPassphrase:abc_DEF-9')).toBe(true)
    expect(isSecretName('jumpPassword:')).toBe(false)
    expect(isSecretName('other')).toBe(false)
    expect(checkSecrets({ 'jumpPassword:j-1': 'x', password: 'y' })).toEqual({ 'jumpPassword:j-1': 'x', password: 'y' })
    expect(() => checkSecrets({ evil: 'x' })).toThrow()
  })

  it('store: jump secrets follow the hop id, removed hops lose their secrets', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-s41s-'))
    try {
      const store = new Store(dir, { available: () => true, encrypt: (s) => 'enc:' + s, decrypt: (s) => s.slice(4) })
      const base = newConnection('postgres')
      const jumps = [
        { id: 'a', host: 'h1', port: 22, user: 'u', auth: 'password' as const, keyFile: '' },
        { id: 'b', host: 'h2', port: 22, user: 'u', auth: 'password' as const, keyFile: '' },
      ]
      const info = store.save({ ...base, ssh: { ...base.ssh, enabled: true, host: 'h3', user: 'u', jumps }, proxy: { type: 'http', host: 'p', port: 8080, user: 'pu' } }, { 'jumpPassword:a': 'pa', 'jumpPassword:b': 'pb', proxyPassword: 'pp', sshPassword: 'ps' })
      expect(info.saved['jumpPassword:a']).toBe(true)
      expect(info.saved.proxyPassword).toBe(true)
      expect(store.secrets(info.id)).toMatchObject({ 'jumpPassword:a': 'pa', 'jumpPassword:b': 'pb', proxyPassword: 'pp', sshPassword: 'ps' })
      // 순서를 바꾸고 a를 빼면: b의 비밀번호는 그대로, a는 지워짐 · 프록시를 끄면 프록시 비밀번호도
      const again = store.save({ ...store.config(info.id), ssh: { ...store.config(info.id).ssh, jumps: [jumps[1]] }, proxy: { type: 'none', host: '', port: 1080, user: '' } }, {})
      const sec = store.secrets(again.id)
      expect(sec['jumpPassword:b']).toBe('pb')
      expect(sec['jumpPassword:a']).toBeUndefined()
      expect(sec.proxyPassword).toBeUndefined()
      // 경유 서버를 키 인증으로 바꾸면 그 비밀번호도 지움
      const keyAuth = store.save({ ...store.config(info.id), ssh: { ...store.config(info.id).ssh, jumps: [{ ...jumps[1], auth: 'key', keyFile: 'C:\\k' }] } }, {})
      expect(store.secrets(keyAuth.id)['jumpPassword:b']).toBeUndefined()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('connection lost errors', () => {
    expect(isConnectionLost(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true)
    expect(isConnectionLost(new Error('Connection terminated unexpectedly'))).toBe(true)
    expect(isConnectionLost(new Error('NJS-500: connection to the Oracle Database was broken'))).toBe(true)
    expect(isConnectionLost(new Error('ORA-01013: user requested cancel of current operation'))).toBe(false)
    expect(isConnectionLost(new Error('syntax error at or near "x"'))).toBe(false)
  })
})

// ───────── 데이터 비교 · 유지 보수 · 연결 후 SQL (SQLite · DuckDB) ─────────

describe('data compare', () => {
  const setup = async (m: Manager, id: string, file: string, kind: 'sqlite' | 'duckdb', rows: string) => {
    if (kind === 'sqlite') fs.writeFileSync(file, '')
    await m.connect(id, resolved(config(kind, { id, file })))
    const s = await m.editorSession(id, 'setup-' + id, kind === 'duckdb' ? duckCatalog(file) : 'main', kind === 'duckdb' ? 'main' : '')
    await s.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name VARCHAR(50), price DECIMAL(10,2), made TIMESTAMP, note VARCHAR(20))')
    if (rows) await s.exec(`INSERT INTO items VALUES ${rows}`)
    await m.closeEditor('setup-' + id)
  }

  it('sqlite → duckdb: counts, normalized values, sample, apply, sql', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-s41d-'))
    const m = new Manager(memoryKeys())
    try {
      const a = path.join(dir, 'a.db')
      const b = path.join(dir, 'shop.duckdb')
      // 1: 같음(1.5 = 1.50, 날짜 T 표기) · 2: 이름 다름 · 3: 원본에만 · 4: 대상에만
      await setup(m, 'a', a, 'sqlite', "(1, '사과', 1.5, '2024-01-01T10:00:00', 'x'), (2, '배', 2, '2024-01-02 00:00:00', NULL), (3, '감', NULL, NULL, 'only src')")
      await setup(m, 'b', b, 'duckdb', "(1, '사과', 1.50, '2024-01-01 10:00:00', 'x'), (2, '배!', 2, '2024-01-02', NULL), (4, '귤', 9, NULL, 'only dst')")
      const sa = await m.editorSession('a', 'cmp-src', 'main', '')
      const sb = await m.editorSession('b', 'cmp', 'shop', 'main')
      const src = { mod: m.get('a').mod, s: sa, ref: { db: 'main', schema: '', table: 'items' } }
      const dst = { mod: m.get('b').mod, s: sb, ref: { db: 'shop', schema: 'main', table: 'items' } }
      const { result, diff } = await compareData(src, dst, { key: [], columns: [], sample: 50 }, () => false)
      expect(result).toMatchObject({ sourceRows: 3, targetRows: 3, same: 1, inserts: 1, updates: 1, deletes: 1, keyCount: 1, tooMany: false })
      expect(result.columns).toEqual(['id', 'name', 'price', 'made', 'note'])
      const upd = result.sample.find((x) => x.kind === 'update')!
      expect(upd.changed).toEqual([1])
      expect(upd.source![1]).toBe('배')
      expect(upd.target![1]).toBe('배!')
      expect(result.sample.find((x) => x.kind === 'delete')!.target![1]).toBe('귤')
      expect(result.sample.find((x) => x.kind === 'insert')!.source![0]).toBe(3)

      // SQL: 지우기·고치기·넣기 (DuckDB 문법)
      const sql = diffSql(diff, { insert: true, update: true, delete: true })
      expect(sql.split('\n')).toContain('BEGIN;')
      expect(sql).toContain('DELETE FROM "shop"."main"."items" WHERE "id" = 4;')
      expect(sql).toMatch(/UPDATE "shop"\."main"\."items" SET .*"name" = '배'.* WHERE "id" = 2;/)
      expect(sql).toMatch(/INSERT INTO "shop"\."main"\."items" \("id", "name", "price", "made", "note"\) VALUES \(3, '감', NULL, NULL, 'only src'\);/)
      expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true)

      // 지우기는 빼고 적용 → 다시 비교하면 대상에만 1행만 남는다
      const r = await applyDiff(diff, sb, { insert: true, update: true, delete: false }, () => false)
      expect(r).toEqual({ inserted: 1, updated: 1, deleted: 0 })
      const again = await compareData(src, dst, { key: [], columns: [], sample: 50 }, () => false)
      expect(again.result).toMatchObject({ same: 3, inserts: 0, updates: 0, deletes: 1 })
      await applyDiff(again.diff, sb, { insert: true, update: true, delete: true }, () => false)
      expect((await compareData(src, dst, { key: [], columns: [], sample: 50 }, () => false)).result).toMatchObject({ same: 3, inserts: 0, updates: 0, deletes: 0, targetRows: 3 })

      // 다른 열로 맞추기 · 겹치는 값이면 알려 줌 · 취소
      await sa.exec("UPDATE items SET note = 'dup'")
      await expect(compareData(src, dst, { key: ['note'], columns: [], sample: 5 }, () => false)).rejects.toThrow(/겹쳐요/)
      await expect(compareData(src, dst, { key: [], columns: [], sample: 5 }, () => true)).rejects.toThrow(/취소/)
      // 비교할 열만 고르기 (note는 빼고) → 같음
      expect((await compareData(src, dst, { key: [], columns: ['name', 'price', 'made'], sample: 5 }, () => false)).result).toMatchObject({ same: 3, updates: 0 })
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('no primary key → asks for key columns; table without other columns', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-s41k-'))
    const m = new Manager(memoryKeys())
    try {
      const a = path.join(dir, 'a.db')
      fs.writeFileSync(a, '')
      await m.connect('a', resolved(config('sqlite', { id: 'a', file: a })))
      const s = await m.editorSession('a', 'x', 'main', '')
      await s.exec('CREATE TABLE t1 (a INTEGER, b TEXT)')
      await s.exec('CREATE TABLE t2 (a INTEGER, b TEXT, c TEXT)')
      await s.exec("INSERT INTO t1 VALUES (1, 'x'), (2, 'y')")
      await s.exec("INSERT INTO t2 VALUES (1, 'x', 'extra'), (3, 'z', NULL)")
      const side = (table: string) => ({ mod: m.get('a').mod, s, ref: { db: 'main', schema: '', table } })
      await expect(compareData(side('t1'), side('t2'), { key: [], columns: [], sample: 5 }, () => false)).rejects.toThrow(/기본 키가 없어요/)
      const { result } = await compareData(side('t1'), side('t2'), { key: ['a'], columns: [], sample: 5 }, () => false)
      expect(result).toMatchObject({ same: 1, inserts: 1, deletes: 1, updates: 0 })
      expect(result.ignored).toEqual({ source: [], target: ['c'] })
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('maintenance', () => {
  it('every sqlite and duckdb operation runs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-s41m-'))
    const m = new Manager(memoryKeys())
    try {
      for (const kind of ['sqlite', 'duckdb'] as const) {
        const file = path.join(dir, kind === 'duckdb' ? 'm.duckdb' : 'm.db')
        if (kind === 'sqlite') fs.writeFileSync(file, '')
        await m.connect(kind, resolved(config(kind, { id: kind, file })))
        const db = kind === 'duckdb' ? 'm' : 'main'
        const s = await m.editorSession(kind, 'maint', db, kind === 'duckdb' ? 'main' : '')
        await s.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name VARCHAR(10))')
        await s.exec('CREATE INDEX ix_name ON items (name)')
        await s.exec("INSERT INTO items VALUES (1, 'a'), (2, 'b')")
        const ref = { db, schema: kind === 'duckdb' ? 'main' : '', table: 'items' }
        for (const op of maintenanceOps(kind)) {
          const out = []
          for (const sql of maintenanceSql(kind, ref, op.id)) out.push(...(await s.run(sql, 100)))
          if (op.id === 'check') expect(out[0].rows[0][0]).toBe('ok')
        }
      }
      expect(maintenanceSql('postgres', { db: 'd', schema: 'public', table: 'T' }, 'vacuumFull')).toEqual(['VACUUM (FULL, ANALYZE) "public"."T"'])
      expect(maintenanceSql('mssql', { db: 'd', schema: 'dbo', table: 'items' }, 'check')[0]).toBe("DBCC CHECKTABLE (N'[dbo].[items]') WITH NO_INFOMSGS, ALL_ERRORMSGS")
      expect(maintenanceSql('oracle', { db: 'FREEPDB1', schema: 'APP', table: 'ITEMS' }, 'stats')[0]).toBe("BEGIN DBMS_STATS.GATHER_TABLE_STATS(ownname => 'APP', tabname => 'ITEMS', cascade => TRUE); END;")
      expect(maintenanceOps('mysql').filter((o) => !o.changes).map((o) => o.id)).toEqual(['check'])
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('init sql runs on every new connection; failure is reported', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-s41i-'))
    const m = new Manager(memoryKeys())
    try {
      const file = path.join(dir, 'i.db')
      fs.writeFileSync(file, '')
      await m.connect('i', resolved(config('sqlite', { id: 'i', file, initSql: 'PRAGMA foreign_keys = ON;\nPRAGMA cache_size = 1234;' })))
      for (const tab of ['e1', 'e2']) {
        const s = await m.editorSession('i', tab, 'main', '')
        expect((await s.query('PRAGMA cache_size')).rows[0][0]).toBe(1234)
        expect((await s.query('PRAGMA foreign_keys')).rows[0][0]).toBe(1)
      }
      await expect(m.connect('bad', resolved(config('sqlite', { id: 'bad', file, initSql: 'SELECT * FROM no_such_table' })))).rejects.toThrow(/연결 후 실행할 SQL이 실패했어요/)
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
