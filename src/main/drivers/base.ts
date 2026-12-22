// Driver base: Session (one DB connection) and DriverModule (per-DB-kind connection opener and catalog reader); register new kinds in drivers/index.ts
import fs from 'node:fs'
import net from 'node:net'
import { beginSql } from '../../shared/dialect'
import { buildInsertMany } from '../../shared/edit'
import { features } from '../../shared/features'
import type { ArgMode, RoutineInfo, RoutineParam } from '../../shared/routine'
import { t } from '../../shared/i18n'
import { firstKeyword, mask } from '../../shared/sql'
import type {
  DbUser, LockWait, TablePartitions, TablespaceInfo,
  Cell, ColumnInfo, ConnectionConfig, CsvWriteOptions, DatabaseList, DataQuery, DbObject, DesignForeignKey, DesignIndex, Dialect, ExtraKind, ExtraObject, FkAction, SearchHit, ServerSession, ServerStats, ForeignKeyInfo, SchemaForeignKey, IndexInfo, NosqlAction, NosqlChange, NosqlDoc, NosqlDone, NosqlPage, ObjectKind, ResultColumn, SortKey, StatementResult, TableDesign, TableRef,
} from '../../shared/types'

/** Transaction statements written by the user; passed through unwrapped in manual commit mode */
const TX_WORDS = new Set(['BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'END', 'ABORT', 'SAVEPOINT', 'RELEASE'])

export interface Endpoint {
  host: string
  port: number
}

export interface OpenOptions {
  config: ConnectionConfig
  /** 127.0.0.1:tunnel port when an SSH tunnel is used */
  endpoint: Endpoint
  password: string
  /** '' = default DB */
  database: string
  /** SSL private key passphrase / Oracle wallet password */
  sslPassphrase?: string
  /** Goes through an SSH/proxy tunnel (endpoint is 127.0.0.1; certificate name is checked against config.host) */
  tunneled?: boolean
  /** Unattended (scheduled run): never show the browser login window */
  unattended?: boolean
}

export function readSslFiles(o: OpenOptions): { ca?: Buffer; cert?: Buffer; key?: Buffer; passphrase?: string } {
  const f = o.config.sslFiles
  if (!f || o.config.ssl === 'off') return {}
  const read = (file: string) => {
    if (!file.trim()) return undefined
    try {
      return fs.readFileSync(file.trim())
    } catch {
      throw new Error(t('SSL 인증서 파일을 읽지 못했어요: {file}', { file }))
    }
  }
  const out = { ca: read(f.ca), cert: read(f.cert), key: read(f.key), passphrase: o.sslPassphrase || undefined }
  if (!!out.cert !== !!out.key) throw new Error(t('클라이언트 인증서와 개인 키는 둘 다 골라야 해요'))
  return out
}

/** Name to verify the TLS certificate against (the original host when tunneled, not 127.0.0.1) */
export function tlsServerName(o: OpenOptions): string | undefined {
  const h = o.config.host
  return o.tunneled && h && !net.isIP(h) ? h : undefined
}

const LOST_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTCONN', 'EHOSTUNREACH', 'PROTOCOL_CONNECTION_LOST', 'ESOCKET', 'ECLOSE', 'ERR_STREAM_DESTROYED'])
const LOST_TEXT = /Connection terminated|connection is closed|Connection lost|connection in closed state|socket hang up|Client has encountered a connection error|NJS-500|NJS-501|NJS-003|DPI-1010|DPI-1080|ORA-03113|ORA-03114|ORA-03135|ORA-02396|ORA-01012|Firebird server was lost/i

export function isConnectionLost(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  const x = e as { code?: unknown; message?: unknown; fatal?: unknown }
  if (typeof x.code === 'string' && LOST_CODES.has(x.code)) return true
  if (x.fatal === true) return true
  return typeof x.message === 'string' && LOST_TEXT.test(x.message)
}

export interface Rows {
  columns: ResultColumn[]
  rows: Cell[][]
}

export type OnColumns = (columns: ResultColumn[]) => void
/** Row batch; if a Promise is returned, the next batch waits for it (paces to file write speed) */
export type OnRows = (rows: Cell[][]) => void | Promise<void>

export interface Tx {
  exec(sql: string, params?: Cell[]): Promise<number | null>
  query(sql: string, params?: Cell[]): Promise<Rows>
  insertMany(ref: TableRef, columns: string[], rows: Cell[][]): Promise<number>
}

let places = 0

/** Statements that leave the connection's settings and tables as they are */
const KEEPS_PLACE = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'EXPLAIN', 'DESCRIBE', 'DESC', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'COMMIT', 'END', 'BEGIN', 'START', 'SAVEPOINT', 'RELEASE'])

