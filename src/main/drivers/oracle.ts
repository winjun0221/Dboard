// Oracle (oracledb Thin mode: pure JS, no Instant Client). Explorer levels: service (one DB) → schema (user) → table/view
// Trailing ; is stripped from statements (PL/SQL blocks keep it through END;). Transactions open implicitly; autocommit is decided per statement here
import oracledb from 'oracledb'
import { designSql } from '../../shared/alter'
import { unwrapCheck } from '../../shared/check'
import { literal, quoteIdent } from '../../shared/dialect'
import { t } from '../../shared/i18n'
import { isPlsql } from '../../shared/sql'
import type { Cell, ColumnInfo, DbObject, DesignIndex, IndexInfo, ResultColumn, SearchKind, StatementResult, TableDesign, TableRef } from '../../shared/types'
import { toCell, toParam } from '../values'
import { bool, elapsed, fkAction, groupColumns, groupForeignKeys, groupSchemaForeignKeys, routineParam, Session, str, type DriverModule, type OnColumns, type OnRows, type OpenOptions, type Rows } from './base'
import { errorMessage } from '../errors'

const q = (n: string) => quoteIdent('oracle', n)
const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** Driver returns DATE/TIMESTAMP as a Date in this PC's time zone → format in that zone */
function formatLocal(d: Date, withMs: boolean): string {
  const ms = d.getMilliseconds()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${withMs && ms ? '.' + pad(ms, 3) : ''}`
}

function oraCell(v: unknown, binLimit: number, dbType?: string): Cell {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null
    if (dbType === 'TIMESTAMP WITH TIME ZONE' || dbType === 'TIMESTAMP WITH LOCAL TIME ZONE') {
      const off = -v.getTimezoneOffset()
      return `${formatLocal(v, true)} ${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
    }
    return formatLocal(v, dbType !== 'DATE')
  }
  if (v instanceof Float32Array || v instanceof Float64Array || v instanceof Int8Array) return JSON.stringify(Array.from(v))
  return toCell(v, binLimit)
}

/** NUMBER is fetched as string for precision; only safe integers become numbers. CLOB as string, BLOB as bytes */
const fetchTypeHandler = (meta: oracledb.Metadata<unknown>): oracledb.FetchTypeResponse | undefined => {
  if (meta.dbType === oracledb.DB_TYPE_NUMBER) return { type: oracledb.STRING, converter: (v: unknown) => (typeof v === 'string' && /^-?\d{1,15}$/.test(v) ? Number(v) : v) }
  if (meta.dbType === oracledb.DB_TYPE_CLOB || meta.dbType === oracledb.DB_TYPE_NCLOB) return { type: oracledb.STRING }
  if (meta.dbType === oracledb.DB_TYPE_BLOB) return { type: oracledb.BUFFER }
  return undefined
}

/** Booleans bind as 1/0 (no SQL BOOLEAN up to 19c); long text/bytes as LOB */
function bindOf(v: Cell): oracledb.BindParameter | string | number | null | Buffer {
  const x = toParam(v)
  if (typeof x === 'boolean') return x ? 1 : 0
  if (typeof x === 'string' && Buffer.byteLength(x) > 32767) return { val: x, type: oracledb.DB_TYPE_CLOB }
  if (Buffer.isBuffer(x) && x.length > 32767) return { val: x, type: oracledb.DB_TYPE_BLOB }
  return x
}

type OraError = Error & { offset?: number; errorNum?: number }

function oraError(e: unknown, sql?: string): Error {
  const err = e as OraError
  if (!(err instanceof Error)) return new Error(String(e))
  const msg = errorMessage(err).replace(/\nHelp: https:\/\/docs\.oracle\.com\/\S+/g, '')
  if (sql && typeof err.offset === 'number' && err.offset > 0) {
    const line = sql.slice(0, err.offset).split('\n').length
    return new Error(`${msg}\n${t('위치: {line}번째 줄', { line })}`)
  }
  return new Error(msg)
}

/** Editor text → statement: SQL drops trailing ; and / line; PL/SQL needs the ; after END */
export function oracleStatement(sql: string): string {
  let s = sql.trim().replace(/\n\s*\/\s*$/, '').trim()
  if (isPlsql(s)) return /;\s*$/.test(s) ? s : s + ';'
  s = s.replace(/;+\s*$/, '')
  return s
}

const connectString = (o: OpenOptions) => {
  const svc = o.database || o.config.database
  // Starts with ( → full TNS descriptor
  if (svc.trim().startsWith('(')) return svc.trim()
  return `${o.config.ssl === 'off' ? '' : 'tcps://'}${o.endpoint.host}:${o.endpoint.port}/${svc}`
}

export class OracleSession extends Session {
  readonly dialect = 'oracle' as const

  constructor(private conn: oracledb.Connection, readonly service: string) {
    super()
  }

  get serverVersion() {
    return this.conn.oracleServerVersionString
  }

  private get autoCommit() {
    return !(this.manualCommit || this.inTransaction)
  }

  private columnsOf(meta: oracledb.Metadata<unknown[]>[] | undefined): ResultColumn[] {
    return (meta ?? []).map((m) => ({ name: m.name, type: m.dbTypeName ?? '' }))
  }

  private rowsOf(meta: oracledb.Metadata<unknown[]>[] | undefined, rows: unknown[][], binLimit: number): Cell[][] {
    const types = (meta ?? []).map((m) => m.dbTypeName)
    return rows.map((r) => r.map((v, i) => oraCell(v, binLimit, types[i])))
  }

