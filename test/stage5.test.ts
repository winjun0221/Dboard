// 5단계 (서버 없이): 파일을 DB처럼 · 스키마 문서 · 결과 비교 · SQL 검사 · 작업 예약 · 마스터 비밀번호
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import iconv from 'iconv-lite'
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { writeExport } from '../src/main/export'
import { listDataFiles, tableNameOf } from '../src/main/drivers/files'
import { transferData } from '../src/main/transfer'
import { newConnection, type Cell, type CsvWriteOptions } from '../src/shared/types'
import { docHtml, docMarkdown } from '../src/shared/schemadoc'
import { diffResults, guessKey } from '../src/shared/rowdiff'
import { lintSql } from '../src/shared/sqllint'
import { describeSchedule, nextRun, NO_SCHEDULE } from '../src/shared/schedule'
import { MasterLock } from '../src/main/master'
import { Store } from '../src/main/store'
import { errorMessage } from '../src/main/errors'
import { config, memoryKeys, resolved } from './exercise'

const tmp = (p = 'dboard-5-') => fs.mkdtempSync(path.join(os.tmpdir(), p))

describe('files as a database', () => {
  it('folder of CSV · EUC-KR CSV · JSON · Parquet · xlsx → views, SQL joins, transfer to SQLite', async () => {
    const dir = tmp()
    const m = new Manager(memoryKeys())
    try {
      fs.writeFileSync(path.join(dir, 'customers.csv'), 'id,name,city\n1,김민준,서울\n2,이서연,부산\n3,Kim,\n')
      fs.writeFileSync(path.join(dir, 'orders 2024.csv'), iconv.encode('id,customer_id,total,메모\n1,1,10.5,첫 주문\n2,1,5,\n3,2,7.25,배송\n', 'euc-kr'))
      fs.writeFileSync(path.join(dir, 'events.json'), JSON.stringify([{ id: 1, kind: 'login' }, { id: 2, kind: 'buy' }]))
      fs.writeFileSync(path.join(dir, 'notes.txt.bak'), 'ignored')
      const base: CsvWriteOptions = { format: 'xlsx', table: '', dialect: 'duckdb', delimiter: ',', header: true, bom: false, nullText: '' }
      const sheetRows: Cell[][] = [['A', 1], ['B', 2]]
      await writeExport(path.join(dir, 'items.xlsx'), base, async (onColumns, onRows) => {
        onColumns(['code', 'qty'])
        await onRows(sheetRows)
        return 2
      })
      // Parquet: DuckDB로 만들어 둔다
      const conn = await m.connect('mk', resolved(config('duckdb', { id: 'mk', file: path.join(dir, '..', path.basename(dir) + '-tmp.duckdb') })))
      const s0 = await m.editorSession('mk', 'x', conn.defaultDb, 'main')
      await s0.exec(`COPY (SELECT 1 AS id, 'p' AS tag UNION ALL SELECT 2, 'q') TO '${path.join(dir, 'tags.parquet').replace(/'/g, "''")}' (FORMAT parquet)`)
      await m.disconnect('mk')

      expect(listDataFiles(dir).map((f) => path.basename(f))).toEqual(['customers.csv', 'events.json', 'items.xlsx', 'orders 2024.csv', 'tags.parquet'])
      const live = await m.connect('f', resolved(config('files', { id: 'f', file: dir })))
      expect(live.version).toMatch(/^파일 \(DuckDB /)
      const s = await m.editorSession('f', 'q', 'memory', 'main')
      const objs = await live.mod.objects(await live.metaSession(), 'memory', 'main', { showSystem: false })
      expect(objs.map((o) => [o.name, o.kind])).toEqual([['customers', 'view'], ['events', 'view'], ['items', 'view'], ['orders_2024', 'view'], ['tags', 'view']])
      expect(objs[0].comment).toBe(path.join(dir, 'customers.csv'))
      const r = await s.query(`SELECT c.name, SUM(o.total) AS t, string_agg(o."메모", '/') FROM customers c JOIN orders_2024 o ON o.customer_id = c.id GROUP BY c.name ORDER BY c.name`)
      expect(r.rows.map((x) => [x[0], Number(x[1])])).toEqual([['김민준', 15.5], ['이서연', 7.25]])
      expect((await s.query('SELECT count(*), max(qty) FROM items')).rows[0].map(Number)).toEqual([2, 2])
      expect((await s.query('SELECT kind FROM events ORDER BY id')).rows).toEqual([['login'], ['buy']])
      expect((await s.query('SELECT tag FROM tags ORDER BY id')).rows).toEqual([['p'], ['q']])
      // 파일을 더하거나 고치면 탐색기를 새로 고칠 때 다시 읽는다
      fs.writeFileSync(path.join(dir, 'customers.csv'), 'id,name,city\n1,김민준,서울\n')
      fs.utimesSync(path.join(dir, 'customers.csv'), new Date(), new Date(Date.now() + 5000))
      fs.writeFileSync(path.join(dir, 'extra.csv'), 'a\n1\n')
      const again = await live.mod.objects(await live.metaSession(), 'memory', 'main', { showSystem: false })
      expect(again.map((o) => o.name)).toContain('extra')
      expect((await s.query('SELECT count(*) FROM customers')).rows[0].map(Number)).toEqual([1])
      fs.rmSync(path.join(dir, 'extra.csv'))
      expect((await live.mod.objects(await live.metaSession(), 'memory', 'main', { showSystem: false })).map((o) => o.name)).not.toContain('extra')

      // 다른 DB로 옮기기 (SQLite)
      const db = path.join(dir, '..', path.basename(dir) + '-out.db')
      fs.writeFileSync(db, '')
      await m.connect('out', resolved(config('sqlite', { id: 'out', file: db })))
      const ds = await m.editorSession('out', 'o', 'main', '')
      const res = await transferData({ mod: live.mod, s, db: 'memory', schema: 'main', o: { showSystem: false } }, { mod: m.get('out').mod, s: ds, db: 'main', schema: '', o: { showSystem: false } }, ['orders_2024'], { create: true, truncate: false, batch: 100, stopOnError: true }, () => false)
      expect(res.tables[0]).toMatchObject({ rows: 3, error: null, created: true })
      expect((await ds.query('SELECT "메모" FROM orders_2024 WHERE id = 1')).rows[0][0]).toBe('첫 주문')
    } finally {
      await m.disconnectAll()
      for (const f of fs.readdirSync(path.dirname(dir)).filter((f) => f.startsWith(path.basename(dir)))) fs.rmSync(path.join(path.dirname(dir), f), { recursive: true, force: true })
    }
  })

  it('table names from file names; missing folder; folder with nothing readable', async () => {
    const used = new Set<string>()
    expect(['Sales 2024.csv', 'sales_2024.parquet', '1st.json', '###.csv'].map((f) => tableNameOf(f, used))).toEqual(['Sales_2024', 'sales_2024_2', '_1st', 'file'])
    const m = new Manager(memoryKeys())
    const dir = tmp()
    try {
      await expect(m.connect('x', resolved(config('files', { id: 'x', file: path.join(dir, 'none') })))).rejects.toThrow(/찾지 못했어요/)
      fs.writeFileSync(path.join(dir, 'broken.json'), '{not json')
      await expect(m.connect('y', resolved(config('files', { id: 'y', file: dir })))).rejects.toThrow(/읽을 수 있는 파일이 없어요[\s\S]*broken\.json/)
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ───────── 스키마 문서 · 결과 비교 · SQL 검사 · 예약 · 마스터 비밀번호 ─────────

describe('schema document', () => {
  const model = {
    title: '상점 문서',
    place: 'shop · main',
    generated: '2026-12-16 10:00',
    tables: [
      { name: 'customers', kind: 'table' as const, comment: '고객', columns: [{ name: 'id', type: 'INTEGER', nullable: false, default: null, pk: true, autoIncrement: true, comment: '' }, { name: 'name', type: 'VARCHAR(50)', nullable: false, default: null, pk: false, autoIncrement: false, comment: '이름 <b>' }], indexes: [{ name: 'ix_name', unique: true, primary: false, columns: ['name'] }], foreignKeys: [], ddl: '' },
      { name: 'orders', kind: 'table' as const, comment: '', columns: [{ name: 'id', type: 'INTEGER', nullable: false, default: null, pk: true, autoIncrement: false, comment: '' }, { name: 'customer_id', type: 'INTEGER', nullable: true, default: null, pk: false, autoIncrement: false, comment: '' }], indexes: [], foreignKeys: [{ name: 'fk1', columns: ['customer_id'], ref: { db: 'main', schema: '', table: 'customers' }, refColumns: ['id'] }], ddl: '' },
      { name: 'v_big', kind: 'view' as const, comment: '', columns: [{ name: 'id', type: 'INTEGER', nullable: true, default: null, pk: false, autoIncrement: false, comment: '' }], indexes: [], foreignKeys: [], ddl: 'CREATE VIEW v_big AS SELECT id FROM orders' },
    ],
  }
  it('html: toc, escaped text, relations both ways, view definition, ER svg', () => {
    const html = docHtml(model, '<svg id="er"></svg>')
    expect(html).toMatch(/^<!DOCTYPE html>/)
    expect(html).toContain('<title>상점 문서</title>')
    expect(html).toContain('이름 &lt;b&gt;')
    expect(html).toContain('<div class="er"><svg id="er"></svg></div>')
    expect(html).toMatch(/customer_id → <a href="#obj-customers">customers<\/a> \(id\)/)
    expect(html).toMatch(/<a href="#obj-orders">orders<\/a> \(customer_id\) → id/)
    expect(html).toContain('CREATE VIEW v_big AS SELECT id FROM orders')
    expect(html).toContain('표 2개 · 뷰 1개')
  })
  it('markdown with mermaid ER', () => {
    const md = docMarkdown(model)
    expect(md).toContain('```mermaid\nerDiagram')
    expect(md).toContain('  customers ||--o{ orders : "customer_id"')
    expect(md).toContain('    integer id PK')
    expect(md).toContain('    integer customer_id FK')
    expect(md).toContain('| 🔑 `id` | `INTEGER` | NOT NULL |')
    expect(md).toContain('- `ix_name` (name) UNIQUE')
    expect(docMarkdown(model, false)).not.toContain('mermaid')
  })
})

describe('result diff', () => {
  const cols = (...n: string[]) => n.map((name) => ({ name, type: '' }))
  it('by key: same (1.50 = 1.5), changed, only left, only right; by position', () => {
    const a = { columns: cols('id', 'name', 'price'), rows: [[1, 'a', '1.50'], [2, 'b', 2], [3, 'c', 3]] as Cell[][] }
    const b = { columns: cols('ID', 'name', 'price', 'extra'), rows: [[1, 'a', 1.5, 'x'], [2, 'B', 2, 'y'], [4, 'd', 4, 'z']] as Cell[][] }
    expect(guessKey(a, b)).toEqual(['id'])
    const d = diffResults(a, b, ['id'])
    expect(d.counts).toEqual({ same: 1, changed: 1, left: 1, right: 1 })
    expect(d.rows.find((r) => r.kind === 'changed')).toMatchObject({ a: [2, 'b', 2], b: [2, 'B', 2], changed: [1] })
    expect(d.onlyRight).toEqual(['extra'])
    const p = diffResults(a, b, [])
    expect(p.keyCount).toBe(0)
    expect(p.counts).toEqual({ same: 1, changed: 2, left: 0, right: 0 })
  })
})

describe('sql lint', () => {
  const schema = { customers: ['id', 'name', 'city'], orders: ['id', 'customer_id', 'total'] }
  const msgs = (sql: string) => lintSql(sql, 'postgres', schema).map((x) => sql.slice(x.from, x.to))
  it('unknown tables and columns; ignores CTEs, functions, system tables, strings, other schemas', () => {
    expect(msgs('SELECT c.name, o.total FROM customers c JOIN orders o ON o.customer_id = c.id')).toEqual([])
    expect(msgs('SELECT * FROM custmers')).toEqual(['custmers'])
    expect(msgs('SELECT c.nmae FROM customers AS c')).toEqual(['nmae'])
    expect(msgs('SELECT * FROM customers a, orders b WHERE b.nope = 1')).toEqual(['nope'])
    expect(msgs('INSERT INTO nope (a) VALUES (1)')).toEqual(['nope'])
    expect(msgs('WITH t AS (SELECT 1) SELECT * FROM t')).toEqual([])
    expect(msgs('SELECT * FROM generate_series(1, 3)')).toEqual([])
    expect(msgs("SELECT 'FROM x' FROM pg_tables -- FROM y")).toEqual([])
    expect(msgs('SELECT * FROM other.thing')).toEqual([])
    expect(msgs('CREATE TABLE z (a int); SELECT * FROM z')).toEqual([])
    expect(lintSql('SELECT * FROM x', 'postgres', {})).toEqual([])
  })
})

describe('task schedule', () => {
  it('daily, weekly, interval; off', () => {
    const at = new Date(2026, 11, 16, 10, 30) // 수요일
    expect(nextRun({ ...NO_SCHEDULE, kind: 'daily', time: '09:00' }, at)).toEqual(new Date(2026, 11, 17, 9, 0))
    expect(nextRun({ ...NO_SCHEDULE, kind: 'daily', time: '11:15' }, at)).toEqual(new Date(2026, 11, 16, 11, 15))
    expect(nextRun({ ...NO_SCHEDULE, kind: 'weekly', time: '08:00', days: [1, 5] }, at)).toEqual(new Date(2026, 11, 18, 8, 0))
    expect(nextRun({ ...NO_SCHEDULE, kind: 'interval', minutes: 30 }, at)).toEqual(new Date(2026, 11, 16, 11, 0))
    expect(nextRun({ ...NO_SCHEDULE, kind: 'interval', minutes: 1 }, at)).toEqual(new Date(2026, 11, 16, 10, 35))
    expect(nextRun(NO_SCHEDULE, at)).toBeNull()
    expect(nextRun({ ...NO_SCHEDULE, kind: 'weekly', days: [] }, at)).toBeNull()
    expect(describeSchedule({ ...NO_SCHEDULE, kind: 'weekly', time: '8:05', days: [5, 1] })).toBe('매주 월·금 08:05')
    expect(describeSchedule({ ...NO_SCHEDULE, kind: 'interval', minutes: 120 })).toBe('2시간마다')
  })
})

describe('master password', () => {
  it('wraps secrets; locked until unlocked; change, disable, reset', () => {
    const dir = tmp('dboard-5m-')
    try {
      const base = { available: () => true, encrypt: (s: string) => 'dpapi:' + s, decrypt: (s: string) => s.replace(/^dpapi:/, '') }
      const master = new MasterLock(dir, base)
      const store = new Store(dir, master.crypto)
      const c = newConnection('postgres')
      const info = store.save({ ...c, name: 'pg' }, { password: 'db-secret' })
      expect(store.secrets(info.id)).toEqual({ password: 'db-secret' })
      // 켜기
      expect(() => master.setPassword(store, 'abc')).toThrow(/4자 이상/)
      master.setPassword(store, 'master-1')
      expect(master.enabled()).toBe(true)
      const raw = fs.readFileSync(path.join(dir, 'connections.json'), 'utf8')
      expect(raw).not.toContain('db-secret')
      expect(raw).toContain('dpapi:m1:')
      expect(store.secrets(info.id)).toEqual({ password: 'db-secret' })
      // 새로 켠 앱 = 잠김
      const master2 = new MasterLock(dir, base)
      const store2 = new Store(dir, master2.crypto)
      expect(master2.locked()).toBe(true)
      expect(store2.secrets(info.id)).toEqual({})
      expect(() => store2.save({ ...store2.config(info.id) }, { password: 'x' })).toThrow(/잠겨 있어요/)
      expect(master2.unlock('wrong')).toBe(false)
      expect(master2.unlock('master-1')).toBe(true)
      expect(store2.secrets(info.id)).toEqual({ password: 'db-secret' })
      // 바꾸기 (지금 비밀번호가 맞아야)
      expect(() => master2.setPassword(store2, 'master-2', 'nope')).toThrow(/맞지 않아요/)
      master2.setPassword(store2, 'master-2', 'master-1')
      const master3 = new MasterLock(dir, base)
      expect(master3.unlock('master-1')).toBe(false)
      expect(master3.unlock('master-2')).toBe(true)
      // 끄기 → Windows 암호화만
      master3.disable(new Store(dir, master3.crypto), 'master-2')
      expect(master3.enabled()).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8')).not.toContain('m1:')
      expect(new Store(dir, new MasterLock(dir, base).crypto).secrets(info.id)).toEqual({ password: 'db-secret' })
      // 잊었을 때: 비밀번호를 지우고 끔
      master3.setPassword(new Store(dir, master3.crypto), 'master-3')
      const m4 = new MasterLock(dir, base)
      m4.reset(new Store(dir, m4.crypto))
      expect(m4.enabled()).toBe(false)
      expect(new Store(dir, m4.crypto).secrets(info.id)).toEqual({})
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('error text', () => {
  it('never empty: AggregateError from localhost (::1 and 127.0.0.1) gets the inner errors and a hint', async () => {
    const refused = (addr: string) => Object.assign(new Error(`connect ECONNREFUSED ${addr}`), { code: 'ECONNREFUSED' })
    const agg = Object.assign(new AggregateError([refused('::1:5432'), refused('127.0.0.1:5432')], ''), { code: 'ECONNREFUSED' })
    const m = errorMessage(agg)
    expect(m).toContain('서버에 연결하지 못했어요')
    expect(m).toContain('connect ECONNREFUSED ::1:5432\nconnect ECONNREFUSED 127.0.0.1:5432')
    expect(m.split('서버에 연결하지 못했어요').length).toBe(2)
    expect(errorMessage(Object.assign(new Error(''), { code: 'EPIPE' }))).toBe('Error: EPIPE')
    expect(errorMessage(new Error(''))).toBe('알 수 없는 오류예요 (자세한 내용이 없어요)')
    expect(errorMessage('')).toBe('알 수 없는 오류예요 (자세한 내용이 없어요)')
    expect(errorMessage(new Error('보통 오류'))).toBe('보통 오류')
    expect(errorMessage(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }))).toMatch(/^서버에 연결하지 못했어요.*\nconnect ECONNREFUSED 127\.0\.0\.1:1$/)
    // 실제: 꺼진 포트로 localhost 연결 (PostgreSQL 드라이버)
    const port = await new Promise<number>((ok) => {
      const srv = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (srv.address() as net.AddressInfo).port
        srv.close(() => ok(p))
      })
    })
    const m2 = new Manager(memoryKeys())
    const err = await m2.connect('x', resolved(config('postgres', { host: 'localhost', port }))).then(() => null, (e: unknown) => e)
    await m2.disconnectAll()
    expect(err).not.toBeNull()
    const text = errorMessage(err)
    expect(text.trim()).not.toBe('')
    expect(text).toContain('ECONNREFUSED')
    expect(text.split('서버에 연결하지 못했어요').length).toBe(2)
    // 화면까지 가는 글(IPC가 한 번 더 errorMessage)도 같은 모양
    expect(errorMessage(new Error(text))).toBe(text)
  }, 30_000)
})
