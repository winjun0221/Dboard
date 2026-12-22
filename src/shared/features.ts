// Per-dialect capabilities, used by the renderer (hiding menus/buttons) and main (blocking)
import type { ConnectionConfig, Dialect, DriverKind } from './types'

export interface Features {
  /** Transactions (manual commit, rollback on failed save/import); not in ClickHouse */
  transactions: boolean
  /** CREATE/ALTER can be rolled back too (MySQL and Oracle autocommit each DDL) */
  transactionalDdl: boolean
  /** Edit table rows one by one (ClickHouse has no way to modify exactly one row) */
  editRows: boolean
  /** Hidden column to locate rows in keyless tables ('' = none → match on all columns) */
  rowid: string
  foreignKeys: boolean
  /** Server-based DBs: session manager, server status, users, privileges */
  server: boolean
  /** Cancel only the running query (SQL Server must kill the session) */
  cancelQuery: boolean
  /** Rename views (not SQLite) */
  renameView: boolean
  /** Schema picker in the SQL editor (PostgreSQL/Oracle/DuckDB; SQL Server uses dbo) */
  schemaPicker: boolean
  /** Auto-increment columns (none in DuckDB/ClickHouse) */
  autoIncrement: boolean
  /** Indexes in table design (ClickHouse's are a different concept, not handled there) */
  designIndexes: boolean
  /** Lock-wait view in the session manager */
  locks: boolean
  /** SQL DBs (not Redis/MongoDB: SQL features such as design, dump, compare, transfer, ER, query builder and SQL check are hidden) */
  sql: boolean
  /** Rename tables (not Firebird) */
  renameTable: boolean
  /** Plans of a statement that is really run (times and row counts per step) */
  actualPlan: boolean
  /** Procedures and functions with arguments to run */
  routines: boolean
}

const BASE: Features = { transactions: true, transactionalDdl: true, editRows: true, rowid: '', foreignKeys: true, server: true, cancelQuery: true, renameView: true, schemaPicker: false, autoIncrement: true, designIndexes: true, locks: true, sql: true, renameTable: true, routines: true, actualPlan: true }

const NOSQL: Features = { transactions: false, transactionalDdl: false, editRows: false, rowid: '', foreignKeys: false, server: false, cancelQuery: false, renameView: false, schemaPicker: false, autoIncrement: false, designIndexes: false, locks: false, sql: false, renameTable: false, routines: false, actualPlan: false }

export const FEATURES: Record<Dialect, Features> = {
  sqlite: { ...BASE, rowid: '_rowid_', server: false, renameView: false, locks: false, routines: false, actualPlan: false },
  mysql: { ...BASE, transactionalDdl: false },
  postgres: { ...BASE, schemaPicker: true },
  mssql: { ...BASE, cancelQuery: false },
  oracle: { ...BASE, transactionalDdl: false, rowid: 'ROWID', schemaPicker: true },
  clickhouse: { ...BASE, transactions: false, transactionalDdl: false, editRows: false, foreignKeys: false, autoIncrement: false, designIndexes: false, locks: false, routines: false, actualPlan: false },
  duckdb: { ...BASE, rowid: 'rowid', server: false, schemaPicker: true, autoIncrement: false, locks: false },
  redis: { ...NOSQL },
  mongodb: { ...NOSQL },
  // Firebird: DDL is transactional, no table/view rename, no system table for lock waits
  firebird: { ...BASE, locks: false, renameView: false, renameTable: false, actualPlan: false },
}

export const features = (d: Dialect): Features => FEATURES[d]

/** DuckDB default catalog name: file name before the first dot ('shop.duckdb' → shop) */
export const duckCatalog = (file: string) => file.split(/[\\/]/).pop()!.split('.')[0] || 'main'

export function defaultPlace(c: Pick<ConnectionConfig, 'driver' | 'database' | 'file' | 'user'>): { db: string; schema: string } {
  const k: DriverKind = c.driver
  if (k === 'sqlite') return { db: c.database || 'main', schema: '' }
  if (k === 'postgres') return { db: c.database || 'postgres', schema: 'public' }
  if (k === 'mssql') return { db: c.database || 'master', schema: 'dbo' }
  // Oracle schema = user (unquoted names are uppercase)
  if (k === 'oracle') return { db: c.database, schema: c.user.toUpperCase() }
  if (k === 'clickhouse') return { db: c.database || 'default', schema: '' }
  if (k === 'duckdb') return { db: duckCatalog(c.file), schema: 'main' }
  if (k === 'files') return { db: 'memory', schema: 'main' }
  // Redis DB = number (db0…); MongoDB uses the default DB field (test if empty, like mongosh)
  if (k === 'redis') return { db: redisDbName(c.database), schema: '' }
  if (k === 'mongodb') return { db: c.database || 'test', schema: '' }
  // Firebird: DB = the one connected DB file (alias), no schemas (through 5.0)
  if (k === 'firebird') return { db: c.database, schema: '' }
  return { db: c.database, schema: '' }
}

/** Redis DB name: '3' or 'db3' → db3 (db0 if missing) */
export const redisDbName = (v: string) => `db${Number(/^(?:db)?(\d+)$/i.exec(v.trim())?.[1] ?? 0)}`
export const redisDbIndex = (name: string) => Number(/^(?:db)?(\d+)$/i.exec(name.trim())?.[1] ?? 0)
