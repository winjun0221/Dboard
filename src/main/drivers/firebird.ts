// Firebird 3.0 to 5.0 (node-firebird: pure JS wire protocol, no client library)
// Explorer: one DB file (server path or alias), then tables/views; no schemas until 6.0
// The driver opens transactions: autocommit opens and commits per statement; manual commit, transaction() and SET TRANSACTION keep one open until COMMIT/ROLLBACK
// DDL is rollbackable, but rows cannot be inserted into a table created in the same transaction until it is committed
import { attachAsync, ISOLATION_READ_COMMITTED, ISOLATION_REPEATABLE_READ, ISOLATION_SERIALIZABLE, WIRE_CRYPT_REQUIRED, type Database, type Statement, type Transaction, type TransactionOptions } from 'node-firebird'
import { designSql, FB_DDL_TX } from '../../shared/alter'
import { unwrapCheck } from '../../shared/check'
import { quoteIdent } from '../../shared/dialect'
import type { ArgMode, RoutineInfo } from '../../shared/routine'
import { t } from '../../shared/i18n'
import type { Cell, ColumnInfo, DbObject, DesignIndex, ExtraKind, ExtraObject, IndexInfo, ResultColumn, SearchHit, StatementResult, TableDesign, TableRef } from '../../shared/types'
import { toCell, toParam } from '../values'
import { errorMessage } from '../errors'
import { bool, elapsed, fkAction, groupColumns, groupForeignKeys, groupSchemaForeignKeys, routineParam, Session, str, type DriverModule, type OnColumns, type OnRows, type Rows } from './base'