/** One DB connection, one operation at a time (queued); the SQL Server driver cannot send two requests concurrently */
export abstract class Session {
  abstract readonly dialect: Dialect
  /** True if the connection dropped (reopened next time) */
  dead = false
  private chain: Promise<unknown> = Promise.resolve()
  /** Running or queued operations (keep-alive queries run only on idle connections) */
  private queued = 0
  /** Manual commit (editor connections only). MySQL autocommit=0, SQL Server IMPLICIT_TRANSACTIONS, PostgreSQL/SQLite: we issue BEGIN */
  private manual = false
  private txOpen = false
  /** Inside transaction() (keeps the Oracle driver from autocommitting each statement) */
  protected inTransaction = false
  /** Changes whenever a table name could mean another table than before (USE, SET, DDL, rollback, new connection) */
  place = ++places
  /** Transaction the user opened with SQL while on autocommit; 'off' = they turned autocommit off */
  private userTx: false | 'open' | 'off' = false
  private localSettings = false
  /** Uncommitted work went away with a reopened connection; the next commit must say so */
  private txLost = false

  protected lock<T>(fn: () => Promise<T>): Promise<T> {
    this.queued++
    const run = async () => {
      try {
        return await fn()
      } catch (e) {
        if (isConnectionLost(e)) this.dead = true
        throw e
      } finally {
        this.queued--
      }
    }
    const r = this.chain.then(run, run)
    this.chain = r.catch(() => undefined)
    return r
  }

  get busy() {
    return this.queued > 0
  }

  protected abstract runRaw(sql: string, maxRows: number): Promise<StatementResult[]>
  /** binLimit: max leading bytes of binary values (64 for grid, all for the value viewer) */
  protected abstract queryRaw(sql: string, params: Cell[], binLimit: number): Promise<Rows>
  protected abstract execRaw(sql: string, params: Cell[]): Promise<number | null>
  protected abstract streamRaw(sql: string, onColumns: OnColumns, onRows: OnRows): Promise<number>
  /** Multi-row INSERT; default is multi-row VALUES statements (Oracle overrides with executeMany) */
  protected async insertManyRaw(ref: TableRef, columns: string[], rows: Cell[][]): Promise<number> {
    let n = 0
    for (const b of buildInsertMany(this.dialect, ref, columns, rows)) {
      await this.execRaw(b.sql, b.params)
      n += b.rows ?? 0
    }
    return n
  }
  abstract cancel(): Promise<void>
  abstract close(): Promise<void>
  /** Returns false if unsupported (PostgreSQL needs a new connection) */
  abstract useDatabase(db: string): Promise<boolean>
  /** Default schema (PostgreSQL search_path); no-op elsewhere */
  abstract setSchema(schema: string): Promise<void>

  run(sql: string, maxRows: number) {
    return this.lock(() => this.runRaw(sql, maxRows))
  }

  get manualCommit() {
    return this.manual
  }

  /** Turning it off rolls back any open transaction (the UI asks commit or rollback first) */
  async setManualCommit(on: boolean) {
    if (on === this.manual) return
    if (on && !features(this.dialect).transactions) throw new Error(t('이 DB는 트랜잭션이 없어서 수동 커밋을 쓸 수 없어요'))
    await this.lock(async () => {
      if (this.dialect === 'oracle' || this.dialect === 'firebird') {
        // Oracle/Firebird: the driver opens transactions; manual mode just disables autocommit
        if (!on) await this.execRaw('ROLLBACK', [])
      } else if (this.dialect === 'mysql') {
        if (!on) await this.execRaw('ROLLBACK', [])
        await this.execRaw(`SET autocommit = ${on ? 0 : 1}`, [])
      } else if (this.dialect === 'mssql') {
        if (!on) await this.execRaw('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION', [])
        await this.execRaw(`SET IMPLICIT_TRANSACTIONS ${on ? 'ON' : 'OFF'}`, [])
      } else if (on) this.txOpen = this.userTx !== false
      else if (this.txOpen) {
        await this.execRaw('ROLLBACK', [])
        this.txOpen = false
      }
      if (!on) {
        this.userTx = false
        this.txLost = false
        this.movePlace()
      }
      this.manual = on
    })
  }