  protected async runRaw(sql: string, maxRows: number): Promise<StatementResult[]> {
    const t0 = performance.now()
    const text = oracleStatement(sql)
    try {
      const r = await this.conn.execute<unknown[]>(text, [], { resultSet: true, outFormat: oracledb.OUT_FORMAT_ARRAY, fetchTypeHandler, autoCommit: this.autoCommit })
      // implicitResults: what a PL/SQL block returned with DBMS_SQL.RETURN_RESULT
      const sets = (r.resultSet ? [r.resultSet] : r.implicitResults ?? []) as oracledb.ResultSet<unknown[]>[]
      if (!sets.length) return [{ sql, columns: null, rows: [], truncated: false, affected: r.rowsAffected ?? null, ms: elapsed(t0) }]
      const out: StatementResult[] = []
      try {
        for (const x of sets) {
          const rows = await x.getRows(maxRows + 1)
          out.push({ sql, columns: this.columnsOf(x.metaData), rows: this.rowsOf(x.metaData, rows.slice(0, maxRows), 64), truncated: rows.length > maxRows, affected: null, ms: elapsed(t0) })
        }
        return out
      } finally {
        for (const x of sets) await x.close().catch(() => undefined)
      }
    } catch (e) {
      throw oraError(e, text)
    }
  }

  protected async queryRaw(sql: string, params: Cell[], binLimit: number): Promise<Rows> {
    try {
      const r = await this.conn.execute<unknown[]>(oracleStatement(sql), params.map(bindOf), { outFormat: oracledb.OUT_FORMAT_ARRAY, fetchTypeHandler, autoCommit: this.autoCommit })
      return { columns: this.columnsOf(r.metaData), rows: this.rowsOf(r.metaData, r.rows ?? [], binLimit) }
    } catch (e) {
      throw oraError(e, sql)
    }
  }

  protected async execRaw(sql: string, params: Cell[]): Promise<number | null> {
    try {
      const r = await this.conn.execute(oracleStatement(sql), params.map(bindOf), { autoCommit: this.autoCommit })
      return r.rowsAffected ?? null
    } catch (e) {
      throw oraError(e, sql)
    }
  }

  protected async streamRaw(sql: string, onColumns: OnColumns, onRows: OnRows): Promise<number> {
    const text = oracleStatement(sql)
    let total = 0
    try {
      const r = await this.conn.execute<unknown[]>(text, [], { resultSet: true, outFormat: oracledb.OUT_FORMAT_ARRAY, fetchTypeHandler, autoCommit: this.autoCommit })
      onColumns(this.columnsOf(r.metaData))
      if (!r.resultSet) return 0
      try {
        for (;;) {
          const rows = await r.resultSet.getRows(1000)
          if (!rows.length) return total
          total += rows.length
          await onRows(this.rowsOf(r.metaData, rows, Infinity))
        }
      } finally {
        await r.resultSet.close().catch(() => undefined)
      }
    } catch (e) {
      throw oraError(e, text)
    }
  }

  /** executeMany (no multi-row VALUES up to 19c); bind type is chosen per column from the value shapes */
  protected async insertManyRaw(ref: TableRef, columns: string[], rows: Cell[][]): Promise<number> {
    if (!columns.length || !rows.length) return 0
    const sql = `INSERT INTO ${q(ref.schema)}.${q(ref.table)} (${columns.map(q).join(', ')}) VALUES (${columns.map((_, i) => ':' + (i + 1)).join(', ')})`
    const binds = rows.map((r) => columns.map((_, i) => {
      const x = toParam(r[i] ?? null)
      return typeof x === 'boolean' ? (x ? 1 : 0) : x
    }))
    const bindDefs = columns.map((_, i) => {
      let bin = false
      let str = false
      let size = 1
      for (const r of binds) {
        const v = r[i]
        if (v === null) continue
        if (Buffer.isBuffer(v)) {
          bin = true
          size = Math.max(size, v.length)
        } else {
          str = true
          size = Math.max(size, Buffer.byteLength(String(v)))
        }
      }
      if (bin && !str) return size > 32767 ? { type: oracledb.DB_TYPE_BLOB } : { type: oracledb.BUFFER, maxSize: size }
      return size > 32767 ? { type: oracledb.DB_TYPE_CLOB } : { type: oracledb.STRING, maxSize: size }
    })
    // Numbers mixed into a string-bound column become strings (Oracle converts to the column type)
    for (const r of binds) {
      r.forEach((v, i) => {
        if (v !== null && !Buffer.isBuffer(v) && bindDefs[i].type !== oracledb.BUFFER && bindDefs[i].type !== oracledb.DB_TYPE_BLOB) r[i] = String(v)
      })
    }
    try {
      const r = await this.conn.executeMany(sql, binds, { autoCommit: this.autoCommit, bindDefs })
      return r.rowsAffected ?? rows.length
    } catch (e) {
      throw oraError(e)
    }
  }

  async cancel(): Promise<void> {
    await this.conn.break().catch(() => undefined)
  }

  async close(): Promise<void> {
    await this.conn.close().catch(() => undefined)
  }

  async useDatabase(db: string): Promise<boolean> {
    return !db || db.toUpperCase() === this.service.toUpperCase()
  }

  async setSchema(schema: string): Promise<void> {
    if (schema) await this.exec(`ALTER SESSION SET CURRENT_SCHEMA = ${q(schema)}`)
  }
}