const q = (n: string) => quoteIdent('firebird', n)
const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** Result column info (driver's internal XSQLVAR; lowest type bit marks nullable) */
interface FbVar {
  type: number
  subType?: number
  scale?: number
  length?: number
  alias?: string
  field?: string
}
type FbStatement = Statement & { type: number; output: FbVar[]; plan?: string }
type BlobFetch = (tx: Transaction, cb: (err: Error | null, name: string, ev: NodeJS.EventEmitter) => void) => void
type TextBlobFetch = (tx: Transaction) => Promise<unknown>

// isc_info_sql_stmt_*: 1 SELECT, 2 INSERT, 3 UPDATE, 4 DELETE, 5 DDL, 8 EXECUTE PROCEDURE, 12 SELECT ... FOR UPDATE
const STMT_SELECT = new Set([1, 12])
const STMT_DML = new Set([2, 3, 4])
const DML_HEAD = /^\s*(INSERT|UPDATE|DELETE|MERGE)\b/i

const SQL_TYPE: Record<number, string> = {
  452: 'CHAR', 448: 'VARCHAR', 500: 'SMALLINT', 496: 'INTEGER', 580: 'BIGINT', 32752: 'INT128', 482: 'FLOAT', 480: 'DOUBLE PRECISION', 530: 'DOUBLE PRECISION',
  570: 'DATE', 560: 'TIME', 510: 'TIMESTAMP', 32756: 'TIME WITH TIME ZONE', 32750: 'TIME WITH TIME ZONE', 32754: 'TIMESTAMP WITH TIME ZONE', 32748: 'TIMESTAMP WITH TIME ZONE',
  520: 'BLOB', 32764: 'BOOLEAN', 32760: 'DECFLOAT(16)', 32762: 'DECFLOAT(34)', 32766: 'NULL', 540: 'ARRAY',
}
const TZ_TYPES = new Set([32756, 32750, 32754, 32748])
const DATE_TYPES = new Set([570, 560, 510])
const INT_TYPES: Record<number, number> = { 500: 4, 496: 9, 580: 18, 32752: 38 }

const base = (v: FbVar) => v.type & ~1

function varType(v: FbVar): string {
  const b = base(v)
  const scale = -(v.scale ?? 0)
  if (INT_TYPES[b] && scale > 0) return `NUMERIC(${INT_TYPES[b]},${scale})`
  const name = SQL_TYPE[b] ?? String(b)
  // Text types: subType is the character set (1 OCTETS = bytes, 4 UTF8 = 4 bytes per char)
  if (b === 452 || b === 448) return v.subType === 1 ? `${name}(${v.length ?? 0}) CHARACTER SET OCTETS` : `${name}(${v.subType === 4 ? Math.floor((v.length ?? 0) / 4) : v.length ?? 0})`
  if (b === 520) return v.subType === 1 ? 'BLOB SUB_TYPE TEXT' : 'BLOB SUB_TYPE BINARY'
  return name
}

/** Drops trailing zeros, e.g. 06:21:46.8030 becomes 06:21:46.803 */
const trimFraction = (s: string) => s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')

function formatLocal(d: Date, withDate: boolean): string {
  const ms = d.getMilliseconds()
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${ms ? '.' + pad(ms, 3) : ''}`
  const off = -d.getTimezoneOffset()
  const zone = `${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  return `${withDate ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` : ''}${time} ${zone}`
}

function readBlob(fetch: BlobFetch, tx: Transaction): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    fetch(tx, (err, _name, ev) => {
      if (err) return reject(err)
      const parts: Buffer[] = []
      ev.on('data', (c: Buffer) => parts.push(c))
      ev.on('end', () => resolve(Buffer.concat(parts)))
      ev.on('error', reject)
    })
  })
}

async function fbCell(v: unknown, x: FbVar | undefined, tx: Transaction, binLimit: number): Promise<Cell> {
  if (v === null || v === undefined) return null
  const b = x ? base(x) : 0
  if (typeof v === 'function') {
    // Text BLOBs (blobAsText) come as a function returning a Promise of text; others as a callback-style byte stream
    if (x?.subType === 1) {
      const r = (await (v as TextBlobFetch)(tx)) as { value?: unknown }
      return r.value === null || r.value === undefined ? null : typeof r.value === 'string' ? r.value : toCell(r.value, binLimit)
    }
    return toCell(await readBlob(v as BlobFetch, tx), binLimit)
  }
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null
    if (TZ_TYPES.has(b)) return formatLocal(v, b === 32754 || b === 32748)
    return toCell(v, binLimit)
  }
  if (typeof v === 'string' && DATE_TYPES.has(b)) return trimFraction(v)
  return toCell(v, binLimit)
}

async function fbRows(rows: unknown[][], vars: FbVar[], tx: Transaction, binLimit: number): Promise<Cell[][]> {
  const out: Cell[][] = []
  for (const r of rows) {
    const row: Cell[] = []
    for (let i = 0; i < r.length; i++) row.push(await fbCell(r[i], vars[i], tx, binLimit))
    out.push(row)
  }
  return out
}

const columnsOf = (vars: FbVar[]): ResultColumn[] => vars.map((v) => ({ name: v.alias || v.field || '', type: varType(v) }))

const varsOfFields = (fields: { type: number; subType?: number; scale?: number; length?: number; alias?: string; field?: string }[]): FbVar[] => fields.map((f) => ({ ...f }))

type FbError = Error & { gdscode?: number }

function fbError(e: unknown): Error {
  if (!(e instanceof Error)) return new Error(String(e))
  let msg = errorMessage(e)
  // Structure cannot change while another connection uses (has compiled) the table, index or procedure
  if (/\bis in use\b/i.test(msg)) msg += '\n' + t('다른 연결(편집기 탭 등)이 이 개체를 쓰고 있어요. 그 연결을 끊거나 탭을 닫은 뒤 다시 해 보세요.')
  const err = new Error(msg) as FbError
  const code = (e as FbError).gdscode
  if (code !== undefined) err.gdscode = code
  ;(err as { code?: unknown }).code = (e as { code?: unknown }).code
  return err
}

/** Strips the trailing ; (PSQL is sent only up to END) */
export function firebirdStatement(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '').trim()
}

const TX_END = /^\s*(COMMIT|ROLLBACK)(\s+WORK)?\s*;?\s*$/i
const TX_START = /^\s*SET\s+TRANSACTION\b([\s\S]*)$/i

export function firebirdTxOptions(spec: string, readOnly = false): TransactionOptions {
  const u = spec.toUpperCase().replace(/\s+/g, ' ')
  const isolation = /SNAPSHOT TABLE STABILITY|SERIALIZABLE/.test(u) ? ISOLATION_SERIALIZABLE : /SNAPSHOT|REPEATABLE READ/.test(u) ? ISOLATION_REPEATABLE_READ : ISOLATION_READ_COMMITTED
  const timeout = /LOCK TIMEOUT (\d+)/.exec(u)
  return { isolation, readOnly: readOnly || /\bREAD ONLY\b/.test(u), wait: !/\bNO WAIT\b/.test(u), ...(timeout ? { waitTimeout: Number(timeout[1]) } : {}) }
}

export class FirebirdSession extends Session {
  readonly dialect = 'firebird' as const
  private tx: Transaction | null = null
  /** Transaction opened by SET TRANSACTION (no autocommit until COMMIT/ROLLBACK) */
  private explicit = false
  private readOnly = false

  constructor(private db: Database, readonly database: string, readonly engine: string) {
    super()
  }

  private get autoCommit() {
    return !(this.manualCommit || this.inTransaction || this.explicit)
  }

  private async txn(): Promise<Transaction> {
    if (!this.tx) this.tx = await this.db.transactionAsync({ isolation: ISOLATION_READ_COMMITTED, readOnly: this.readOnly })
    return this.tx
  }

  private async end(commit: boolean) {
    const tx = this.tx
    this.tx = null
    this.explicit = false
    if (tx) await (commit ? tx.commitAsync() : tx.rollbackAsync())
  }

  private async within<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    const tx = await this.txn()
    try {
      const r = await fn(tx)
      if (this.autoCommit) await this.end(true)
      return r
    } catch (e) {
      if (this.autoCommit) await this.end(false).catch(() => undefined)
      throw fbError(e)
    }
  }

  /** COMMIT/ROLLBACK/SET TRANSACTION are handled via the driver transaction, not sent to the server; returns true if handled */
  private async control(text: string): Promise<boolean> {
    const m = TX_END.exec(text)
    if (m) {
      try {
        await this.end(m[1].toUpperCase() === 'COMMIT')
      } catch (e) {
        throw fbError(e)
      }
      return true
    }
    const st = TX_START.exec(text)
    if (st) {
      // Like isql: an open transaction must be ended first
      if (this.tx) throw new Error(t('트랜잭션이 이미 열려 있어요. COMMIT이나 ROLLBACK 뒤에 SET TRANSACTION을 써 주세요'))
      try {
        this.tx = await this.db.transactionAsync(firebirdTxOptions(st[1], this.readOnly))
      } catch (e) {
        throw fbError(e)
      }
      this.explicit = true
      return true
    }
    return false
  }

  /** Prepared statement with XSQLVAR (EXECUTE BLOCK ... RETURNS also gives a cursor like SELECT) */
  private async prepare(tx: Transaction, sql: string): Promise<FbStatement> {
    return (await tx.newStatementAsync(sql)) as FbStatement
  }

  protected async runRaw(sql: string, maxRows: number): Promise<StatementResult[]> {
    const t0 = performance.now()
    const text = firebirdStatement(sql)
    if (await this.control(text)) return [{ sql, columns: null, rows: [], truncated: false, affected: null, ms: elapsed(t0) }]
    return this.within(async (tx) => {
      const st = await this.prepare(tx, text)
      const type = st.type
      if (STMT_SELECT.has(type)) {
        try {
          await st.executeAsync(tx, [])
          const raw: unknown[][] = []
          for (;;) {
            const f = (await st.fetchAsync(tx, Math.min(1000, maxRows + 1 - raw.length))) as { data: unknown[][]; fetched: boolean }
            raw.push(...f.data)
            if (f.fetched || raw.length > maxRows) break
          }
          const truncated = raw.length > maxRows
          return [{ sql, columns: columnsOf(st.output), rows: await fbRows(raw.slice(0, maxRows), st.output, tx, 64), truncated, affected: null, ms: elapsed(t0) }]
        } finally {
          await st.dropAsync().catch(() => undefined)
        }
      }
      await st.dropAsync().catch(() => undefined)
      // Re-prepare and run to get the affected row count (EXECUTE PROCEDURE and RETURNING return one row)
      const r = await tx.executeAsync(text, [], { withMeta: true })
      const vars = varsOfFields(r.fields ?? [])
      const one = r.rows === undefined ? null : Array.isArray(r.rows) && Array.isArray(r.rows[0]) ? (r.rows as unknown[][]) : [r.rows as unknown[]]
      // The server reports INSERT ... RETURNING as EXECUTE PROCEDURE (8), so the text is checked too
      const affected = STMT_DML.has(type) || DML_HEAD.test(text) ? (r.affectedRows ?? null) : null
      if (one && vars.length) return [{ sql, columns: columnsOf(vars), rows: await fbRows(one, vars, tx, 64), truncated: false, affected, ms: elapsed(t0) }]
      return [{ sql, columns: null, rows: [], truncated: false, affected, ms: elapsed(t0) }]
    })
  }

  protected async queryRaw(sql: string, params: Cell[], binLimit: number): Promise<Rows> {
    const text = firebirdStatement(sql)
    return this.within(async (tx) => {
      const r = await tx.executeAsync(text, params.map(toParam), { withMeta: true })
      const vars = varsOfFields(r.fields ?? [])
      const rows = r.rows === undefined ? [] : Array.isArray(r.rows) && (r.rows.length === 0 || Array.isArray(r.rows[0])) ? (r.rows as unknown[][]) : [r.rows as unknown[]]
      return { columns: columnsOf(vars), rows: await fbRows(rows, vars, tx, binLimit) }
    })
  }

  protected async execRaw(sql: string, params: Cell[]): Promise<number | null> {
    const text = firebirdStatement(sql)
    if (await this.control(text)) return null
    return this.within(async (tx) => {
      const r = await tx.queryAsync(text, params.map(toParam), { withMeta: true })
      return r.recordCounts ? r.affectedRows : null
    })
  }

  protected async streamRaw(sql: string, onColumns: OnColumns, onRows: OnRows): Promise<number> {
    const text = firebirdStatement(sql)
    return this.within(async (tx) => {
      const st = await this.prepare(tx, text)
      let total = 0
      try {
        onColumns(columnsOf(st.output))
        if (!STMT_SELECT.has(st.type)) {
          await st.executeAsync(tx, [])
          return 0
        }
        await st.executeAsync(tx, [])
        for (;;) {
          const f = (await st.fetchAsync(tx, 1000)) as { data: unknown[][]; fetched: boolean }
          if (f.data.length) {
            total += f.data.length
            await onRows(await fbRows(f.data, st.output, tx, Infinity))
          }
          if (f.fetched) return total
        }
      } finally {
        await st.dropAsync().catch(() => undefined)
      }
    })
  }

  /** No multi-row VALUES, so prepare one INSERT and run it per row */
  protected async insertManyRaw(ref: TableRef, columns: string[], rows: Cell[][]): Promise<number> {
    if (!columns.length || !rows.length) return 0
    const sql = `INSERT INTO ${q(ref.table)} (${columns.map(q).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
    return this.within(async (tx) => {
      const st = await this.prepare(tx, sql)
      try {
        for (const r of rows) await st.executeAsync(tx, columns.map((_, i) => toParam(r[i] ?? null)))
        return rows.length
      } finally {
        await st.dropAsync().catch(() => undefined)
      }
    })
  }

  /** Execution plan without running the statement: the PLAN text the server returns on prepare */
  async plan(sql: string): Promise<string> {
    return this.lock(() =>
      this.within(async (tx) => {
        const cnx = (tx as unknown as { connection: { prepare(tx: Transaction, sql: string, plan: boolean, cb: (err: Error | null, st: FbStatement) => void): void } }).connection
        const st = await new Promise<FbStatement>((resolve, reject) => cnx.prepare(tx, firebirdStatement(sql), true, (err, s) => (err ? reject(err) : resolve(s))))
        try {
          return (st.plan ?? '').trim()
        } finally {
          await st.dropAsync().catch(() => undefined)
        }
      }),
    )
  }

  async applyReadOnly() {
    this.readOnly = true
  }

  async cancel(): Promise<void> {
    await this.db.cancelAsync().catch(() => undefined)
  }

  async close(): Promise<void> {
    await this.end(false).catch(() => undefined)
    await this.db.detachAsync().catch(() => undefined)
  }

  async useDatabase(db: string): Promise<boolean> {
    return !db || db === this.database
  }

  async setSchema(): Promise<void> {
  }
}

function fieldType(x: Cell[], at: number): string {
  const type = Number(x[at])
  const sub = Number(x[at + 1] ?? 0)
  const len = Number(x[at + 2] ?? 0)
  const charLen = x[at + 3] === null ? null : Number(x[at + 3])
  const prec = x[at + 4] === null ? 0 : Number(x[at + 4])
  const scale = -Number(x[at + 5] ?? 0)
  const charset = x[at + 6] === null ? null : Number(x[at + 6])
  switch (type) {
    case 7:
    case 8:
    case 16:
    case 26: {
      const ints: Record<number, [string, number]> = { 7: ['SMALLINT', 4], 8: ['INTEGER', 9], 16: ['BIGINT', 18], 26: ['INT128', 38] }
      if (sub === 1 || sub === 2 || scale > 0) return `${sub === 2 ? 'DECIMAL' : 'NUMERIC'}(${prec || ints[type][1]},${scale})`
      return ints[type][0]
    }
    case 10:
      return 'FLOAT'
    case 27:
      return 'DOUBLE PRECISION'
    case 24:
      return 'DECFLOAT(16)'
    case 25:
      return 'DECFLOAT(34)'
    case 12:
      return 'DATE'
    case 13:
      return 'TIME'
    case 28:
      return 'TIME WITH TIME ZONE'
    case 35:
      return 'TIMESTAMP'
    case 29:
      return 'TIMESTAMP WITH TIME ZONE'
    case 23:
      return 'BOOLEAN'
    case 14:
    case 37:
    case 40: {
      const name = type === 14 ? 'CHAR' : 'VARCHAR'
      if (charset === 1) return `${name}(${len}) CHARACTER SET OCTETS`
      return `${name}(${charLen ?? len})`
    }
    case 261:
      return sub === 1 ? 'BLOB SUB_TYPE TEXT' : sub === 0 ? 'BLOB SUB_TYPE BINARY' : `BLOB SUB_TYPE ${sub}`
  }
  return `UNKNOWN(${type})`
}

/** 7 RDB$FIELDS columns (in the order fieldType reads them) */
const FIELD_COLS = (f: string) => `${f}.RDB$FIELD_TYPE, ${f}.RDB$FIELD_SUB_TYPE, ${f}.RDB$FIELD_LENGTH, ${f}.RDB$CHARACTER_LENGTH, ${f}.RDB$FIELD_PRECISION, ${f}.RDB$FIELD_SCALE, ${f}.RDB$CHARACTER_SET_ID`

const COLS_SQL = `SELECT TRIM(rf.RDB$FIELD_NAME), ${FIELD_COLS('f')},
    COALESCE(rf.RDB$NULL_FLAG, f.RDB$NULL_FLAG, 0), COALESCE(rf.RDB$DEFAULT_SOURCE, f.RDB$DEFAULT_SOURCE), rf.RDB$IDENTITY_TYPE, f.RDB$COMPUTED_SOURCE, rf.RDB$DESCRIPTION
  FROM RDB$RELATION_FIELDS rf JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE
  WHERE rf.RDB$RELATION_NAME = ? ORDER BY rf.RDB$FIELD_POSITION`

const defaultExpr = (v: Cell) => (v === null ? '' : str(v).trim().replace(/^DEFAULT\s+/i, '').trim())

/** Server-generated names (INTEG_12, RDB$PRIMARY3, RDB$FOREIGN5, ...); omitted when recreating in another DB so the server names them */
const autoName = (n: string) => /^(INTEG_\d+|RDB\$(PRIMARY|FOREIGN)?\d+)$/.test(n)

async function pkOf(s: Session, table: string): Promise<{ name: string; columns: string[] }> {
  const r = await s.query(
    `SELECT TRIM(rc.RDB$CONSTRAINT_NAME), TRIM(sg.RDB$FIELD_NAME) FROM RDB$RELATION_CONSTRAINTS rc
       JOIN RDB$INDEX_SEGMENTS sg ON sg.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
     WHERE rc.RDB$RELATION_NAME = ? AND rc.RDB$CONSTRAINT_TYPE = 'PRIMARY KEY' ORDER BY sg.RDB$FIELD_POSITION`,
    [table],
  )
  return { name: str(r.rows[0]?.[0]), columns: r.rows.map((x) => str(x[1])) }
}

/** Index rows: name, unique, constraint type, column, expression, descending, constraint name */
async function indexRows(s: Session, table: string) {
  return (await s.query(
    `SELECT TRIM(i.RDB$INDEX_NAME), COALESCE(i.RDB$UNIQUE_FLAG, 0), TRIM(rc.RDB$CONSTRAINT_TYPE), TRIM(sg.RDB$FIELD_NAME), i.RDB$EXPRESSION_SOURCE, COALESCE(i.RDB$INDEX_TYPE, 0), TRIM(rc.RDB$CONSTRAINT_NAME)
     FROM RDB$INDICES i
       LEFT JOIN RDB$INDEX_SEGMENTS sg ON sg.RDB$INDEX_NAME = i.RDB$INDEX_NAME
       LEFT JOIN RDB$RELATION_CONSTRAINTS rc ON rc.RDB$INDEX_NAME = i.RDB$INDEX_NAME
     WHERE i.RDB$RELATION_NAME = ? ORDER BY 1, sg.RDB$FIELD_POSITION`,
    [table],
  )).rows
}

/** FK rows: name, column, '' (schema slot), ref table, ref column, ON UPDATE, ON DELETE */
async function fkRows(s: Session, table: string) {
  return (await s.query(
    `SELECT TRIM(rc.RDB$CONSTRAINT_NAME), TRIM(sg.RDB$FIELD_NAME), '', TRIM(pk.RDB$RELATION_NAME), TRIM(ps.RDB$FIELD_NAME), TRIM(rf.RDB$UPDATE_RULE), TRIM(rf.RDB$DELETE_RULE)
     FROM RDB$RELATION_CONSTRAINTS rc
       JOIN RDB$REF_CONSTRAINTS rf ON rf.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME
       JOIN RDB$RELATION_CONSTRAINTS pk ON pk.RDB$CONSTRAINT_NAME = rf.RDB$CONST_NAME_UQ
       JOIN RDB$INDEX_SEGMENTS sg ON sg.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
       JOIN RDB$INDEX_SEGMENTS ps ON ps.RDB$INDEX_NAME = pk.RDB$INDEX_NAME AND ps.RDB$FIELD_POSITION = sg.RDB$FIELD_POSITION
     WHERE rc.RDB$RELATION_NAME = ? AND rc.RDB$CONSTRAINT_TYPE = 'FOREIGN KEY' ORDER BY 1, sg.RDB$FIELD_POSITION`,
    [table],
  )).rows
}

/** Firebird's RESTRICT (the default) is the same as NO ACTION */
const fbAction = (v: Cell) => (str(v).trim().toUpperCase() === 'RESTRICT' ? 'NO ACTION' : fkAction(str(v)))

async function fbColumns(s: Session, ref: TableRef): Promise<ColumnInfo[]> {
  const r = await s.query(COLS_SQL, [ref.table])
  const pk = new Set((await pkOf(s, ref.table)).columns)
  return r.rows.map((x) => ({
    name: str(x[0]),
    type: fieldType(x, 1),
    nullable: !bool(x[8]),
    default: x[9] === null ? null : defaultExpr(x[9]),
    pk: pk.has(str(x[0])),
    autoIncrement: x[10] !== null,
    comment: str(x[12]),
    ...(x[11] !== null ? { generated: true } : {}),
  }))
}

export function triggerEvent(type: number): string {
  if (type >= 8192 && type < 16384) return ['ON CONNECT', 'ON DISCONNECT', 'ON TRANSACTION START', 'ON TRANSACTION COMMIT', 'ON TRANSACTION ROLLBACK'][type - 8192] ?? ''
  if (type >= 16384) return `${type & 1 ? 'AFTER' : 'BEFORE'} ANY DDL STATEMENT`
  const phase = (type + 1) & 1 ? 'AFTER' : 'BEFORE'
  const acts: string[] = []
  for (let i = 1; i <= 3; i++) {
    const a = ((type + 1) >> (i * 2 - 1)) & 3
    if (a) acts.push(['', 'INSERT', 'UPDATE', 'DELETE'][a])
  }
  return `${phase} ${acts.join(' OR ')}`
}

const body = (src: Cell) => {
  const b = str(src).trim()
  return /^AS\b/i.test(b) ? b : 'AS\n' + b
}

/** PSQL wrapped in SET TERM so it runs as is in isql and the editor */
const psql = (stmts: string[]) => `SET TERM ^ ;\n\n${stmts.map((x) => x.trim() + '^').join('\n\n')}\n\nSET TERM ; ^\n`

function paramText(x: Cell[]): string {
  // x: name, 7 type columns, domain, default, table, column, NOT NULL, mode (1 = TYPE OF)
  const name = str(x[0])
  const domain = str(x[8])
  let type = fieldType(x, 1)
  if (str(x[10]) && str(x[11])) type = `TYPE OF COLUMN ${q(str(x[10]))}.${q(str(x[11]))}`
  else if (domain && !domain.startsWith('RDB$')) type = Number(x[13]) === 1 ? `TYPE OF ${q(domain)}` : q(domain)
  const def = x[9] === null ? '' : ' ' + str(x[9]).trim()
  return `${q(name)} ${type}${bool(x[12]) ? ' NOT NULL' : ''}${def}`
}

const fbParam = (x: Cell[], mode: ArgMode) => routineParam(str(x[0]), fieldType(x, 1), mode, x[9] === null ? null : str(x[9]).trim().replace(/^(=|DEFAULT\b)\s*/i, ''))

const sysFlag = (alias = '') => `COALESCE(${alias}RDB$SYSTEM_FLAG, 0) = 0`

export const firebirdDriver: DriverModule = {
  dialect: 'firebird',
  perDatabase: false,
  defaultDatabase: (c) => c.database,

  async open(o) {
    const database = (o.database || o.config.database).trim()
    if (!database) throw new Error(t('Firebird DB 파일 경로나 별칭을 적어 주세요 (예: /var/lib/firebird/data/shop.fdb)'))
    let db: Database
    try {
      db = (await attachAsync({
        host: o.endpoint.host,
        port: o.endpoint.port,
        database,
        user: o.config.user || 'SYSDBA',
        password: o.password,
        encoding: 'UTF8',
        blobAsText: true,
        numericMode: 'safe',
        dateStrings: true,
        connectTimeout: 15_000,
        // Firebird wire encryption negotiates keys without certificates; with 'use SSL' it is mandatory
        ...(o.config.ssl !== 'off' ? { wireCrypt: WIRE_CRYPT_REQUIRED } : {}),
      })) as Database
    } catch (e) {
      throw fbError(e)
    }
    let engine = ''
    try {
      const r = await db.queryAsync<{ V: string }>("SELECT rdb$get_context('SYSTEM', 'ENGINE_VERSION') AS V FROM RDB$DATABASE")
      engine = str(r[0]?.V ?? '')
    } catch {
      // Before 2.5
    }
    return new FirebirdSession(db, database, engine)
  },

  async version(s) {
    return 'Firebird ' + (s instanceof FirebirdSession && s.engine ? s.engine : '')
  },

  async databases(s) {
    return { databases: [s instanceof FirebirdSession ? s.database : ''], hasSchemas: false, defaultSchema: '' }
  },

  async schemas() {
    return []
  },

  async objects(s, _db, _schema, o) {
    // RDB$RELATION_TYPE: 0 table, 1 view, 2 external table, 3 virtual (MON$), 4/5 global temporary
    const r = await s.query(
      `SELECT TRIM(r.RDB$RELATION_NAME), CASE WHEN r.RDB$VIEW_BLR IS NULL THEN 'table' ELSE 'view' END, r.RDB$DESCRIPTION
       FROM RDB$RELATIONS r WHERE ${o.showSystem ? '1 = 1' : sysFlag('r.')} ORDER BY 1`,
    )
    return r.rows.map((x): DbObject => ({ name: str(x[0]), kind: str(x[1]).trim() === 'view' ? 'view' : 'table', comment: str(x[2]) }))
  },

  columns: fbColumns,

  async indexes(s, ref) {
    const map = new Map<string, IndexInfo>()
    for (const x of await indexRows(s, ref.table)) {
      const name = str(x[0])
      let ix = map.get(name)
      if (!ix) {
        ix = { name, unique: bool(x[1]), primary: str(x[2]) === 'PRIMARY KEY', columns: [] }
        map.set(name, ix)
      }
      if (x[4] !== null) ix.columns.push(str(x[4]).trim())
      else if (x[3] !== null) ix.columns.push(str(x[3]))
    }
    return [...map.values()].sort((a, b) => Number(b.primary) - Number(a.primary) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  },

  async ddl(s, ref, kind) {
    if (kind === 'view') {
      const v = await s.query('SELECT RDB$VIEW_SOURCE FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = ?', [ref.table])
      if (!v.rows.length) throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
      const cols = await s.query('SELECT TRIM(RDB$FIELD_NAME) FROM RDB$RELATION_FIELDS WHERE RDB$RELATION_NAME = ? ORDER BY RDB$FIELD_POSITION', [ref.table])
      return `CREATE OR ALTER VIEW ${q(ref.table)} (${cols.rows.map((x) => q(str(x[0]))).join(', ')}) AS\n${str(v.rows[0][0]).trim()};`
    }
    const x = await firebirdDriver.design(s, ref)
    const comp = await s.query('SELECT TRIM(rf.RDB$FIELD_NAME), f.RDB$COMPUTED_SOURCE FROM RDB$RELATION_FIELDS rf JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE WHERE rf.RDB$RELATION_NAME = ? AND f.RDB$COMPUTED_SOURCE IS NOT NULL', [ref.table])
    const computed = new Map(comp.rows.map((c) => [str(c[0]), str(c[1]).trim()]))
    // For recreating in another DB: omit server-generated constraint names (FKs get fk_table_column names instead), use COMPUTED BY for computed columns
    const forScript: TableDesign = {
      ...x,
      pkName: autoName(x.pkName) ? '' : x.pkName,
      columns: x.columns.map((c) => (computed.has(c.name) ? { ...c, type: `COMPUTED BY ${computed.get(c.name)}`, nullable: true, default: '', generated: false } : c)),
      foreignKeys: x.foreignKeys.map((f) => (autoName(f.name) ? { ...f, name: '' } : f)),
      indexes: x.indexes.map((i) => (i.constraint && autoName(i.name) ? { ...i, name: `uq_${x.name}_${i.columns.join('_')}`.slice(0, 63) } : i)),
    }
    const out = designSql('firebird', { db: ref.db, schema: '' }, null, forScript).statements.filter((st) => st !== FB_DDL_TX && st !== 'COMMIT')
    return out.map((st) => st + ';').join('\n\n')
  },

  async foreignKeys(s, ref) {
    return groupForeignKeys(await fkRows(s, ref.table), (_schema, table) => ({ db: ref.db, schema: '', table }))
  },

  async schemaForeignKeys(s, db) {
    const r = await s.query(
      `SELECT TRIM(rc.RDB$RELATION_NAME), TRIM(rc.RDB$CONSTRAINT_NAME), TRIM(sg.RDB$FIELD_NAME), '', TRIM(pk.RDB$RELATION_NAME), TRIM(ps.RDB$FIELD_NAME)
       FROM RDB$RELATION_CONSTRAINTS rc
         JOIN RDB$REF_CONSTRAINTS rf ON rf.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME
         JOIN RDB$RELATION_CONSTRAINTS pk ON pk.RDB$CONSTRAINT_NAME = rf.RDB$CONST_NAME_UQ
         JOIN RDB$INDEX_SEGMENTS sg ON sg.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
         JOIN RDB$INDEX_SEGMENTS ps ON ps.RDB$INDEX_NAME = pk.RDB$INDEX_NAME AND ps.RDB$FIELD_POSITION = sg.RDB$FIELD_POSITION
       WHERE rc.RDB$CONSTRAINT_TYPE = 'FOREIGN KEY' ORDER BY 1, 2, sg.RDB$FIELD_POSITION`,
    )
    return groupSchemaForeignKeys(r.rows, (_schema, table) => ({ db, schema: '', table }))
  },

  async completion(s) {
    const r = await s.query(
      `SELECT TRIM(rf.RDB$RELATION_NAME), TRIM(rf.RDB$FIELD_NAME) FROM RDB$RELATION_FIELDS rf
         JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = rf.RDB$RELATION_NAME
       WHERE ${sysFlag('r.')} ORDER BY 1, rf.RDB$FIELD_POSITION FETCH FIRST 50000 ROWS ONLY`,
    )
    return groupColumns(r.rows)
  },

  async searchNames(s, db, like, o) {
    const sys = (a: string) => (o.showSystem ? '' : ` AND ${sysFlag(a)}`)
    const m = (col: string) => `UPPER(TRIM(${col})) LIKE UPPER(?) ESCAPE '\\'`
    const objs = await s.query(
      `SELECT 'table', TRIM(r.RDB$RELATION_NAME), CASE WHEN r.RDB$VIEW_BLR IS NULL THEN 'table' ELSE 'view' END FROM RDB$RELATIONS r WHERE ${m('r.RDB$RELATION_NAME')}${sys('r.')}
       UNION ALL SELECT 'procedure', TRIM(p.RDB$PROCEDURE_NAME), '' FROM RDB$PROCEDURES p WHERE ${m('p.RDB$PROCEDURE_NAME')} AND p.RDB$PACKAGE_NAME IS NULL${sys('p.')}
       UNION ALL SELECT 'function', TRIM(f.RDB$FUNCTION_NAME), '' FROM RDB$FUNCTIONS f WHERE ${m('f.RDB$FUNCTION_NAME')} AND f.RDB$PACKAGE_NAME IS NULL${sys('f.')}
       UNION ALL SELECT 'trigger', TRIM(g.RDB$TRIGGER_NAME), '' FROM RDB$TRIGGERS g WHERE ${m('g.RDB$TRIGGER_NAME')}${sys('g.')}
       UNION ALL SELECT 'sequence', TRIM(n.RDB$GENERATOR_NAME), '' FROM RDB$GENERATORS n WHERE ${m('n.RDB$GENERATOR_NAME')}${sys('n.')}
       ORDER BY 2 FETCH FIRST 1000 ROWS ONLY`,
      [like, like, like, like, like],
    )
    const cols = await s.query(
      `SELECT TRIM(rf.RDB$RELATION_NAME), TRIM(rf.RDB$FIELD_NAME), ${FIELD_COLS('f')} FROM RDB$RELATION_FIELDS rf
         JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE
         JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = rf.RDB$RELATION_NAME
       WHERE ${m('rf.RDB$FIELD_NAME')}${sys('r.')} ORDER BY 1, rf.RDB$FIELD_POSITION FETCH FIRST 1000 ROWS ONLY`,
      [like],
    )
    return [
      ...objs.rows.map((x): SearchHit => {
        const k = str(x[0]).trim()
        const kind = (k === 'table' ? str(x[2]).trim() : k) as SearchHit['kind']
        return { db, schema: '', kind, table: kind === 'table' || kind === 'view' ? str(x[1]) : '', name: str(x[1]), extra: '' }
      }),
      ...cols.rows.map((x): SearchHit => ({ db, schema: '', kind: 'column', table: str(x[0]), name: str(x[1]), extra: fieldType(x, 2) })),
    ]
  },

  users: {
    async list(s) {
      const r = await s.query('SELECT TRIM(SEC$USER_NAME), SEC$ADMIN, SEC$ACTIVE, TRIM(SEC$PLUGIN) FROM SEC$USERS ORDER BY 1')
      return r.rows.map((x) => ({ name: str(x[0]), host: '', login: x[2] === null || bool(x[2]), superuser: bool(x[1]) || str(x[0]) === 'SYSDBA', attrs: [str(x[3])].filter(Boolean) }))
    },
    async grants(s, name) {
      const names: Record<string, string> = { S: 'SELECT', I: 'INSERT', U: 'UPDATE', D: 'DELETE', R: 'REFERENCES', X: 'EXECUTE', G: 'USAGE', M: 'ROLE', C: 'CREATE', L: 'ALTER', O: 'DROP' }
      const r = await s.query(
        `SELECT LIST(DISTINCT TRIM(RDB$PRIVILEGE)), TRIM(RDB$RELATION_NAME), MAX(RDB$GRANT_OPTION) FROM RDB$USER_PRIVILEGES
         WHERE RDB$USER = ? AND RDB$USER_TYPE = 8 GROUP BY 2 ORDER BY 2`,
        [name],
      )
      return r.rows.map((x) => {
        const privs = str(x[0]).split(',').map((p) => names[p.trim()] ?? p.trim())
        if (privs.includes('ROLE')) return `ROLE ${str(x[1])}`
        return `${privs.join(', ')} ON ${str(x[1])}${Number(x[2]) > 0 ? ' WITH GRANT OPTION' : ''}`
      })
    },
  },

  stats: async (s) => {
    const r = await s.query(
      `SELECT (SELECT COUNT(*) FROM MON$ATTACHMENTS), (SELECT COUNT(*) FROM MON$STATEMENTS WHERE MON$STATE = 1), (SELECT COUNT(*) FROM MON$TRANSACTIONS),
         io.MON$PAGE_READS, io.MON$PAGE_WRITES, io.MON$PAGE_FETCHES,
         rs.MON$RECORD_SEQ_READS + rs.MON$RECORD_IDX_READS, rs.MON$RECORD_INSERTS + rs.MON$RECORD_UPDATES + rs.MON$RECORD_DELETES,
         d.MON$NEXT_TRANSACTION, d.MON$PAGE_SIZE, d.MON$PAGES, d.MON$ODS_MAJOR || '.' || d.MON$ODS_MINOR, d.MON$CREATION_DATE
       FROM MON$DATABASE d JOIN MON$IO_STATS io ON io.MON$STAT_ID = d.MON$STAT_ID JOIN MON$RECORD_STATS rs ON rs.MON$STAT_ID = d.MON$STAT_ID`,
    )
    const x = r.rows[0] ?? []
    const size = Number(x[9]) * Number(x[10])
    return {
      gauges: { connections: Number(x[0]), active: Number(x[1]), transactionsOpen: Number(x[2]) },
      counters: { transactions: Number(x[8]), rowsRead: Number(x[6]), rowsChanged: Number(x[7]), pageReads: Number(x[3]), pageWrites: Number(x[4]), pageFetches: Number(x[5]) },
      info: { size: Number.isFinite(size) ? String(size) : '', ods: str(x[11]), created: str(x[12]) },
    }
  },

  sessions: {
    async list(s) {
      const r = await s.query(
        `SELECT a.MON$ATTACHMENT_ID, TRIM(a.MON$USER), TRIM(a.MON$REMOTE_ADDRESS), TRIM(a.MON$REMOTE_PROCESS), a.MON$STATE,
           DATEDIFF(SECOND FROM COALESCE(st.MON$TIMESTAMP, a.MON$TIMESTAMP) TO CURRENT_TIMESTAMP), st.MON$SQL_TEXT,
           CASE WHEN a.MON$ATTACHMENT_ID = CURRENT_CONNECTION THEN 1 ELSE 0 END, TRIM(a.MON$REMOTE_PROTOCOL)
         FROM MON$ATTACHMENTS a
           LEFT JOIN MON$STATEMENTS st ON st.MON$ATTACHMENT_ID = a.MON$ATTACHMENT_ID AND st.MON$STATE = 1
         WHERE a.MON$SYSTEM_FLAG = 0 ORDER BY 1`,
      )
      // Several running statements give several rows; take the first per session
      const seen = new Set<string>()
      const out = []
      for (const x of r.rows) {
        const id = str(x[0])
        if (seen.has(id)) continue
        seen.add(id)
        out.push({
          id,
          user: str(x[1]),
          db: '',
          host: str(x[2]),
          app: str(x[3]).split(/[\\/]/).pop() ?? '',
          state: Number(x[4]) === 1 ? 'active' : 'idle',
          seconds: x[5] === null ? null : Number(x[5]),
          query: str(x[6]),
          own: bool(x[7]),
        })
      }
      return out
    },
    async kill(s, id, queryOnly) {
      if (!/^\d+$/.test(id)) throw new Error(t('잘못된 요청'))
      // Deleting from the MON$ table makes the server disconnect (with queryOnly, only the running statement stops)
      await s.exec(queryOnly ? 'DELETE FROM MON$STATEMENTS WHERE MON$ATTACHMENT_ID = ? AND MON$STATE = 1' : 'DELETE FROM MON$ATTACHMENTS WHERE MON$ATTACHMENT_ID = ?', [Number(id)])
    },
  },

  async extras(s) {
    const r = await s.query(
      `SELECT 'procedure', TRIM(RDB$PROCEDURE_NAME), '' FROM RDB$PROCEDURES WHERE ${sysFlag()} AND RDB$PACKAGE_NAME IS NULL
       UNION ALL SELECT 'function', TRIM(RDB$FUNCTION_NAME), '' FROM RDB$FUNCTIONS WHERE ${sysFlag()} AND RDB$PACKAGE_NAME IS NULL
       UNION ALL SELECT 'package', TRIM(RDB$PACKAGE_NAME), '' FROM RDB$PACKAGES WHERE ${sysFlag()}
       UNION ALL SELECT 'trigger', TRIM(g.RDB$TRIGGER_NAME), COALESCE(TRIM(g.RDB$RELATION_NAME), '') FROM RDB$TRIGGERS g WHERE ${sysFlag('g.')}
         AND NOT EXISTS (SELECT 1 FROM RDB$CHECK_CONSTRAINTS c WHERE c.RDB$TRIGGER_NAME = g.RDB$TRIGGER_NAME)
       UNION ALL SELECT 'sequence', TRIM(RDB$GENERATOR_NAME), '' FROM RDB$GENERATORS WHERE ${sysFlag()}
       UNION ALL SELECT 'domain', TRIM(RDB$FIELD_NAME), '' FROM RDB$FIELDS WHERE ${sysFlag()} AND RDB$FIELD_NAME NOT STARTING WITH 'RDB$'
       ORDER BY 2`,
    )
    return r.rows.map((x): ExtraObject => ({ kind: str(x[0]).trim() as ExtraKind, name: str(x[1]), id: str(x[1]), table: str(x[2]), args: '' }))
  },

  async source(s, _db, _schema, kind, id) {
    const notFound = () => new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
    if (kind === 'sequence') {
      const r = await s.query('SELECT RDB$INITIAL_VALUE, RDB$GENERATOR_INCREMENT FROM RDB$GENERATORS WHERE RDB$GENERATOR_NAME = ?', [id])
      const x = r.rows[0]
      if (!x) throw notFound()
      const cur = await s.query(`SELECT GEN_ID(${q(id)}, 0) FROM RDB$DATABASE`)
      return `CREATE SEQUENCE ${q(id)} START WITH ${str(x[0]) || '0'} INCREMENT BY ${str(x[1]) || '1'};\n-- ${t('지금 값: {n}', { n: str(cur.rows[0]?.[0]) })}\nALTER SEQUENCE ${q(id)} RESTART WITH ${str(cur.rows[0]?.[0]) || '0'};`
    }
    if (kind === 'domain') {
      const r = await s.query(`SELECT ${FIELD_COLS('f')}, f.RDB$DEFAULT_SOURCE, f.RDB$VALIDATION_SOURCE, COALESCE(f.RDB$NULL_FLAG, 0) FROM RDB$FIELDS f WHERE f.RDB$FIELD_NAME = ?`, [id])
      const x = r.rows[0]
      if (!x) throw notFound()
      return `CREATE DOMAIN ${q(id)} AS ${fieldType(x, 0)}${x[7] !== null ? ' ' + str(x[7]).trim() : ''}${bool(x[9]) ? ' NOT NULL' : ''}${x[8] !== null ? ' ' + str(x[8]).trim() : ''};`
    }
    if (kind === 'trigger') {
      const r = await s.query('SELECT TRIM(RDB$RELATION_NAME), RDB$TRIGGER_SEQUENCE, RDB$TRIGGER_TYPE, RDB$TRIGGER_SOURCE, COALESCE(RDB$TRIGGER_INACTIVE, 0) FROM RDB$TRIGGERS WHERE RDB$TRIGGER_NAME = ?', [id])
      const x = r.rows[0]
      if (!x) throw notFound()
      const table = x[0] === null ? '' : str(x[0])
      const head = `CREATE OR ALTER TRIGGER ${q(id)}${table ? ` FOR ${q(table)}` : ''}\n${bool(x[4]) ? 'INACTIVE' : 'ACTIVE'} ${triggerEvent(Number(x[2]))} POSITION ${str(x[1]) || '0'}`
      return psql([`${head}\n${body(x[3])}`])
    }
    if (kind === 'procedure') {
      const r = await s.query('SELECT RDB$PROCEDURE_SOURCE FROM RDB$PROCEDURES WHERE RDB$PROCEDURE_NAME = ? AND RDB$PACKAGE_NAME IS NULL', [id])
      if (!r.rows.length) throw notFound()
      const p = await s.query(
        `SELECT TRIM(p.RDB$PARAMETER_NAME), ${FIELD_COLS('f')}, TRIM(p.RDB$FIELD_SOURCE), p.RDB$DEFAULT_SOURCE, TRIM(p.RDB$RELATION_NAME), TRIM(p.RDB$FIELD_NAME), COALESCE(p.RDB$NULL_FLAG, 0), COALESCE(p.RDB$PARAMETER_MECHANISM, 0), p.RDB$PARAMETER_TYPE
         FROM RDB$PROCEDURE_PARAMETERS p JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = p.RDB$FIELD_SOURCE
         WHERE p.RDB$PROCEDURE_NAME = ? AND p.RDB$PACKAGE_NAME IS NULL ORDER BY p.RDB$PARAMETER_TYPE, p.RDB$PARAMETER_NUMBER`,
        [id],
      )
      const ins = p.rows.filter((x) => Number(x[14]) === 0).map(paramText)
      const outs = p.rows.filter((x) => Number(x[14]) === 1).map(paramText)
      const head = `CREATE OR ALTER PROCEDURE ${q(id)}${ins.length ? ` (\n  ${ins.join(',\n  ')}\n)` : ''}${outs.length ? `\nRETURNS (\n  ${outs.join(',\n  ')}\n)` : ''}`
      return psql([`${head}\n${body(r.rows[0][0])}`])
    }
    if (kind === 'function') {
      const r = await s.query('SELECT RDB$FUNCTION_SOURCE, COALESCE(RDB$RETURN_ARGUMENT, 0), COALESCE(RDB$LEGACY_FLAG, 0), COALESCE(RDB$DETERMINISTIC_FLAG, 0), TRIM(RDB$MODULE_NAME), TRIM(RDB$ENTRYPOINT) FROM RDB$FUNCTIONS WHERE RDB$FUNCTION_NAME = ? AND RDB$PACKAGE_NAME IS NULL', [id])
      const f = r.rows[0]
      if (!f) throw notFound()
      if (bool(f[2])) return `-- ${t('외부 함수(UDF): {module} · {entry}', { module: str(f[4]), entry: str(f[5]) })}`
      const a = await s.query(
        `SELECT TRIM(a.RDB$ARGUMENT_NAME), COALESCE(f.RDB$FIELD_TYPE, a.RDB$FIELD_TYPE), COALESCE(f.RDB$FIELD_SUB_TYPE, a.RDB$FIELD_SUB_TYPE), COALESCE(f.RDB$FIELD_LENGTH, a.RDB$FIELD_LENGTH),
           COALESCE(f.RDB$CHARACTER_LENGTH, a.RDB$CHARACTER_LENGTH), COALESCE(f.RDB$FIELD_PRECISION, a.RDB$FIELD_PRECISION), COALESCE(f.RDB$FIELD_SCALE, a.RDB$FIELD_SCALE), COALESCE(f.RDB$CHARACTER_SET_ID, a.RDB$CHARACTER_SET_ID),
           TRIM(a.RDB$FIELD_SOURCE), a.RDB$DEFAULT_SOURCE, TRIM(a.RDB$RELATION_NAME), TRIM(a.RDB$FIELD_NAME), COALESCE(a.RDB$NULL_FLAG, 0), COALESCE(a.RDB$ARGUMENT_MECHANISM, 0), a.RDB$ARGUMENT_POSITION
         FROM RDB$FUNCTION_ARGUMENTS a LEFT JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = a.RDB$FIELD_SOURCE
         WHERE a.RDB$FUNCTION_NAME = ? AND a.RDB$PACKAGE_NAME IS NULL ORDER BY a.RDB$ARGUMENT_POSITION`,
        [id],
      )
      const ret = Number(f[1])
      const args = a.rows.filter((x) => Number(x[14]) !== ret).map(paramText)
      const r0 = a.rows.find((x) => Number(x[14]) === ret)
      const retType = r0 ? paramText(['', ...r0.slice(1)]).replace(/^"" /, '') : ''
      const head = `CREATE OR ALTER FUNCTION ${q(id)}${args.length ? ` (\n  ${args.join(',\n  ')}\n)` : ' ()'}\nRETURNS ${retType}${bool(f[3]) ? ' DETERMINISTIC' : ''}`
      return psql([`${head}\n${body(f[0])}`])
    }
    if (kind === 'package') {
      const r = await s.query('SELECT RDB$PACKAGE_HEADER_SOURCE, RDB$PACKAGE_BODY_SOURCE FROM RDB$PACKAGES WHERE RDB$PACKAGE_NAME = ?', [id])
      const x = r.rows[0]
      if (!x) throw notFound()
      const parts = [`CREATE OR ALTER PACKAGE ${q(id)}\n${body(x[0])}`]
      if (x[1] !== null) parts.push(`RECREATE PACKAGE BODY ${q(id)}\n${body(x[1])}`)
      return psql(parts)
    }
    throw notFound()
  },

  async routines(s, _db, _schema, kind, id) {
    const pkg = kind === 'package'
    const at = (alias: string, name: string) => (pkg ? `${alias}.RDB$PACKAGE_NAME = ?` : `${alias}.${name} = ? AND ${alias}.RDB$PACKAGE_NAME IS NULL`)
    const found: { order: string; info: RoutineInfo }[] = []
    if (kind !== 'function') {
      const r = await s.query(`SELECT TRIM(p.RDB$PROCEDURE_NAME), COALESCE(p.RDB$PROCEDURE_TYPE, 0) FROM RDB$PROCEDURES p WHERE ${at('p', 'RDB$PROCEDURE_NAME')} AND COALESCE(p.RDB$PRIVATE_FLAG, 0) = 0 ORDER BY 1`, [id])
      const a = await s.query(
        `SELECT TRIM(p.RDB$PARAMETER_NAME), ${FIELD_COLS('f')}, TRIM(p.RDB$FIELD_SOURCE), p.RDB$DEFAULT_SOURCE, TRIM(p.RDB$PROCEDURE_NAME), p.RDB$PARAMETER_TYPE
         FROM RDB$PROCEDURE_PARAMETERS p JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = p.RDB$FIELD_SOURCE WHERE ${at('p', 'RDB$PROCEDURE_NAME')} ORDER BY p.RDB$PARAMETER_TYPE, p.RDB$PARAMETER_NUMBER`,
        [id],
      )
      for (const x of r.rows) {
        const mine = a.rows.filter((p) => str(p[10]) === str(x[0]))
        found.push({ order: str(x[0]), info: { kind: 'procedure', name: str(x[0]), pkg: pkg ? id : '', returns: '', rows: Number(x[1]) === 1, params: mine.map((p) => fbParam(p, Number(p[11]) === 1 ? 'out' : 'in')) } })
      }
    }
    if (kind !== 'procedure') {
      const r = await s.query(`SELECT TRIM(g.RDB$FUNCTION_NAME), COALESCE(g.RDB$RETURN_ARGUMENT, 0) FROM RDB$FUNCTIONS g WHERE ${at('g', 'RDB$FUNCTION_NAME')} AND COALESCE(g.RDB$PRIVATE_FLAG, 0) = 0 ORDER BY 1`, [id])
      const a = await s.query(
        `SELECT TRIM(a.RDB$ARGUMENT_NAME), COALESCE(f.RDB$FIELD_TYPE, a.RDB$FIELD_TYPE), COALESCE(f.RDB$FIELD_SUB_TYPE, a.RDB$FIELD_SUB_TYPE), COALESCE(f.RDB$FIELD_LENGTH, a.RDB$FIELD_LENGTH),
           COALESCE(f.RDB$CHARACTER_LENGTH, a.RDB$CHARACTER_LENGTH), COALESCE(f.RDB$FIELD_PRECISION, a.RDB$FIELD_PRECISION), COALESCE(f.RDB$FIELD_SCALE, a.RDB$FIELD_SCALE), COALESCE(f.RDB$CHARACTER_SET_ID, a.RDB$CHARACTER_SET_ID),
           TRIM(a.RDB$FIELD_SOURCE), a.RDB$DEFAULT_SOURCE, TRIM(a.RDB$FUNCTION_NAME), a.RDB$ARGUMENT_POSITION
         FROM RDB$FUNCTION_ARGUMENTS a LEFT JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = a.RDB$FIELD_SOURCE WHERE ${at('a', 'RDB$FUNCTION_NAME')} ORDER BY a.RDB$ARGUMENT_POSITION`,
        [id],
      )
      for (const x of r.rows) {
        const mine = a.rows.filter((p) => str(p[10]) === str(x[0]))
        const ret = mine.find((p) => Number(p[11]) === Number(x[1]))
        found.push({ order: str(x[0]), info: { kind: 'function', name: str(x[0]), pkg: pkg ? id : '', returns: ret ? fieldType(ret, 1) : '', rows: false, params: mine.filter((p) => p !== ret).map((p) => fbParam(p, 'in')) } })
      }
    }
    if (!found.length) throw new Error(pkg ? t('이 패키지에는 실행할 프로시저나 함수가 없어요') : t('개체를 찾지 못했어요: {name}', { name: id }))
    return found.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0)).map((x) => x.info)
  },
  async design(s, ref): Promise<TableDesign> {
    const r = await s.query(COLS_SQL, [ref.table])
    if (!r.rows.length) throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
    const pk = await pkOf(s, ref.table)
    // Skip indexes created by PK/FK; UNIQUE ones become constraints; expression and descending indexes keep their original statement
    const map = new Map<string, DesignIndex & { expr: string; desc: boolean }>()
    for (const x of await indexRows(s, ref.table)) {
      const kind = str(x[2])
      if (kind === 'PRIMARY KEY' || kind === 'FOREIGN KEY') continue
      const name = str(x[0])
      let ix = map.get(name)
      if (!ix) {
        const cons = kind === 'UNIQUE' ? str(x[6]) : ''
        ix = { name: cons || name, unique: bool(x[1]), columns: [], orig: cons || name, expr: x[4] === null ? '' : str(x[4]).trim(), desc: Number(x[5]) === 1, ...(cons ? { constraint: true } : {}) }
        map.set(name, ix)
      }
      if (x[3] !== null) ix.columns.push(str(x[3]))
    }
    const indexes: DesignIndex[] = [...map.values()].map(({ expr, desc, ...ix }) => {
      if (expr) return { ...ix, columns: [t('(식)')], sql: `CREATE ${ix.unique ? 'UNIQUE ' : ''}${desc ? 'DESCENDING ' : ''}INDEX ${q(ix.name)} ON ${q(ref.table)} COMPUTED BY ${expr}` }
      if (desc) return { ...ix, sql: `CREATE ${ix.unique ? 'UNIQUE ' : ''}DESCENDING INDEX ${q(ix.name)} ON ${q(ref.table)} (${ix.columns.map(q).join(', ')})` }
      return ix
    })
    const fks = new Map<string, TableDesign['foreignKeys'][number]>()
    for (const x of await fkRows(s, ref.table)) {
      const name = str(x[0])
      let f = fks.get(name)
      if (!f) {
        f = { name, columns: [], refSchema: '', refTable: str(x[3]), refColumns: [], onUpdate: fbAction(x[5]), onDelete: fbAction(x[6]), orig: name }
        fks.set(name, f)
      }
      f.columns.push(str(x[1]))
      f.refColumns.push(str(x[4]))
    }
    const cks = await s.query(
      `SELECT TRIM(rc.RDB$CONSTRAINT_NAME), tr.RDB$TRIGGER_SOURCE FROM RDB$RELATION_CONSTRAINTS rc
         JOIN RDB$CHECK_CONSTRAINTS cc ON cc.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME
         JOIN RDB$TRIGGERS tr ON tr.RDB$TRIGGER_NAME = cc.RDB$TRIGGER_NAME
       WHERE rc.RDB$RELATION_NAME = ? AND rc.RDB$CONSTRAINT_TYPE = 'CHECK' AND tr.RDB$TRIGGER_TYPE = 1 ORDER BY 1`,
      [ref.table],
    )
    const tc = await s.query('SELECT RDB$DESCRIPTION FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = ?', [ref.table])
    return {
      name: ref.table,
      comment: str(tc.rows[0]?.[0]),
      columns: r.rows.map((x) => ({
        name: str(x[0]),
        type: fieldType(x, 1),
        nullable: !bool(x[8]),
        default: x[10] !== null || x[11] !== null ? '' : defaultExpr(x[9]),
        autoIncrement: x[10] !== null,
        comment: str(x[12]),
        generated: x[11] !== null,
        orig: str(x[0]),
      })),
      primaryKey: pk.columns,
      pkName: pk.name,
      indexes,
      foreignKeys: [...fks.values()],
      checks: cks.rows.map((x) => ({ name: str(x[0]), expr: unwrapCheck('firebird', str(x[1]).trim().replace(/^CHECK\s*/i, '')), orig: str(x[0]), ...(autoName(str(x[0])) ? { auto: true } : {}) })),
      unsupported: [],
    }
  },
}