  /** The driver replaced the connection underneath (its transaction, temp tables and settings are gone) */
  protected connectionReplaced() {
    this.txLost = this.txOpen
    this.txOpen = false
    this.userTx = false
    this.movePlace()
  }

  movePlace() {
    this.place = ++places
    this.localSettings = false
  }

  /** Follow what an editor statement did to the connection (also called when it failed: a batch may have run halfway) */
  private note(sql: string, ok: boolean) {
    const d = this.dialect
    if (!features(d).sql) return
    const m = mask(sql, d)
    const kw = firstKeyword(sql, d)
    const partial = /\bTO\b/i.test(m)
    const ends = (kw === 'COMMIT' || kw === 'END' || kw === 'ABORT' || kw === 'ROLLBACK') && !partial
    const batchMoves = d === 'mssql' && /\b(USE|SET|EXEC|EXECUTE|CREATE|ALTER|DROP|ROLLBACK)\b/i.test(m)
    if (!KEEPS_PLACE.has(kw) || batchMoves || /\b(set_config|search_path)\b/i.test(m) || (ends && this.localSettings)) {
      this.movePlace()
      if (/^\s*SET\s+LOCAL\b/i.test(m)) this.localSettings = true
    }
    if (!ok) return
    const auto = /\bSET\b[^;]*\bautocommit\s*=\s*(\w+)/i.exec(m)
    if (d === 'mysql' && auto) this.userTx = /^(0|off|false)$/i.test(auto[1]) ? 'off' : false
    if (this.userTx === 'off') return
    if (ends) {
      if (!/\bAND\s+CHAIN\b/i.test(m)) this.userTx = false
    } else if (kw === 'BEGIN' || kw === 'START' || (kw === 'SAVEPOINT' && d === 'sqlite') || (d === 'firebird' && /^\s*SET\s+TRANSACTION\b/i.test(m))) this.userTx = d === 'oracle' ? false : 'open'
    // MySQL DDL commits the open transaction
    else if (d === 'mysql' && ['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME'].includes(kw)) this.userTx = false
  }

  /**
   * Editor execution. In manual commit, PostgreSQL/SQLite/DuckDB open a transaction;
   * PostgreSQL wraps each statement in a SAVEPOINT so an error does not abort the whole transaction
   */
  async runManaged(sql: string, maxRows: number): Promise<StatementResult[]> {
    let ok = false
    try {
      const r = await this.runInTx(sql, maxRows)
      ok = true
      return r.map((x) => ({ ...x, place: this.place }))
    } finally {
      this.note(sql, ok)
    }
  }

  private runInTx(sql: string, maxRows: number) {
    if (!this.manual || (this.dialect !== 'postgres' && this.dialect !== 'sqlite' && this.dialect !== 'duckdb')) return this.run(sql, maxRows)
    return this.lock(async () => {
      const kw = firstKeyword(sql, this.dialect)
      if (TX_WORDS.has(kw)) {
        const r = await this.runRaw(sql, maxRows)
        if (kw === 'BEGIN' || kw === 'START') this.txOpen = true
        else if ((kw === 'COMMIT' || kw === 'END' || kw === 'ABORT' || kw === 'ROLLBACK') && !/\bTO\b/i.test(mask(sql, this.dialect))) this.txOpen = false
        return r
      }
      if (!this.txOpen) {
        await this.execRaw('BEGIN', [])
        this.txOpen = true
      }
      if (this.dialect !== 'postgres') return this.runRaw(sql, maxRows)
      await this.execRaw('SAVEPOINT dboard_sp', [])
      try {
        const r = await this.runRaw(sql, maxRows)
        await this.execRaw('RELEASE SAVEPOINT dboard_sp', [])
        return r
      } catch (e) {
        await this.execRaw('ROLLBACK TO SAVEPOINT dboard_sp', []).catch(() => undefined)
        await this.execRaw('RELEASE SAVEPOINT dboard_sp', []).catch(() => undefined)
        throw e
      }
    })
  }

