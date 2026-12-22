import { t } from './i18n'
import { isBin, isFileDriver, type Cell, type DriverKind, type ConnectionConfig } from '../../shared/types'

export const DRIVER_LABEL: Record<DriverKind, string> = { sqlite: 'SQLite', mysql: 'MySQL', mariadb: 'MariaDB', postgres: 'PostgreSQL', mssql: 'SQL Server', oracle: 'Oracle', clickhouse: 'ClickHouse', duckdb: 'DuckDB', files: 'CSV · Excel', redis: 'Redis', mongodb: 'MongoDB', firebird: 'Firebird' }
export const DRIVER_SHORT: Record<DriverKind, string> = { sqlite: 'SL', mysql: 'My', mariadb: 'Ma', postgres: 'Pg', mssql: 'MS', oracle: 'Or', clickhouse: 'CH', duckdb: 'Dk', files: 'Fi', redis: 'Rd', mongodb: 'Mg', firebird: 'Fb' }
export const DRIVER_COLOR: Record<DriverKind, string> = { sqlite: '#0e9fd8', mysql: '#e48e00', mariadb: '#b0703c', postgres: '#3d6fd8', mssql: '#d9443f', oracle: '#b8472f', clickhouse: '#a88b00', duckdb: '#4f8a3c', files: '#5b6b7f', redis: '#d82c20', mongodb: '#47a248', firebird: '#e0532b' }

export function connSummary(c: ConnectionConfig): string {
  if (isFileDriver(c.driver)) return c.file.split(/[\\/]/).pop() || ''
  return `${c.host}${c.port ? ':' + c.port : ''}${c.database ? '/' + c.database : ''}`
}

export function cellText(v: Cell): string {
  if (v === null) return 'NULL'
  if (isBin(v)) return '0x' + v.bin.toUpperCase() + (v.size > v.bin.length / 2 ? '…' : '')
  return String(v)
}

/** Cell text for rendering (newlines shown as ↵, truncated at 400 chars) */
export function cellDisplay(v: Cell): string {
  const s = cellText(v)
  const short = s.length > 400 ? s.slice(0, 400) + '…' : s
  return short.replace(/\r?\n/g, '↵').replace(/\t/g, ' ')
}

/** Copy text; quoted like Excel when it contains tabs or newlines */
export function cellCopy(v: Cell): string {
  if (v === null) return ''
  const s = isBin(v) ? '0x' + v.bin.toUpperCase() : String(v)
  return /[\t\r\n"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

const NUM_TYPE = /^(tiny|small|medium|big)?int|integer|serial|numeric|decimal|float|double|real|money|number|int[248]|year/i

export const isNumericType = (type: string) => NUM_TYPE.test(type)

/** NULL first, numeric compare for numbers (including big integers and decimal strings), otherwise code-unit order */
export function compareCells(a: Cell, b: Cell, numeric: boolean): number {
  if (a === b) return 0
  if (a === null) return -1
  if (b === null) return 1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (numeric) {
    const x = Number(a)
    const y = Number(b)
    if (!Number.isNaN(x) && !Number.isNaN(y) && x !== y) return x - y
  }
  const x = cellText(a)
  const y = cellText(b)
  return x < y ? -1 : x > y ? 1 : 0
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

/** The two largest units: 3일 4시간 */
export function formatTtl(seconds: number): string {
  const [d, h, m, s] = [Math.floor(seconds / 86400), Math.floor((seconds % 86400) / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
  const parts = [d && t('{n}일', { n: d }), h && t('{n}시간', { n: h }), m && t('{n}분', { n: m }), s && t('{n}초', { n: s })]
  const first = parts.findIndex(Boolean)
  return first < 0 ? t('{n}초', { n: 0 }) : parts.slice(first, first + 2).filter(Boolean).join(' ')
}

export const fmtNum = (n: number) => n.toLocaleString('en-US')

export const randomKey = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