function typeText(x: Cell[]): string {
  const type = str(x[0])
  const len = Number(x[1])
  const prec = x[2] === null ? null : Number(x[2])
  const scale = x[3] === null ? null : Number(x[3])
  const charLen = Number(x[4])
  const charUsed = str(x[5])
  if (/^(N?VARCHAR2|N?CHAR)$/.test(type)) return `${type}(${charLen || len}${charUsed === 'C' && !type.startsWith('N') ? ' CHAR' : ''})`
  if (type === 'NUMBER') {
    if (prec === null) return scale === 0 ? 'INTEGER' : 'NUMBER'
    return scale ? `NUMBER(${prec},${scale})` : `NUMBER(${prec})`
  }
  if (type === 'FLOAT') return prec ? `FLOAT(${prec})` : 'FLOAT'
  if (type === 'RAW') return `RAW(${len})`
  return type
}

const COLS_SQL = `SELECT c.data_type, c.data_length, c.data_precision, c.data_scale, c.char_length, c.char_used,
    c.column_name, c.nullable, c.data_default, c.identity_column, c.virtual_column, cm.comments
  FROM all_tab_cols c
  LEFT JOIN all_col_comments cm ON cm.owner = c.owner AND cm.table_name = c.table_name AND cm.column_name = c.column_name
  WHERE c.owner = :1 AND c.table_name = :2 AND c.hidden_column = 'NO' ORDER BY c.column_id`

async function pkOf(s: Session, ref: TableRef): Promise<{ name: string; columns: string[] }> {
  const r = await s.query(
    `SELECT c.constraint_name, cc.column_name FROM all_constraints c JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
     WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type = 'P' ORDER BY cc.position`,
    [ref.schema, ref.table],
  )
  return { name: str(r.rows[0]?.[0]), columns: r.rows.map((x) => str(x[1])) }
}

async function oraColumns(s: Session, ref: TableRef): Promise<ColumnInfo[]> {
  const r = await s.query(COLS_SQL, [ref.schema, ref.table])
  const pk = (await pkOf(s, ref)).columns
  return r.rows.map((x) => {
    const ident = str(x[9]) === 'YES'
    const def = x[8] === null ? null : str(x[8]).trim() || null
    return {
      name: str(x[6]),
      type: typeText(x),
      nullable: str(x[7]) === 'Y',
      default: ident ? null : def,
      pk: pk.includes(str(x[6])),
      autoIncrement: ident,
      comment: str(x[11]),
      generated: str(x[10]) === 'YES',
    }
  })
}

/** Index rows [name, unique, column, expression]; function-based indexes show the expression instead of the hidden column name */
async function oraIndexRows(s: Session, ref: TableRef) {
  const r = await s.query(
    `SELECT i.index_name, i.uniqueness, ic.column_name, ie.column_expression, ic.column_position
     FROM all_indexes i JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
     LEFT JOIN all_ind_expressions ie ON ie.index_owner = ic.index_owner AND ie.index_name = ic.index_name AND ie.column_position = ic.column_position
     WHERE i.table_owner = :1 AND i.table_name = :2 AND i.index_type NOT IN ('LOB') ORDER BY i.index_name, ic.column_position`,
    [ref.schema, ref.table],
  )
  return r.rows
}

const SYS_USERS = `oracle_maintained = 'N'`