  /** Work that closing the connection would throw away */
  async hasOpenTransaction(): Promise<boolean> {
    if (this.dialect === 'mssql') return Number((await this.query('SELECT @@TRANCOUNT')).rows[0]?.[0] ?? 0) > 0
    return this.txOpen || this.userTx === 'open'
  }

  endTransaction(commit: boolean) {
    return this.lock(async () => {
      const word = commit ? 'COMMIT' : 'ROLLBACK'
      if (!commit || this.localSettings) this.movePlace()
      const lost = this.txLost
      this.txLost = false
      if (lost && commit) throw new Error(t('취소할 때 연결을 새로 열어서, 그 전에 커밋하지 않은 작업은 되돌려졌어요. 그 뒤의 작업은 한 번 더 눌러야 커밋돼요.'))
      if (this.userTx === 'open') this.userTx = false
      if (this.dialect === 'mssql') await this.execRaw(`IF @@TRANCOUNT > 0 ${word} TRANSACTION`, [])
      else if (this.dialect === 'mysql' || this.dialect === 'oracle' || this.dialect === 'firebird') await this.execRaw(word, [])
      else if (this.dialect === 'clickhouse') return
      else if (this.txOpen) {
        await this.execRaw(word, [])
        this.txOpen = false
      }
    })
  }

  /** Read-only connection, enforced server-side too (SQL Server/Oracle have no session setting, so only the main process statement check; ClickHouse/DuckDB handled in their drivers) */
  async applyReadOnly() {
    const sql: Partial<Record<Dialect, string>> = { mysql: 'SET SESSION TRANSACTION READ ONLY', postgres: 'SET default_transaction_read_only = on', sqlite: 'PRAGMA query_only = ON' }
    const s = sql[this.dialect]
    if (s) await this.exec(s)
  }

  query(sql: string, params: Cell[] = [], binLimit = 64) {
    return this.lock(() => this.queryRaw(sql, params, binLimit))
  }

  exec(sql: string, params: Cell[] = []) {
    return this.lock(() => this.execRaw(sql, params))
  }

  stream(sql: string, onColumns: OnColumns, onRows: OnRows) {
    return this.lock(() => this.streamRaw(sql, onColumns, onRows))
  }

