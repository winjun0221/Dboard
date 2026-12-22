import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { DashSessions } from '../src/main/dashboard'
import { setSqliteWorkerCode } from '../src/main/drivers/sqlite'
import { checkDashboard, checkDashboards, checkDashFile } from '../src/main/guard'
import { Store } from '../src/main/store'
import { canTile, clampSize, columnKeys, DASH_FILE, matchConns, MAX_TILES, moveTile, remapDashboards, toDashFile, newChart, numericColumns, pickColumns, TILE_ROWS, tileStatement, type Dashboard, type DashTile } from '../src/shared/dashboard'
import { config, memoryKeys, resolved } from './exercise'

const tile = (id: string, over: Partial<DashTile> = {}): DashTile => ({ id, title: id, connId: 'c1', db: 'main', schema: '', sql: 'SELECT 1', chart: newChart(), w: 6, h: 7, ...over })

describe('dashboard settings', () => {
  it('picks columns: automatic, saved by name, and after the query changed', () => {
    const keys = columnKeys([{ name: 'city' }, { name: 'n' }, { name: 'total' }, { name: 'n' }])
    expect(keys).toEqual(['city', 'n', 'total', 'n#2'])
    const numeric = numericColumns([['서울', 1, '2.5', 3], ['부산', null, '4', 5]], 4)
    expect(numeric).toEqual([false, true, true, true])
    const pick = (kind: DashTile['chart']['kind'], x: string, ys: string[] | null) => pickColumns(keys, numeric, { kind, x, ys })
    expect(pick('bar', '', null)).toEqual({ x: 0, ys: [1, 2, 3] })
    expect(pick('line', 'n', null)).toEqual({ x: 1, ys: [2, 3] })
    expect(pick('bar', 'city', ['n#2'])).toEqual({ x: 0, ys: [3] })
    expect(pick('bar', 'city', [])).toEqual({ x: 0, ys: [] })
    // Renamed columns: back to automatic instead of an empty chart
    expect(pick('bar', 'gone', ['gone2'])).toEqual({ x: 0, ys: [1, 2, 3] })
    expect(pick('bar', 'city', ['gone', 'total'])).toEqual({ x: 0, ys: [2] })
    // A single number has no category column
    expect(pickColumns(['n'], [true], newChart('number'))).toEqual({ x: -1, ys: [0] })
    expect(pickColumns(['n'], [true], newChart('bar'))).toEqual({ x: 0, ys: [] })
  })

  it('takes one reading statement only', () => {
    expect(tileStatement(' SELECT 1; ', 'postgres')).toBe('SELECT 1')
    expect(tileStatement('WITH a AS (SELECT 1 AS x) SELECT * FROM a', 'mysql')).toContain('WITH')
    expect(() => tileStatement('SELECT 1; SELECT 2', 'postgres')).toThrow('하나만')
    expect(() => tileStatement('  ', 'postgres')).toThrow()
    for (const q of ['DELETE FROM t', 'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x', 'SELECT * INTO t2 FROM t', 'DROP TABLE t']) expect(() => tileStatement(q, 'postgres'), q).toThrow('조회하는 문장만')
    // SQL Server doesn't split on ;
    expect(canTile('SELECT 1; EXEC sp_who', 'mssql')).toBe(false)
    expect(canTile('GET a', 'redis')).toBe(true)
    expect(canTile('DEL a', 'redis')).toBe(false)
    expect(canTile('db.users.find({})', 'mongodb')).toBe(true)
    expect(canTile('db.users.drop()', 'mongodb')).toBe(false)
  })

  it('moves and sizes tiles', () => {
    const ids = (l: DashTile[]) => l.map((x) => x.id).join('')
    const list = ['a', 'b', 'c'].map((x) => tile(x))
    expect(ids(moveTile(list, 'a', 'c', true))).toBe('bca')
    expect(ids(moveTile(list, 'c', 'a', false))).toBe('cab')
    expect(moveTile(list, 'a', 'a', true)).toBe(list)
    expect(moveTile(list, 'x', 'a', true)).toBe(list)
    expect(clampSize(0.4, 99)).toEqual({ w: 2, h: 30 })
    expect(clampSize(20, 1)).toEqual({ w: 12, h: 3 })
  })

  it('goes to a file and comes back with the connections of this PC', () => {
    const d: Dashboard = { id: 'd1', name: '매출', refresh: 30, tiles: [tile('a'), tile('b', { connId: 'c2' }), tile('c', { connId: 'c3' })] }
    const from = [{ id: 'c1', name: 'shop', driver: 'postgres' as const, host: 'secret.example' }, { id: 'c2', name: 'log', driver: 'mysql' as const }, { id: 'c3', name: 'x', driver: 'sqlite' as const }, { id: 'c4', name: 'unused', driver: 'sqlite' as const }]
    const text = JSON.stringify({ ...DASH_FILE, ...toDashFile([d], from) })
    expect(text).not.toContain('secret.example')
    const file = checkDashFile(JSON.parse(text))
    expect(file.connections.map((x) => x.id)).toEqual(['c1', 'c2', 'c3'])
    expect(file.dashboards).toEqual([d])
    // Same id, same name (MariaDB speaks MySQL), nothing alike; a name used twice is not guessed
    const here = [{ id: 'c1', name: 'renamed', driver: 'postgres' as const }, { id: 'h2', name: 'LOG', driver: 'mariadb' as const }, { id: 'h3', name: 'x', driver: 'mysql' as const }]
    const map = matchConns(file.connections, here)
    expect(map).toEqual({ c1: 'c1', c2: 'h2', c3: '' })
    expect(matchConns([from[2]], [{ id: 'a', name: 'x', driver: 'sqlite' }, { id: 'b', name: 'X', driver: 'sqlite' }])).toEqual({ c3: '' })
    const [next] = remapDashboards(file.dashboards, map)
    expect([next.id, next.tiles.map((x) => x.connId)]).toEqual(['', ['c1', 'h2', 'c3']])
    expect(new Set([...next.tiles, ...d.tiles].map((x) => x.id)).size).toBe(6)

    for (const bad of [null, [], {}, { ...DASH_FILE, dashboards: [] }, { ...DASH_FILE, type: 'x', connections: [], dashboards: [d] }]) expect(() => checkDashFile(bad)).toThrow()
    expect(() => checkDashFile({ ...DASH_FILE, version: 2, connections: [], dashboards: [d] })).toThrow('업데이트')

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-dash-'))
    try {
      const store = new Store(dir, { available: () => true, encrypt: (x: string) => x, decrypt: (x: string) => x } as never)
      expect(store.addDashboards(checkDashboards([next, next])).map((x) => x.name)).toEqual(['매출', '매출 (2)'])
      expect(store.addDashboards([next])[0].name).toBe('매출 (3)')
      expect(new Set(store.dashboards().map((x) => x.id)).size).toBe(3)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('checks and stores dashboards', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-dash-'))
    const store = new Store(dir, { encrypt: (s: string) => s, decrypt: (s: string) => s } as never)
    const d: Dashboard = { id: '', name: ' 매출 ', refresh: 60, tiles: [tile('t1', { chart: { kind: 'pie', x: 'city', ys: ['n'] } })] }
    const saved = store.saveDashboard(checkDashboard(d))
    expect(saved).toMatchObject({ name: '매출', refresh: 60 })
    store.saveDashboard({ ...saved, name: '새 이름' })
    expect(store.dashboards()).toEqual([{ ...saved, name: '새 이름' }])
    store.deleteDashboard(saved.id)
    expect(store.dashboards()).toEqual([])
    // A late save of a deleted dashboard doesn't bring it back
    expect(() => store.saveDashboard(saved)).toThrow('지워진')
    for (const bad of [{ ...d, refresh: 1 }, { ...d, tiles: [tile('t', { w: 13 })] }, { ...d, tiles: [tile('../x')] }, { ...d, tiles: [tile('t', { chart: { kind: 'x' as never, x: '', ys: null } })] }, { ...d, tiles: Array.from({ length: MAX_TILES + 1 }, (_, i) => tile('t' + i)) }]) expect(() => checkDashboard(bad)).toThrow()
  })
})

describe('dashboard queries (SQLite)', () => {
  let m: Manager
  afterEach(async () => {
    await m.disconnectAll()
    setSqliteWorkerCode(null)
  })
  const open = async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-dash-')), 'a.db')
    fs.writeFileSync(file, '')
    m = new Manager(memoryKeys())
    await m.connect('c', resolved(config('sqlite', { file })))
    const s = await m.editorSession('c', 'ed', 'main', '')
    await s.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)')
    await s.exec('INSERT INTO t WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 1500) SELECT i, i * 2 FROM k')
    return new DashSessions(m)
  }

  it('reads rows up to the limit and cannot write', async () => {
    const dash = await open()
    const r = await dash.query('da-1', 0, 'c', 'main', '', 'SELECT id, n FROM t ORDER BY id')
    expect(r.rows).toHaveLength(TILE_ROWS)
    expect(r.truncated).toBe(true)
    await expect(dash.query('da-1', 0, 'c', 'main', '', 'DELETE FROM t')).rejects.toThrow('조회하는 문장만')
    // Passes the text check, stopped by the read-only session
    await dash.query('da-1', 0, 'c', 'main', '', 'PRAGMA user_version = 7').catch(() => undefined)
    expect((await dash.query('da-1', 0, 'c', 'main', '', 'PRAGMA user_version')).rows).toEqual([[0]])
  })

  it('stop ends the running query and drops the waiting ones; the session stays read-only', async () => {
    const out = await build({ entryPoints: ['src/main/sqlite-worker.ts'], bundle: true, platform: 'node', format: 'cjs', write: false })
    setSqliteWorkerCode(out.outputFiles[0].text)
    const dash = await open()
    // One row now and then, and one long step without rows (about 5 s)
    const slow = 'WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 2000000000) SELECT i FROM k WHERE i % 1000000 = 0'
    const sum = 'WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 30000000) SELECT COUNT(*) FROM k'
    const all = Promise.allSettled([dash.query('da-1', 0, 'c', 'main', '', slow), dash.query('da-1', 0, 'c', 'main', '', slow), dash.query('da-1', 1, 'c', 'main', '', sum)])
    // Another tab and another slot aren't held up
    expect((await dash.query('da-2', 0, 'c', 'main', '', 'SELECT 1 AS a')).rows).toEqual([[1]])
    expect((await dash.query('da-1', 2, 'c', 'main', '', 'SELECT 2 AS a')).rows).toEqual([[2]])
    await new Promise((r) => setTimeout(r, 300))
    const t0 = Date.now()
    await dash.cancel('da-1')
    expect((await dash.query('da-1', 1, 'c', 'main', '', 'SELECT 3 AS a')).rows).toEqual([[3]])
    expect(Date.now() - t0).toBeLessThan(3000)
    expect((await all).map((x) => x.status)).toEqual(['rejected', 'rejected', 'rejected'])
    await dash.query('da-1', 0, 'c', 'main', '', 'PRAGMA user_version = 7').catch(() => undefined)
    expect((await dash.query('da-1', 0, 'c', 'main', '', 'PRAGMA user_version')).rows).toEqual([[0]])
    await dash.close('da-1')
    await dash.close('da-2')
  }, 20_000)
})
