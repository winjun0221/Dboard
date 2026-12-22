// Chart dashboard: saved queries drawn side by side. Pure parts shared by renderer, main and tests
import { isReadOnlyQuery, splitSql } from './sql'
import { dialectOf, isBin, type Cell, type Dialect, type DriverKind } from './types'
import { t } from './i18n'

export const TILE_KINDS = ['bar', 'line', 'pie', 'scatter', 'number', 'table'] as const
export type TileKind = (typeof TILE_KINDS)[number]

/** Columns by key (columnKeys), so the choice survives a changed query. '' / null = picked from the data */
export interface ChartConfig {
  kind: TileKind
  x: string
  ys: string[] | null
}

export interface DashTile {
  id: string
  title: string
  connId: string
  db: string
  schema: string
  sql: string
  chart: ChartConfig
  /** Grid cells: 12 columns wide, rows of ROW_UNIT px */
  w: number
  h: number
}

export interface Dashboard {
  /** '' when saving a new one */
  id: string
  name: string
  /** Seconds between refreshes while it is on screen, 0 = only by hand */
  refresh: number
  tiles: DashTile[]
}

/** Dashboards in a file. Connections by name only: no address, user or password */
export interface DashFile {
  connections: { id: string; name: string; driver: DriverKind }[]
  dashboards: Dashboard[]
}

export const DASH_FILE = { type: 'dboard-dashboards', version: 1 }
export const GRID_COLS = 12
export const TILE_MIN = { w: 2, h: 3 }
export const TILE_MAX_H = 30
export const MAX_TILES = 40
export const MAX_DASHBOARDS = 200
export const REFRESH_CHOICES = [0, 10, 30, 60, 300, 900, 3600]
/** Rows read for a tile */
export const TILE_ROWS = 1000
/** Rows a chart draws */
export const CHART_ROWS = 500
export const MAX_SERIES = 8

export const newChart = (kind: TileKind = 'bar'): ChartConfig => ({ kind, x: '', ys: null })

export const cellNumber = (v: Cell): number | null => {
  if (v === null || isBin(v) || typeof v === 'boolean') return null
  const s = String(v).trim()
  const n = typeof v === 'number' ? v : Number(s)
  return Number.isFinite(n) && s !== '' ? n : null
}

/** Column names made unique (id, id#2): a join can return the same name twice */
export function columnKeys(columns: { name: string }[]): string[] {
  const seen = new Map<string, number>()
  return columns.map((c) => {
    const n = (seen.get(c.name) ?? 0) + 1
    seen.set(c.name, n)
    return n === 1 ? c.name : `${c.name}#${n}`
  })
}

export function numericColumns(rows: Cell[][], n: number): boolean[] {
  return Array.from({ length: n }, (_, c) => {
    let have = 0
    let ok = 0
    for (const r of rows.slice(0, CHART_ROWS)) {
      if (r[c] === null) continue
      have++
      if (cellNumber(r[c]) !== null) ok++
    }
    return have > 0 && ok / have >= 0.9
  })
}

/** Which columns to draw: the saved ones that still exist, otherwise x = first non-numeric column and y = the numeric rest */
export function pickColumns(keys: string[], numeric: boolean[], chart: ChartConfig): { x: number; ys: number[] } {
  const saved = chart.x === '' ? -1 : keys.indexOf(chart.x)
  // A number tile has no category axis, so every numeric column is a value
  const x = chart.kind === 'number' ? -1 : saved >= 0 ? saved : Math.max(0, numeric.findIndex((n) => !n))
  const auto = () => numeric.map((n, i) => (n && i !== x ? i : -1)).filter((i) => i >= 0).slice(0, MAX_SERIES)
  if (!chart.ys) return { x, ys: auto() }
  const ys = chart.ys.map((k) => keys.indexOf(k)).filter((i) => i >= 0)
  return { x, ys: chart.ys.length && !ys.length ? auto() : ys.filter((i) => i !== x) }
}

/** A tile runs again and again by itself, so it takes one statement that only reads. Throws the reason otherwise */
export function tileStatement(sql: string, d: Dialect): string {
  const list = splitSql(sql, d)
  if (!list.length) throw new Error(t('실행할 SQL이 없어요'))
  if (list.length > 1) throw new Error(t('대시보드 차트에는 조회 문장 하나만 넣을 수 있어요'))
  if (!isReadOnlyQuery(list[0].text, d)) throw new Error(t('대시보드 차트에는 조회하는 문장만 넣을 수 있어요 (저절로 되풀이해서 실행하므로)'))
  return list[0].text
}

export const canTile = (sql: string, d: Dialect): boolean => {
  try {
    tileStatement(sql, d)
    return true
  } catch {
    return false
  }
}

/** Moves a tile next to another one */
export function moveTile(tiles: DashTile[], id: string, target: string, after: boolean): DashTile[] {
  const moving = tiles.find((x) => x.id === id)
  if (!moving || id === target) return tiles
  const list = tiles.filter((x) => x.id !== id)
  const at = list.findIndex((x) => x.id === target)
  if (at < 0) return tiles
  list.splice(at + (after ? 1 : 0), 0, moving)
  return list
}

export const clampSize = (w: number, h: number) => ({
  w: Math.min(GRID_COLS, Math.max(TILE_MIN.w, Math.round(w))),
  h: Math.min(TILE_MAX_H, Math.max(TILE_MIN.h, Math.round(h))),
})

type Conn = DashFile['connections'][number]

export function toDashFile(dashboards: Dashboard[], connections: Conn[]): DashFile {
  const used = new Set(dashboards.flatMap((d) => d.tiles.map((x) => x.connId)))
  return { connections: connections.filter((c) => used.has(c.id)).map(({ id, name, driver }) => ({ id, name, driver })), dashboards }
}

/** Connection here for each one in the file: the same one, or the only one of its kind with the same name. '' = none */
export function matchConns(file: Conn[], here: Conn[]): Record<string, string> {
  return Object.fromEntries(file.map((c) => {
    const kind = here.filter((x) => dialectOf(x.driver) === dialectOf(c.driver))
    const named = kind.filter((x) => x.name.trim().toLowerCase() === c.name.trim().toLowerCase())
    return [c.id, kind.find((x) => x.id === c.id)?.id ?? (named.length === 1 ? named[0].id : '')]
  }))
}

/** New dashboards for this PC; tiles without a connection here keep the old id and ask for one on screen */
export const remapDashboards = (list: Dashboard[], map: Record<string, string>): Dashboard[] =>
  list.map((d) => ({ ...d, id: '', tiles: d.tiles.map((x) => ({ ...x, id: crypto.randomUUID(), connId: map[x.connId] || x.connId })) }))