  /** Runs statements in one transaction, rolled back on failure (ClickHouse has none, so sequential) */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.lock(async () => {
      const tx: Tx = {
        exec: (s, p) => this.execRaw(s, p ?? []),
        query: (s, p) => this.queryRaw(s, p ?? [], 64),
        insertMany: (ref, cols, rows) => this.insertManyRaw(ref, cols, rows),
      }
      if (!features(this.dialect).transactions) return fn(tx)
      const begin = beginSql(this.dialect)
      if (begin) await this.execRaw(begin, [])
      this.inTransaction = true
      try {
        const r = await fn(tx)
        await this.execRaw('COMMIT', [])
        return r
      } catch (e) {
        try {
          await this.execRaw('ROLLBACK', [])
        } catch {
          // Connection may be gone; report the original error
        }
        throw e
      } finally {
        this.inTransaction = false
      }
    })
  }

  /**
   * Row edits on an editor connection: `check` only reads, then `change` writes. On autocommit they get their own transaction.
   * Inside the user's transaction they join it (undone up to a savepoint on failure) and stay uncommitted
   */
  async edit<T>(check: (tx: Tx) => Promise<void>, change: (tx: Tx) => Promise<T>): Promise<{ value: T; committed: boolean }> {
    if (!(await this.inUserTx())) {
      return { value: await this.transaction(async (tx) => { await check(tx); return change(tx) }), committed: true }
    }
    return this.lock(async () => {
      const tx: Tx = {
        exec: (s, p) => this.execRaw(s, p ?? []),
        query: (s, p) => this.queryRaw(s, p ?? [], 64),
        insertMany: (ref, cols, rows) => this.insertManyRaw(ref, cols, rows),
      }
      const own = this.dialect === 'postgres' || this.dialect === 'sqlite' || this.dialect === 'duckdb'
      if (this.manual && own && !this.txOpen) {
        await this.execRaw('BEGIN', [])
        this.txOpen = true
      }
      const sp = savepoint(this.dialect)
      const undo = async () => {
        if (!sp) return
        await this.execRaw(sp.undo, []).catch(() => undefined)
        if (sp.release) await this.execRaw(sp.release, []).catch(() => undefined)
      }
      // PostgreSQL: a failed read would abort the user's transaction too. SQL Server: the first read opens the transaction SAVE needs
      const late = this.dialect === 'mssql'
      if (sp && !late) await this.execRaw(sp.set, [])
      try {
        await check(tx)
      } catch (e) {
        if (!late) await undo()
        throw e
      }
      if (sp && late) await this.execRaw(sp.set, [])
      try {
        const value = await change(tx)
        if (sp?.release) await this.execRaw(sp.release, [])
        return { value, committed: false }
      } catch (e) {
        await undo()
        throw e
      }
    })
  }

  /** Really runs statements but always undoes them: in a transaction of its own, or up to a savepoint inside the user's */
  async dryRun<T>(fn: (tx: DryTx) => Promise<T>): Promise<T> {
    const d = this.dialect
    const joined = (await this.inUserTx()) && (d !== 'mssql' || Number((await this.query('SELECT @@TRANCOUNT')).rows[0]?.[0]) > 0)
    const sp = savepoint(d)
    return this.lock(async () => {
      const tx: DryTx = {
        run: (s, n) => this.runRaw(s, n),
        exec: (s) => this.execRaw(s, []),
        query: (s) => this.queryRaw(s, [], 64),
        drain: async (s) => void (await this.streamRaw(s, () => undefined, async () => undefined)),
      }
      const mine = !joined || ((d === 'postgres' || d === 'sqlite' || d === 'duckdb') && this.manual && !this.txOpen)
      if (!mine && !sp) throw new Error(t('커밋하지 않은 작업이 있어서 실제로 실행해 볼 수 없어요 (이 DB는 일부만 되돌리지 못해요). 커밋하거나 롤백한 뒤 다시 해 주세요.'))
      const begin = mine ? beginSql(d) : sp!.set
      if (begin) await this.execRaw(begin, [])
      const before = this.inTransaction
      this.inTransaction = true
      try {
        return await fn(tx)
      } finally {
        this.inTransaction = before
        if (d === 'mssql') await this.execRaw(mine ? 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' : `IF @@TRANCOUNT > 0 AND XACT_STATE() = 1 ${sp!.undo}`, []).catch(() => undefined)
        else if (mine) await this.execRaw('ROLLBACK', []).catch(() => undefined)
        else {
          await this.execRaw(sp!.undo, []).catch(() => undefined)
          if (sp!.release) await this.execRaw(sp!.release, []).catch(() => undefined)
        }
      }
    })
  }

  private async inUserTx(): Promise<boolean> {
    if (this.manual) return true
    if (this.dialect === 'mssql') {
      // 2 = IMPLICIT_TRANSACTIONS
      const r = (await this.query('SELECT @@TRANCOUNT, @@OPTIONS & 2')).rows[0]
      return Number(r?.[0]) > 0 || Number(r?.[1]) > 0
    }
    return this.userTx !== false
  }
}

/** SAVEPOINT syntax per DB (DuckDB has none) */
/** What a statement that is going to be undone may use */
export interface DryTx {
  run(sql: string, maxRows: number): Promise<StatementResult[]>
  exec(sql: string): Promise<number | null>
  query(sql: string): Promise<Rows>
  /** Reads every row and throws it away */
  drain(sql: string): Promise<void>
}

function savepoint(d: Dialect): { set: string; undo: string; release: string } | null {
  if (d === 'duckdb') return null
  if (d === 'mssql') return { set: 'SAVE TRANSACTION dboard_edit', undo: 'ROLLBACK TRANSACTION dboard_edit', release: '' }
  return { set: 'SAVEPOINT dboard_edit', undo: 'ROLLBACK TO SAVEPOINT dboard_edit', release: d === 'oracle' ? '' : 'RELEASE SAVEPOINT dboard_edit' }
}

export interface MetaOptions {
  showSystem: boolean
}

export const routineParam = (name: string, type: string, mode: ArgMode, def: Cell = null, more: Partial<RoutineParam> = {}): RoutineParam =>
  ({ name, type, mode, optional: def !== null, default: def === null ? '' : str(def).trim(), ...more })