export const oracleDriver: DriverModule = {
  dialect: 'oracle',
  perDatabase: false,
  defaultDatabase: (c) => c.database,

  async open(o) {
    let conn: oracledb.Connection
    try {
      const wallet = o.config.ssl !== 'off' ? o.config.sslFiles?.wallet?.trim() : ''
      conn = await oracledb.getConnection({
        user: o.config.user,
        password: o.password,
        connectString: connectString(o),
        connectTimeout: 15,
        // Wallet (ewallet.pem) folder: CA/client certs
        ...(wallet ? { walletLocation: wallet, walletPassword: o.sslPassphrase || undefined } : {}),
        // Tunneled: server cert name won't match 127.0.0.1; require doesn't check names
        ...(o.config.ssl !== 'off' && (o.tunneled || o.config.ssl === 'require') ? { sslServerDNMatch: false } : {}),
      })
    } catch (e) {
      throw oraError(e)
    }
    const s = new OracleSession(conn, o.config.database || o.database)
    try {
      // Date string format for inserts/comparisons (same as displayed)
      await s.exec(`ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM' NLS_NUMERIC_CHARACTERS = '.,'`)
    } catch (e) {
      await s.close()
      throw e
    }
    return s
  },

  async version(s) {
    const v = s instanceof OracleSession ? s.serverVersion : ''
    try {
      const r = await s.query(`SELECT banner FROM v$version WHERE ROWNUM = 1`)
      return str(r.rows[0]?.[0]).replace(/\s*-\s*(Production|Develop).*$/i, '').trim() || 'Oracle ' + v
    } catch {
      return 'Oracle ' + v
    }
  },

  async databases(s) {
    const r = await s.query(`SELECT sys_context('USERENV', 'CURRENT_SCHEMA') FROM dual`)
    const name = s instanceof OracleSession ? s.service : ''
    return { databases: [name], hasSchemas: true, defaultSchema: str(r.rows[0]?.[0]) }
  },

  async schemas(s, _db, o) {
    const r = await s.query(`SELECT username FROM all_users${o.showSystem ? '' : ' WHERE ' + SYS_USERS} ORDER BY username`)
    return r.rows.map((x) => str(x[0]))
  },

  async objects(s, _db, schema) {
    const r = await s.query(
      `SELECT t.table_name, 'table', c.comments FROM all_tables t
         LEFT JOIN all_tab_comments c ON c.owner = t.owner AND c.table_name = t.table_name
       WHERE t.owner = :1 AND t.nested = 'NO' AND t.secondary = 'N' AND t.dropped = 'NO' AND (t.iot_type IS NULL OR t.iot_type = 'IOT')
         AND NOT EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = t.owner AND m.mview_name = t.table_name)
       UNION ALL
       SELECT v.view_name, 'view', c.comments FROM all_views v LEFT JOIN all_tab_comments c ON c.owner = v.owner AND c.table_name = v.view_name WHERE v.owner = :2
       UNION ALL
       SELECT m.mview_name, 'mview', NULL FROM all_mviews m WHERE m.owner = :3
       ORDER BY 1`,
      [schema, schema, schema],
    )
    return r.rows.map((x): DbObject => ({ name: str(x[0]), kind: str(x[1]) === 'table' ? 'table' : 'view', comment: str(x[2]), ...(str(x[1]) === 'mview' ? { materialized: true } : {}) }))
  },

  columns: oraColumns,

  async indexes(s, ref) {
    const pk = await pkOf(s, ref)
    const rows = await oraIndexRows(s, ref)
    const map = new Map<string, IndexInfo>()
    for (const x of rows) {
      const name = str(x[0])
      let ix = map.get(name)
      if (!ix) {
        ix = { name, unique: str(x[1]) === 'UNIQUE', primary: false, columns: [] }
        map.set(name, ix)
      }
      ix.columns.push(x[3] !== null ? str(x[3]) : str(x[2]))
    }
    const out = [...map.values()]
    const pkIx = out.find((i) => i.name === pk.name) ?? out.find((i) => i.unique && i.columns.join() === pk.columns.join())
    if (pkIx) pkIx.primary = true
    else if (pk.columns.length) out.unshift({ name: pk.name, unique: true, primary: true, columns: pk.columns })
    return out.sort((a, b) => Number(b.primary) - Number(a.primary) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  },

  async ddl(s, ref, kind) {
    if (kind === 'view') {
      const v = await s.query('SELECT text FROM all_views WHERE owner = :1 AND view_name = :2', [ref.schema, ref.table])
      if (v.rows.length) return `CREATE OR REPLACE VIEW ${q(ref.schema)}.${q(ref.table)} AS\n${str(v.rows[0][0]).trim()};`
      const m = await s.query('SELECT query FROM all_mviews WHERE owner = :1 AND mview_name = :2', [ref.schema, ref.table])
      if (m.rows.length) return `CREATE MATERIALIZED VIEW ${q(ref.schema)}.${q(ref.table)} AS\n${str(m.rows[0][0]).trim()};`
      throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
    }
    try {
      await s.exec(`BEGIN
  DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SEGMENT_ATTRIBUTES', FALSE);
  DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'STORAGE', FALSE);
  DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SQLTERMINATOR', TRUE);
  DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'PRETTY', TRUE);
END;`)
      const out = [str((await s.query(`SELECT DBMS_METADATA.GET_DDL('TABLE', :1, :2) FROM dual`, [ref.table, ref.schema])).rows[0]?.[0]).trim()]
      // PK/UNIQUE constraint indexes are already inside CREATE TABLE
      const ix = await s.query(
        `SELECT i.index_name FROM all_indexes i WHERE i.table_owner = :1 AND i.table_name = :2 AND i.index_type <> 'LOB'
           AND NOT EXISTS (SELECT 1 FROM all_constraints c WHERE c.owner = i.table_owner AND c.table_name = i.table_name AND c.index_name = i.index_name) ORDER BY 1`,
        [ref.schema, ref.table],
      )
      for (const x of ix.rows) out.push(str((await s.query(`SELECT DBMS_METADATA.GET_DDL('INDEX', :1, :2) FROM dual`, [str(x[0]), ref.schema])).rows[0]?.[0]).trim())
      try {
        out.push(str((await s.query(`SELECT DBMS_METADATA.GET_DEPENDENT_DDL('COMMENT', :1, :2) FROM dual`, [ref.table, ref.schema])).rows[0]?.[0]).trim())
      } catch {
        // ORA-31608: no comment
      }
      return out.filter(Boolean).join('\n\n')
    } catch {
      // Without DBMS_METADATA privilege, build from design info
      const x = await oracleDriver.design(s, ref)
      return designSql('oracle', { db: ref.db, schema: ref.schema }, null, x).statements.map((st) => st + ';').join('\n\n')
    }
  },

  async foreignKeys(s, ref) {
    const r = await s.query(
      `SELECT c.constraint_name, cc.column_name, rc.owner, rc.table_name, rcc.column_name
       FROM all_constraints c
       JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
       JOIN all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name
       JOIN all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name AND rcc.position = cc.position
       WHERE c.constraint_type = 'R' AND c.owner = :1 AND c.table_name = :2 ORDER BY c.constraint_name, cc.position`,
      [ref.schema, ref.table],
    )
    return groupForeignKeys(r.rows, (schema, table) => ({ db: ref.db, schema, table }))
  },

  async schemaForeignKeys(s, db, schema) {
    const r = await s.query(
      `SELECT c.table_name, c.constraint_name, cc.column_name, rc.owner, rc.table_name, rcc.column_name
       FROM all_constraints c
       JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
       JOIN all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name
       JOIN all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name AND rcc.position = cc.position
       WHERE c.constraint_type = 'R' AND c.owner = :1 AND c.table_name NOT LIKE 'BIN$%' ORDER BY c.table_name, c.constraint_name, cc.position FETCH FIRST 20000 ROWS ONLY`,
      [schema],
    )
    return groupSchemaForeignKeys(r.rows, (sch, table) => ({ db, schema: sch, table }))
  },

  async completion(s, _db, schema) {
    const r = await s.query(
      `SELECT table_name, column_name FROM all_tab_columns WHERE owner = :1 AND table_name NOT LIKE 'BIN$%' ORDER BY table_name, column_id FETCH FIRST 50000 ROWS ONLY`,
      [schema],
    )
    return groupColumns(r.rows)
  },

  async searchNames(s, db, like, o) {
    const sys = o.showSystem ? '' : ` AND owner IN (SELECT username FROM all_users WHERE ${SYS_USERS})`
    const kinds: Record<string, string> = { TABLE: 'table', VIEW: 'view', 'MATERIALIZED VIEW': 'view', PROCEDURE: 'procedure', FUNCTION: 'function', PACKAGE: 'package', TRIGGER: 'trigger', SEQUENCE: 'sequence' }
    const objs = await s.query(
      `SELECT owner, object_name, object_type FROM all_objects
       WHERE object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'SEQUENCE') AND object_name NOT LIKE 'BIN$%'
         AND UPPER(object_name) LIKE UPPER(:1) ESCAPE '\\'${sys} ORDER BY 1, 2 FETCH FIRST 1000 ROWS ONLY`,
      [like],
    )
    const cols = await s.query(
      `SELECT owner, table_name, column_name, data_type FROM all_tab_columns WHERE UPPER(column_name) LIKE UPPER(:1) ESCAPE '\\' AND table_name NOT LIKE 'BIN$%'${sys}
       ORDER BY 1, 2, column_id FETCH FIRST 1000 ROWS ONLY`,
      [like],
    )
    return [
      ...objs.rows.map((x) => {
        const kind = (kinds[str(x[2])] ?? 'table') as SearchKind
        return { db, schema: str(x[0]), kind, table: kind === 'table' || kind === 'view' ? str(x[1]) : '', name: str(x[1]), extra: '' }
      }),
      ...cols.rows.map((x) => ({ db, schema: str(x[0]), kind: 'column' as const, table: str(x[1]), name: str(x[2]), extra: str(x[3]) })),
    ]
  },

  users: {
    async list(s) {
      const r = await s.query(`SELECT username, oracle_maintained FROM all_users ORDER BY username`)
      const status = new Map<string, string>()
      try {
        const d = await s.query(`SELECT username, account_status FROM dba_users`)
        for (const x of d.rows) status.set(str(x[0]), str(x[1]))
      } catch {
        // Regular users can't read dba_users
      }
      return r.rows.map((x) => {
        const st = status.get(str(x[0])) ?? ''
        return { name: str(x[0]), host: '', login: !/LOCKED/.test(st), superuser: false, attrs: [str(x[1]) === 'Y' ? 'ORACLE_MAINTAINED' : '', st && st !== 'OPEN' ? st : ''].filter(Boolean) }
      })
    },
    async grants(s, name) {
      const out: string[] = []
      const tryQ = async (sql: string, fmt: (x: Cell[]) => string) => {
        try {
          for (const x of (await s.query(sql, [name])).rows) out.push(fmt(x))
          return true
        } catch {
          return false
        }
      }
      if (!(await tryQ(`SELECT granted_role FROM dba_role_privs WHERE grantee = :1 ORDER BY 1`, (x) => `ROLE ${str(x[0])}`))) {
        await tryQ(`SELECT granted_role FROM user_role_privs WHERE username = :1 ORDER BY 1`, (x) => `ROLE ${str(x[0])}`)
      }
      if (!(await tryQ(`SELECT privilege FROM dba_sys_privs WHERE grantee = :1 ORDER BY 1`, (x) => str(x[0])))) {
        await tryQ(`SELECT privilege FROM user_sys_privs WHERE username = :1 ORDER BY 1`, (x) => str(x[0]))
      }
      // Privileges granted by others (GRANT ANY OBJECT PRIVILEGE) don't show in all_tab_privs, so try the DBA view first
      const objPrivs = (view: string, owner: string) =>
        `SELECT LISTAGG(privilege, ', ') WITHIN GROUP (ORDER BY privilege), ${owner} || '.' || table_name FROM ${view} WHERE grantee = :1 GROUP BY ${owner}, table_name ORDER BY 2 FETCH FIRST 2000 ROWS ONLY`
      if (!(await tryQ(objPrivs('dba_tab_privs', 'owner'), (x) => `${str(x[0])} ON ${str(x[1])}`))) {
        await tryQ(objPrivs('all_tab_privs', 'table_schema'), (x) => `${str(x[0])} ON ${str(x[1])}`)
      }
      return out
    },
  },

  stats: async (s) => {
    const r = await s.query(
      `SELECT (SELECT COUNT(*) FROM v$session WHERE type = 'USER'),
         (SELECT COUNT(*) FROM v$session WHERE type = 'USER' AND status = 'ACTIVE'),
         (SELECT COUNT(*) FROM v$session WHERE blocking_session IS NOT NULL),
         (SELECT value FROM v$sysstat WHERE name = 'execute count'),
         (SELECT SUM(value) FROM v$sysstat WHERE name IN ('user commits', 'user rollbacks')),
         (SELECT value FROM v$sysstat WHERE name = 'session logical reads'),
         (SELECT ROUND((SYSDATE - startup_time) * 86400) FROM v$instance)
       FROM dual`,
    )
    const x = r.rows[0] ?? []
    return {
      gauges: { connections: Number(x[0]), active: Number(x[1]), lockWaits: Number(x[2]) },
      counters: { queries: Number(x[3]), transactions: Number(x[4]), rowsRead: Number(x[5]) },
      info: { uptime: str(x[6]) },
    }
  },

  partitions: async (s, ref) => {
    const head = await s.query(
      `SELECT p.partitioning_type, (SELECT LISTAGG(k.column_name, ', ') WITHIN GROUP (ORDER BY k.column_position) FROM all_part_key_columns k WHERE k.owner = p.owner AND k.name = p.table_name AND k.object_type = 'TABLE')
       FROM all_part_tables p WHERE p.owner = :1 AND p.table_name = :2`,
      [ref.schema, ref.table],
    )
    if (!head.rows.length) return { method: '', parts: [] }
    const r = await s.query('SELECT partition_name, high_value, num_rows FROM all_tab_partitions WHERE table_owner = :1 AND table_name = :2 ORDER BY partition_position', [ref.schema, ref.table])
    return {
      method: `${str(head.rows[0][0])} (${str(head.rows[0][1])})`,
      parts: r.rows.map((x) => ({ name: str(x[0]), bound: x[1] === null ? '' : str(x[1]), rows: x[2] === null ? null : Number(x[2]) })),
    }
  },

  tablespaces: async (s) => {
    // Size only when dba_data_files is readable
    const r = await s.query(`SELECT tablespace_name, contents, status FROM user_tablespaces ORDER BY tablespace_name`)
    const size = new Map<string, number>()
    try {
      const f = await s.query('SELECT tablespace_name, SUM(bytes) FROM dba_data_files GROUP BY tablespace_name')
      for (const x of f.rows) size.set(str(x[0]), Number(x[1]))
    } catch {
    }
    return r.rows.map((x) => ({ name: str(x[0]), size: size.get(str(x[0])) ?? null, detail: [str(x[1]), str(x[2])].filter(Boolean).join(' · ') }))
  },

  locks: async (s) => {
    const r = await s.query(
      `SELECT w.sid || ',' || w.serial#, w.username, (SELECT q.sql_text FROM v$sql q WHERE q.sql_id = w.sql_id AND ROWNUM = 1),
         b.sid || ',' || b.serial#, b.username, (SELECT q.sql_text FROM v$sql q WHERE q.sql_id = NVL(b.sql_id, b.prev_sql_id) AND ROWNUM = 1),
         ROUND(w.wait_time_micro / 1000000), w.event,
         (SELECT o.owner || '.' || o.object_name FROM all_objects o WHERE o.object_id = w.row_wait_obj#)
       FROM v$session w JOIN v$session b ON b.sid = w.blocking_session
       WHERE w.blocking_session IS NOT NULL
       ORDER BY 7 DESC`,
    )
    return r.rows.map((x) => ({ waiting: str(x[0]), waitingUser: str(x[1]), waitingQuery: str(x[2]), blocking: str(x[3]), blockingUser: str(x[4]), blockingQuery: str(x[5]), seconds: x[6] === null || x[6] === undefined ? null : Number(x[6]), lock: str(x[7]).trim(), object: str(x[8]) }))
  },

  sessions: {
    async list(s) {
      const r = await s.query(
        `SELECT s.sid || ',' || s.serial#, NVL(s.username, ''), NVL(s.schemaname, ''), NVL(s.machine, ''), NVL(s.program, ''), s.status, s.last_call_et,
           (SELECT q.sql_text FROM v$sql q WHERE q.sql_id = s.sql_id AND q.child_number = s.sql_child_number), CASE WHEN s.sid = SYS_CONTEXT('USERENV', 'SID') THEN 1 ELSE 0 END
         FROM v$session s WHERE s.type = 'USER' ORDER BY s.sid`,
      )
      return r.rows.map((x) => ({ id: str(x[0]), user: str(x[1]), db: str(x[2]), host: str(x[3]), app: str(x[4]), state: str(x[5]), seconds: x[6] === null ? null : Number(x[6]), query: str(x[7]), own: bool(x[8]) }))
    },
    async kill(s, id, queryOnly) {
      if (!/^\d+,\d+$/.test(id)) throw new Error(t('잘못된 요청'))
      await s.exec(queryOnly ? `ALTER SYSTEM CANCEL SQL '${id}'` : `ALTER SYSTEM KILL SESSION '${id}' IMMEDIATE`)
    },
  },

  async extras(s, _db, schema) {
    const r = await s.query(
      `SELECT object_type, object_name FROM all_objects WHERE owner = :1 AND object_type IN ('PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'SEQUENCE', 'TYPE', 'SYNONYM', 'DATABASE LINK') ORDER BY object_name`,
      [schema],
    )
    const tr = await s.query('SELECT trigger_name, table_name FROM all_triggers WHERE owner = :1', [schema])
    const tables = new Map(tr.rows.map((x) => [str(x[0]), str(x[1])]))
    const kinds = { PROCEDURE: 'procedure', FUNCTION: 'function', PACKAGE: 'package', TRIGGER: 'trigger', SEQUENCE: 'sequence', TYPE: 'type', SYNONYM: 'synonym', 'DATABASE LINK': 'dblink' } as const
    return r.rows
      .filter((x) => !(str(x[0]) === 'SEQUENCE' && /^ISEQ\$\$_/.test(str(x[1])))) // Sequences created by IDENTITY columns
      .map((x) => ({ kind: kinds[str(x[0]) as keyof typeof kinds], name: str(x[1]), id: str(x[1]), table: tables.get(str(x[1])) ?? '', args: '' }))
  },

  async source(s, _db, schema, kind, id) {
    if (kind === 'synonym') {
      const r = await s.query('SELECT table_owner, table_name, db_link FROM all_synonyms WHERE owner = :1 AND synonym_name = :2', [schema, id])
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      return `CREATE OR REPLACE SYNONYM ${q(schema)}.${q(id)} FOR ${x[0] !== null ? q(str(x[0])) + '.' : ''}${q(str(x[1]))}${x[2] !== null ? '@' + str(x[2]) : ''};`
    }
    if (kind === 'dblink') {
      const r = await s.query('SELECT username, host FROM all_db_links WHERE owner = :1 AND db_link = :2', [schema, id])
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      const user = x[0] !== null ? ` CONNECT TO ${q(str(x[0]))} IDENTIFIED BY "********"` : ''
      return `-- ${t('비밀번호는 읽을 수 없어서 ********로 적었어요')}\nCREATE DATABASE LINK ${q(id)}${user} USING ${literal('oracle', str(x[1]))};`
    }
    if (kind === 'sequence') {
      const r = await s.query('SELECT min_value, max_value, increment_by, cycle_flag, cache_size, last_number FROM all_sequences WHERE sequence_owner = :1 AND sequence_name = :2', [schema, id])
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      return `CREATE SEQUENCE ${q(schema)}.${q(id)} START WITH ${str(x[5])} INCREMENT BY ${str(x[2])} MINVALUE ${str(x[0])} MAXVALUE ${str(x[1])} ${Number(x[4]) > 0 ? 'CACHE ' + str(x[4]) : 'NOCACHE'} ${str(x[3]) === 'Y' ? 'CYCLE' : 'NOCYCLE'};`
    }
    const types = kind === 'package' ? ['PACKAGE', 'PACKAGE BODY'] : kind === 'type' ? ['TYPE', 'TYPE BODY'] : [kind.toUpperCase()]
    const parts: string[] = []
    for (const type of types) {
      const r = await s.query('SELECT text FROM all_source WHERE owner = :1 AND name = :2 AND type = :3 ORDER BY line', [schema, id, type])
      if (!r.rows.length) continue
      const text = r.rows.map((x) => str(x[0])).join('').trim()
      // all_source starts at 'PROCEDURE p …' or 'TRIGGER "S"."T" …' → schema-qualified name and CREATE OR REPLACE
      parts.push('CREATE OR REPLACE ' + text.replace(/^(\s*(?:PACKAGE\s+BODY|PACKAGE|TYPE\s+BODY|TYPE|PROCEDURE|FUNCTION|TRIGGER)\s+)(?:(?:"[^"]+"|[\p{L}\p{N}_$#]+)\s*\.\s*)?(?:"[^"]+"|[\p{L}\p{N}_$#]+)/iu, (_m, head: string) => `${head}${q(schema)}.${q(id)}`) + '\n/')
    }
    if (!parts.length) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
    return parts.join('\n\n')
  },

  async routines(s, _db, schema, kind, id) {
    const pkg = kind === 'package'
    if (!pkg && kind !== 'procedure' && kind !== 'function') throw new Error(t('잘못된 요청'))
    const list = await s.query(
      `SELECT subprogram_id, NVL(procedure_name, object_name), pipelined FROM all_procedures WHERE owner = :1 AND object_name = :2 AND object_type = :3
         AND procedure_name IS ${pkg ? 'NOT NULL' : 'NULL'} ORDER BY subprogram_id`,
      [schema, id, kind.toUpperCase()],
    )
    if (!list.rows.length) throw new Error(pkg ? t('이 패키지에는 실행할 프로시저나 함수가 없어요') : t('개체를 찾지 못했어요: {name}', { name: id }))
    const a = await s.query(
      `SELECT subprogram_id, argument_name, position, data_type, defaulted, in_out, type_owner, type_name, type_subname FROM all_arguments
       WHERE owner = :1 AND ${pkg ? 'package_name = :2' : 'package_name IS NULL AND object_name = :2'} AND data_level = 0 AND data_type IS NOT NULL ORDER BY subprogram_id, sequence`,
      [schema, id],
    )
    const param = (x: Cell[]) => {
      const data = str(x[3]).replace(/^PL\/SQL (BOOLEAN)$/, '$1')
      const opaque = /^(PL\/SQL|TABLE|VARRAY|OBJECT|OPAQUE|UNDEFINED|REF$)/.test(data)
      const type = opaque && x[7] !== null ? [x[6], x[7], x[8]].filter((v) => v !== null).map((v) => q(str(v))).join('.') : data
      const io = str(x[5])
      const p = routineParam(str(x[1]), type, io === 'OUT' ? 'out' : io === 'IN/OUT' ? 'inout' : 'in', null, { optional: str(x[4]) === 'Y' })
      return { ...p, ...(opaque ? { opaque } : {}), ...(data === 'REF CURSOR' ? { cursor: true } : {}) }
    }
    return list.rows.map((l) => {
      const mine = a.rows.filter((x) => str(x[0]) === str(l[0]))
      // Position 0 = what a function returns
      const ret = mine.find((x) => Number(x[2]) === 0)
      return {
        kind: ret ? 'function' : 'procedure', name: str(l[1]), pkg: pkg ? id : '', params: mine.filter((x) => Number(x[2]) > 0).map(param),
        returns: ret ? param(ret).type : '', rows: !!ret && (str(l[2]) === 'YES' || /^(TABLE|VARRAY)$/.test(str(ret[3]))),
      }
    })
  },
  async design(s, ref): Promise<TableDesign> {
    const r = await s.query(COLS_SQL, [ref.schema, ref.table])
    if (!r.rows.length) throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
    const pk = await pkOf(s, ref)
    // UNIQUE constraints (named like their index) become constraints; PK index omitted
    const uq = await s.query(`SELECT constraint_name, index_name FROM all_constraints WHERE owner = :1 AND table_name = :2 AND constraint_type IN ('U', 'P')`, [ref.schema, ref.table])
    const consIx = new Map(uq.rows.map((x) => [str(x[1]), str(x[0])]))
    const pkIndex = uq.rows.find((x) => str(x[0]) === pk.name)?.[1]
    const map = new Map<string, DesignIndex & { parts: string[] }>()
    for (const x of await oraIndexRows(s, ref)) {
      const name = str(x[0])
      if (name === str(pkIndex ?? '')) continue
      let ix = map.get(name)
      if (!ix) {
        const cons = consIx.get(name)
        ix = { name: cons ?? name, unique: str(x[1]) === 'UNIQUE', columns: [], orig: cons ?? name, parts: [], ...(cons ? { constraint: true } : {}) }
        map.set(name, ix)
      }
      ix.columns.push(x[3] !== null ? t('(식)') : str(x[2]))
      ix.parts.push(x[3] !== null ? str(x[3]) : q(str(x[2])))
    }
    // Expression indexes are recreated verbatim
    const indexes: DesignIndex[] = [...map.values()].map(({ parts, ...ix }) =>
      ix.columns.includes(t('(식)')) ? { ...ix, sql: `CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${q(ref.schema)}.${q(ix.name)} ON ${q(ref.schema)}.${q(ref.table)} (${parts.join(', ')})` } : ix)
    const fk = await s.query(
      `SELECT c.constraint_name, cc.column_name, rc.owner, rc.table_name, rcc.column_name, 'NO ACTION', c.delete_rule
       FROM all_constraints c
       JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
       JOIN all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name
       JOIN all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name AND rcc.position = cc.position
       WHERE c.constraint_type = 'R' AND c.owner = :1 AND c.table_name = :2 ORDER BY c.constraint_name, cc.position`,
      [ref.schema, ref.table],
    )
    const fks = new Map<string, TableDesign['foreignKeys'][number]>()
    for (const x of fk.rows) {
      const name = str(x[0])
      let f = fks.get(name)
      if (!f) {
        f = { name, columns: [], refSchema: str(x[2]), refTable: str(x[3]), refColumns: [], onUpdate: 'NO ACTION', onDelete: fkAction(str(x[6])), orig: name }
        fks.set(name, f)
      }
      f.columns.push(str(x[1]))
      f.refColumns.push(str(x[4]))
    }
    const cks = await s.query(
      `SELECT constraint_name, search_condition, generated, status, validated FROM all_constraints WHERE owner = :1 AND table_name = :2 AND constraint_type = 'C' ORDER BY constraint_name`,
      [ref.schema, ref.table],
    )
    // NOT NULL columns are listed as checks too
    const notNull = new Set(r.rows.filter((x) => str(x[7]) !== 'Y').map((x) => `${q(str(x[6]))} IS NOT NULL`))
    const tc = await s.query('SELECT comments FROM all_tab_comments WHERE owner = :1 AND table_name = :2', [ref.schema, ref.table])
    return {
      name: ref.table,
      comment: str(tc.rows[0]?.[0]),
      columns: r.rows.map((x) => {
        const ident = str(x[9]) === 'YES'
        const generated = str(x[10]) === 'YES'
        return {
          name: str(x[6]),
          type: typeText(x),
          nullable: str(x[7]) === 'Y',
          default: ident || generated || x[8] === null ? '' : str(x[8]).trim(),
          autoIncrement: ident,
          comment: str(x[11]),
          generated,
          orig: str(x[6]),
        }
      }),
      primaryKey: pk.columns,
      pkName: pk.name,
      indexes,
      foreignKeys: [...fks.values()],
      checks: cks.rows.filter((x) => !notNull.has(str(x[1]).trim())).map((x) => {
        const extra = str(x[3]) === 'DISABLED' ? 'DISABLE' : str(x[4]) === 'NOT VALIDATED' ? 'ENABLE NOVALIDATE' : ''
        return { name: str(x[0]), expr: unwrapCheck('oracle', str(x[1])), orig: str(x[0]), ...(str(x[2]) === 'GENERATED NAME' ? { auto: true } : {}), ...(extra ? { extra } : {}) }
      }),
      unsupported: [],
    }
  },
}