export interface DriverModule {
  dialect: Dialect
  /** PostgreSQL: needs a separate connection per DB */
  perDatabase: boolean
  defaultDatabase(config: ConnectionConfig): string
  open(o: OpenOptions): Promise<Session>
  version(s: Session): Promise<string>
  databases(s: Session, o: MetaOptions): Promise<DatabaseList>
  schemas(s: Session, db: string, o: MetaOptions): Promise<string[]>
  objects(s: Session, db: string, schema: string, o: MetaOptions): Promise<DbObject[]>
  columns(s: Session, ref: TableRef): Promise<ColumnInfo[]>
  indexes(s: Session, ref: TableRef): Promise<IndexInfo[]>
  ddl(s: Session, ref: TableRef, kind: ObjectKind): Promise<string>
  foreignKeys(s: Session, ref: TableRef): Promise<ForeignKeyInfo[]>
  /** All foreign keys in one DB/schema with a single query (none for DBs without foreign keys) */
  schemaForeignKeys?(s: Session, db: string, schema: string): Promise<SchemaForeignKey[]>
  completion(s: Session, db: string, schema: string): Promise<Record<string, string[]>>
  /** Name search within one DB; like is '%text%' with \ escaping % and _ */
  searchNames(s: Session, db: string, like: string, o: MetaOptions): Promise<SearchHit[]>
  /** Users and grants (null for SQLite) */
  users: null | {
    list(s: Session): Promise<DbUser[]>
    grants(s: Session, name: string, host: string, db: string): Promise<string[]>
  }
  /** Server status (null for SQLite) */
  stats: null | ((s: Session) => Promise<Omit<ServerStats, 'at'>>)
  /** Table partitions (null if none) */
  partitions?: (s: Session, ref: TableRef) => Promise<TablePartitions>
  tablespaces?: (s: Session) => Promise<TablespaceInfo[]>
  /** Lock waits (only DBs with features.locks) */
  locks?: (s: Session) => Promise<LockWait[]>
  /** Session manager (null for SQLite) */
  sessions: null | {
    list(s: Session): Promise<ServerSession[]>
    /** queryOnly: cancel only the running query (not possible on SQL Server) */
    kill(s: Session, id: string, queryOnly: boolean): Promise<void>
  }
  extras(s: Session, db: string, schema: string): Promise<ExtraObject[]>
  /** Object source (CREATE statement); id comes from extras */
  source(s: Session, db: string, schema: string, kind: ExtraKind, id: string): Promise<string>
  /** Parameters of a procedure/function (every member for a package); id comes from extras */
  routines?(s: Session, db: string, schema: string, kind: ExtraKind, id: string): Promise<RoutineInfo[]>
  /** Table design: columns (defaults are SQL expressions), primary key, indexes (excluding the PK), foreign keys (ON DELETE/UPDATE) */
  design(s: Session, ref: TableRef): Promise<TableDesign>
  /** Non-SQL DBs (Redis, MongoDB): the driver reads table data and counts itself (filter is in the DB's own language; MongoDB takes a find-filter object) */
  nosql?: {
    data(s: Session, ref: TableRef, q: DataQuery): Promise<{ columns: ResultColumn[]; rows: Cell[][]; hasMore: boolean; nosql: NosqlPage }>
    count(s: Session, ref: TableRef, filter: string): Promise<number>
    change(s: Session, ref: TableRef, changes: NosqlChange[], dry: boolean): Promise<NosqlDone>
    action(s: Session, ref: TableRef, action: NosqlAction, dry: boolean): Promise<string[]>
    /** Returns the number of rows written */
    export(s: Session, ref: TableRef, filter: string, order: SortKey[], file: string, o: CsvWriteOptions): Promise<number>
    /** Redis only: many keys in one file that can be loaded again */
    exportKeys?(s: Session, pattern: string, file: string, cancelled?: () => boolean): Promise<{ rows: number; skipped: number }>
    /** Document DBs only */
    doc?: {
      read(s: Session, ref: TableRef, id: string): Promise<NosqlDoc>
      value(s: Session, ref: TableRef, id: string, field: string): Promise<{ text: string; kind: string }>
      save(s: Session, ref: TableRef, id: string | null, text: string, before: string): Promise<number>
    }
  }
}

export function fkAction(v: string): FkAction {
  const u = v.trim().toUpperCase().replace(/_/g, ' ')
  const code: Record<string, FkAction> = { A: 'NO ACTION', R: 'RESTRICT', C: 'CASCADE', N: 'SET NULL', D: 'SET DEFAULT' }
  if (code[u]) return code[u]
  return (['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'] as const).find((a) => a === u) ?? 'NO ACTION'
}

export const str = (v: Cell | undefined): string => (v === null || v === undefined ? '' : typeof v === 'object' ? '' : String(v))
export const bool = (v: Cell | undefined): boolean => v === true || v === 1 || v === '1' || v === 'YES' || v === 't' || v === 'true'

export function groupColumns(rows: Cell[][]): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const r of rows) (out[str(r[0])] ??= []).push(str(r[1]))
  return out
}

/** FK rows [name, column, ref schema (DB for MySQL), ref table, ref column] to ForeignKeyInfo[] */
export function groupForeignKeys(rows: Cell[][], target: (schemaOrDb: string, table: string) => TableRef): ForeignKeyInfo[] {
  const map = new Map<string, ForeignKeyInfo>()
  for (const r of rows) {
    const name = str(r[0])
    let fk = map.get(name)
    if (!fk) {
      fk = { name, columns: [], ref: target(str(r[2]), str(r[3])), refColumns: [] }
      map.set(name, fk)
    }
    fk.columns.push(str(r[1]))
    fk.refColumns.push(str(r[4]))
  }
  return [...map.values()]
}

/** Rows [table, name, column, ref schema (DB for MySQL), ref table, ref column] → foreign keys per table */
export function groupSchemaForeignKeys(rows: Cell[][], target: (schemaOrDb: string, table: string) => TableRef): SchemaForeignKey[] {
  const byTable = new Map<string, Cell[][]>()
  for (const r of rows) {
    const table = str(r[0])
    let list = byTable.get(table)
    if (!list) byTable.set(table, (list = []))
    list.push(r.slice(1))
  }
  return [...byTable].flatMap(([table, list]) => groupForeignKeys(list, target).map((fk) => ({ table, ...fk })))
}

/** Design FK rows [name, column, ref schema (DB for MySQL), ref table, ref column, ON UPDATE, ON DELETE] to DesignForeignKey[] */
export function groupDesignFks(rows: Cell[][]): DesignForeignKey[] {
  const map = new Map<string, DesignForeignKey>()
  for (const r of rows) {
    const name = str(r[0])
    let fk = map.get(name)
    if (!fk) {
      fk = { name, columns: [], refSchema: str(r[2]), refTable: str(r[3]), refColumns: [], onUpdate: fkAction(str(r[5])), onDelete: fkAction(str(r[6])), orig: name }
      map.set(name, fk)
    }
    fk.columns.push(str(r[1]))
    fk.refColumns.push(str(r[4]))
  }
  return [...map.values()]
}

/** Design index rows [name, unique, column, is UNIQUE constraint] to DesignIndex[] (exclude the primary key) */
export function groupDesignIndexes(rows: Cell[][], expr: string): DesignIndex[] {
  const map = new Map<string, DesignIndex>()
  for (const r of rows) {
    const name = str(r[0])
    let ix = map.get(name)
    if (!ix) {
      ix = { name, unique: bool(r[1]), columns: [], orig: name, ...(bool(r[3]) ? { constraint: true } : {}) }
      map.set(name, ix)
    }
    ix.columns.push(r[2] === null ? expr : str(r[2]))
  }
  return [...map.values()]
}

/** Index rows [name, unique, primary, column] to IndexInfo[] */
export function groupIndexes(rows: Cell[][]): IndexInfo[] {
  const map = new Map<string, IndexInfo>()
  for (const r of rows) {
    const name = str(r[0])
    let ix = map.get(name)
    if (!ix) {
      ix = { name, unique: bool(r[1]), primary: bool(r[2]), columns: [] }
      map.set(name, ix)
    }
    ix.columns.push(str(r[3]))
  }
  return [...map.values()].sort((a, b) => Number(b.primary) - Number(a.primary) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

export const elapsed = (t0: number) => Math.round((performance.now() - t0) * 10) / 10
