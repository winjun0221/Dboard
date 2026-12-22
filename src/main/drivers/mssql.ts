// SQL Server (tedious, pure JS). Explorer levels: DB → schema → table/view; other DBs are read through three-part [DB].sys… names on one connection
import { Connection, Request, TYPES } from 'tedious'
import { unwrapCheck } from '../../shared/check'
import { quoteIdent } from '../../shared/dialect'
import { headerDefaults } from '../../shared/routine'
import { t } from '../../shared/i18n'
import { firstKeyword, splitSql } from '../../shared/sql'
import { isEntraAuth, type Cell, type ColumnInfo, type DbObject, type DesignCheck, type ResultColumn, type SearchHit, type StatementResult, type TableRef } from '../../shared/types'
import { formatUtc, toCell, toParam } from '../values'
import { bool, elapsed, readSslFiles, tlsServerName, groupColumns, groupDesignFks, groupDesignIndexes, groupForeignKeys, groupIndexes, groupSchemaForeignKeys, routineParam, Session, str, type DriverModule, type OnColumns, type OnRows, type OpenOptions, type Rows } from './base'
import { errorMessage } from '../errors'
import { mssqlAuthentication } from './mssql-auth'
import { startSspi, useSspi } from './sspi'

type Meta = { colName: string; type: { name: string }; dataLength?: number; precision?: number; scale?: number }
type ColValue = { value: unknown; metadata: Meta }

const INT_BY_SIZE: Record<number, string> = { 1: 'tinyint', 2: 'smallint', 4: 'int', 8: 'bigint' }

function typeLabel(m: Meta): string {
  let n = m.type.name.toLowerCase()
  if (n === 'intn') n = INT_BY_SIZE[m.dataLength ?? 4] ?? 'int'
  else if (n === 'floatn') n = m.dataLength === 4 ? 'real' : 'float'
  else if (n === 'moneyn') n = m.dataLength === 4 ? 'smallmoney' : 'money'
  else if (n === 'datetimen') n = m.dataLength === 4 ? 'smalldatetime' : 'datetime'
  else if (n === 'bitn') n = 'bit'
  else if (n === 'decimaln' || n === 'numericn') n = n.slice(0, -1)
  if (n === 'decimal' || n === 'numeric') return `${n}(${m.precision},${m.scale})`
  if (/^(n?(var)?char|(var)?binary)$/.test(n)) {
    const len = m.dataLength
    const max = len === undefined || len === 65535 || len > 8000
    return `${n}(${max ? 'max' : n.startsWith('n') ? len / 2 : len})`
  }
  return n
}

const columnsOf = (meta: Meta[]): ResultColumn[] => meta.map((m) => ({ name: m.colName, type: typeLabel(m) }))

/** Dates/times become formatted strings (driver returns UTC-based Date) */
function value(c: ColValue, binLimit: number): Cell {
  const v = c.value
  if (v instanceof Date) {
    const n = c.metadata.type.name.toLowerCase()
    if (n === 'date') return formatUtc(v, 'date')
    if (n === 'time') return formatUtc(v, 'time')
    if (n === 'datetimeoffset') return formatUtc(v) + ' +00:00'
    return formatUtc(v)
  }
  return toCell(v, binLimit)
}

function paramType(v: string | number | boolean | null | Buffer) {
  if (Buffer.isBuffer(v)) return TYPES.VarBinary
  if (typeof v === 'boolean') return TYPES.Bit
  if (typeof v === 'number') return Number.isInteger(v) ? TYPES.BigInt : TYPES.Float
  return TYPES.NVarChar
}

type TdsError = Error & { code?: string; lineNumber?: number; errors?: Error[] }

function mssqlError(e: unknown): Error {
  const err = e as TdsError
  if (!(err instanceof Error)) return new Error(String(e))
  // Show every error when several arrive together (AggregateError)
  const msgs = err.errors?.length ? err.errors.map(errorMessage) : [errorMessage(err)]
  const line = err.lineNumber ? '\n' + t('위치: {line}번째 줄', { line: err.lineNumber }) : ''
  const out = new Error(msgs.join('\n') + line) as TdsError
  out.code = err.code
  return out
}

/** CA/client cert files; when tunneled, cert name is the original host */
function sslOptions(o: OpenOptions) {
  const files = readSslFiles(o)
  const name = tlsServerName(o)
  return {
    ...(files.ca || files.cert ? { cryptoCredentialsDetails: files } : {}),
    ...(name ? { serverName: name } : {}),
  }
}

async function connect(o: OpenOptions): Promise<Connection> {
  const c = o.config
  // Windows auth: Windows makes the first token; tedious sends it via the NTLM path, then this connection switches to SSPI
  const sspi = c.mssqlAuth === 'integrated' ? await startSspi(`MSSQLSvc/${c.host}:${c.port}`) : null
  const authentication = sspi ? { type: 'ntlm' as const, options: { userName: '', password: '', domain: '' } } : await mssqlAuthentication(c, o.password, o.unattended)
  return new Promise((resolve, reject) => {
    const conn = new Connection({
      server: o.endpoint.host,
      authentication,
      options: {
        port: o.endpoint.port,
        database: o.database || undefined,
        // Entra ID (Azure SQL) requires encryption
        encrypt: c.ssl !== 'off' || isEntraAuth(c.mssqlAuth),
        trustServerCertificate: c.ssl !== 'verify',
        ...sslOptions(o),
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        useUTC: true,
        connectTimeout: 15_000,
        // No timeout for long queries (stopped via cancel)
        requestTimeout: 0,
        appName: 'DBoard',
      },
    })
    if (sspi) useSspi(conn, sspi)
    conn.once('connect', (err) => {
      if (err) {
        conn.close()
        reject(mssqlError(err))
      } else resolve(conn)
    })
    conn.connect()
  })
}

export class MssqlSession extends Session {
  readonly dialect = 'mssql' as const

  constructor(private conn: Connection) {
    super()
    const die = () => {
      this.dead = true
    }
    conn.on('end', die)
    conn.on('error', die)
  }

  private request(sql: string, params: Cell[], h: {
    onMeta?: (m: Meta[]) => void
    onRow?: (r: ColValue[], req: Request) => void
    onDone?: (rowCount: number | undefined) => void
  }): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = new Request(sql, (err) => {
        if (err && (err as TdsError).code !== 'ECANCEL') reject(mssqlError(err))
        else resolve()
      })
      if (h.onMeta) req.on('columnMetadata', (m) => h.onMeta!(m as unknown as Meta[]))
      if (h.onRow) req.on('row', (r) => h.onRow!(r as unknown as ColValue[], req))
      const done = (rowCount: number | undefined) => h.onDone?.(rowCount)
      req.on('done', done)
      req.on('doneInProc', done)
      if (params.length) {
        params.forEach((p, i) => {
          const v = toParam(p)
          req.addParameter('p' + (i + 1), paramType(v), v)
        })
        this.conn.execSql(req)
      } else this.conn.execSqlBatch(req)
    })
  }

  protected async runRaw(sql: string, maxRows: number): Promise<StatementResult[]> {
    const t0 = performance.now()
    const out: StatementResult[] = []
    let cur: StatementResult | null = null
    // For a single SELECT, cancel once received so the rest isn't transferred (multi-statement batches are read fully and discarded)
    const single = splitSql(sql, 'mssql', { semicolon: true }).length === 1 && ['SELECT', 'WITH'].includes(firstKeyword(sql, 'mssql'))
    let cancelled = false
    await this.request(sql, [], {
      onMeta: (m) => {
        cur = { sql, columns: columnsOf(m), rows: [], truncated: false, affected: null, ms: 0 }
        out.push(cur)
      },
      onRow: (r) => {
        if (!cur) return
        if (cur.rows.length >= maxRows) {
          cur.truncated = true
          if (single && !cancelled) {
            cancelled = true
            this.conn.cancel()
          }
          return
        }
        cur.rows.push(r.map((c) => value(c, 64)))
      },
      onDone: (rowCount) => {
        if (cur) cur = null
        else if (rowCount !== undefined) out.push({ sql, columns: null, rows: [], truncated: false, affected: rowCount, ms: 0 })
      },
    })
    const ms = elapsed(t0)
    for (const r of out) r.ms = ms
    return out.length ? out : [{ sql, columns: null, rows: [], truncated: false, affected: null, ms }]
  }

  protected async queryRaw(sql: string, params: Cell[], binLimit: number): Promise<Rows> {
    let columns: ResultColumn[] = []
    const rows: Cell[][] = []
    let got = false
    await this.request(sql, params, {
      onMeta: (m) => {
        if (got) return
        columns = columnsOf(m)
      },
      onRow: (r) => {
        if (!got) rows.push(r.map((c) => value(c, binLimit)))
      },
      onDone: () => {
        if (columns.length) got = true
      },
    })
    return { columns, rows }
  }

  protected async execRaw(sql: string, params: Cell[]): Promise<number | null> {
    let total: number | null = null
    await this.request(sql, params, {
      onDone: (rowCount) => {
        if (rowCount !== undefined) total = (total ?? 0) + rowCount
      },
    })
    return total
  }

  protected async streamRaw(sql: string, onColumns: OnColumns, onRows: OnRows): Promise<number> {
    let buf: Cell[][] = []
    let total = 0
    let phase = 0 // 0: before table, 1: first table, 2: done
    let waiting: Promise<void> | null = null
    const flush = (req: Request | null) => {
      if (!buf.length) return
      const rows = buf
      buf = []
      const r = onRows(rows)
      if (r && req) {
        req.pause()
        waiting = r.then(() => {
          waiting = null
          req.resume()
        })
      } else if (r) waiting = r.then(() => undefined)
    }
    await this.request(sql, [], {
      onMeta: (m) => {
        if (phase !== 0) return
        onColumns(columnsOf(m))
        phase = 1
      },
      onRow: (r, req) => {
        if (phase !== 1) return
        buf.push(r.map((c) => value(c, Infinity)))
        total++
        if (buf.length >= 1000) flush(req)
      },
      onDone: () => {
        if (phase === 1) phase = 2
      },
    })
    flush(null)
    await waiting
    return total
  }

  async cancel(): Promise<void> {
    this.conn.cancel()
  }

  async close(): Promise<void> {
    this.conn.close()
  }

  async useDatabase(db: string): Promise<boolean> {
    if (db) await this.exec(`USE ${quoteIdent('mssql', db)}`)
    return true
  }

  async setSchema(): Promise<void> {}
}

const q = (n: string) => quoteIdent('mssql', n)

const sys = (db: string, name: string) => `${q(db)}.sys.${name}`

function sqlType(name: string, maxLength: number, precision: number, scale: number): string {
  const n = name.toLowerCase()
  if (n === 'nvarchar' || n === 'nchar') return `${n}(${maxLength === -1 ? 'max' : maxLength / 2})`
  if (n === 'varchar' || n === 'char' || n === 'varbinary' || n === 'binary') return `${n}(${maxLength === -1 ? 'max' : maxLength})`
  if (n === 'decimal' || n === 'numeric') return `${n}(${precision},${scale})`
  if (n === 'datetime2' || n === 'time' || n === 'datetimeoffset') return `${n}(${scale})`
  return n
}

async function checkRows(s: Session, ref: TableRef): Promise<DesignCheck[]> {
  const r = await s.query(
    `SELECT c.name, c.definition, c.is_system_named, c.is_disabled FROM ${sys(ref.db, 'check_constraints')} c
     JOIN ${sys(ref.db, 'objects')} o ON o.object_id = c.parent_object_id JOIN ${sys(ref.db, 'schemas')} s ON s.schema_id = o.schema_id
     WHERE s.name = @p1 AND o.name = @p2 ORDER BY c.name`,
    [ref.schema || 'dbo', ref.table],
  )
  return r.rows.map((x) => ({
    name: str(x[0]), expr: unwrapCheck('mssql', str(x[1])), orig: str(x[0]), ...(bool(x[2]) ? { auto: true } : {}), ...(bool(x[3]) ? { extra: 'NOCHECK' } : {}),
  }))
}

async function columnRows(s: Session, ref: TableRef) {
  const db = ref.db
  return s.query(
    `SELECT c.name, t.name, c.max_length, c.precision, c.scale, c.is_nullable, dc.definition,
       CASE WHEN EXISTS (SELECT 1 FROM ${sys(db, 'index_columns')} ic JOIN ${sys(db, 'indexes')} i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
         WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END,
       c.is_identity, CAST(ISNULL(ep.value, '') AS nvarchar(4000)), CAST(idc.seed_value AS bigint), CAST(idc.increment_value AS bigint),
       c.is_computed, cc.definition, cc.is_persisted
     FROM ${sys(db, 'columns')} c JOIN ${sys(db, 'objects')} o ON o.object_id = c.object_id JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id
     JOIN ${sys(db, 'types')} t ON t.user_type_id = c.user_type_id
     LEFT JOIN ${sys(db, 'default_constraints')} dc ON dc.object_id = c.default_object_id
     LEFT JOIN ${sys(db, 'identity_columns')} idc ON idc.object_id = c.object_id AND idc.column_id = c.column_id
     LEFT JOIN ${sys(db, 'computed_columns')} cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
     LEFT JOIN ${sys(db, 'extended_properties')} ep ON ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.class = 1 AND ep.name = 'MS_Description'
     WHERE s.name = @p1 AND o.name = @p2 ORDER BY c.column_id`,
    [ref.schema || 'dbo', ref.table],
  )
}

export const mssqlDriver: DriverModule = {
  dialect: 'mssql',
  perDatabase: false,
  defaultDatabase: (c) => c.database || 'master',

  async open(o) {
    return new MssqlSession(await connect(o))
  },

  async version(s) {
    const r = await s.query("SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(100)), CAST(SERVERPROPERTY('Edition') AS nvarchar(200))")
    return `SQL Server ${str(r.rows[0]?.[0])} (${str(r.rows[0]?.[1])})`
  },

  async databases(s, o) {
    const r = await s.query(`SELECT name FROM sys.databases WHERE state_desc = 'ONLINE' AND HAS_DBACCESS(name) = 1${o.showSystem ? '' : ' AND database_id > 4'} ORDER BY name`)
    return { databases: r.rows.map((x) => str(x[0])), hasSchemas: true, defaultSchema: 'dbo' }
  },

  async schemas(s, db, o) {
    const filter = o.showSystem ? '1 = 1' : `s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') AND s.name NOT LIKE 'db[_]%'`
    const r = await s.query(`SELECT s.name FROM ${sys(db, 'schemas')} s WHERE ${filter} ORDER BY s.name`)
    return r.rows.map((x) => str(x[0]))
  },

  async objects(s, db, schema) {
    const r = await s.query(
      `SELECT o.name, RTRIM(o.type), CAST(ISNULL(ep.value, '') AS nvarchar(4000))
       FROM ${sys(db, 'objects')} o JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id
       LEFT JOIN ${sys(db, 'extended_properties')} ep ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.class = 1 AND ep.name = 'MS_Description'
       WHERE s.name = @p1 AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0 ORDER BY o.name`,
      [schema],
    )
    return r.rows.map((x): DbObject => ({ name: str(x[0]), kind: str(x[1]) === 'V' ? 'view' : 'table', comment: str(x[2]) }))
  },

  async columns(s, ref) {
    const r = await columnRows(s, ref)
    return r.rows.map((x): ColumnInfo => ({
      name: str(x[0]),
      type: sqlType(str(x[1]), Number(x[2]), Number(x[3]), Number(x[4])),
      nullable: bool(x[5]),
      default: x[6] === null ? null : str(x[6]),
      pk: bool(x[7]),
      autoIncrement: bool(x[8]),
      comment: str(x[9]),
      generated: bool(x[12]),
    }))
  },

  async indexes(s, ref) {
    const db = ref.db
    const r = await s.query(
      `SELECT i.name, i.is_unique, i.is_primary_key, col.name
       FROM ${sys(db, 'indexes')} i JOIN ${sys(db, 'index_columns')} ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       JOIN ${sys(db, 'columns')} col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
       JOIN ${sys(db, 'objects')} o ON o.object_id = i.object_id JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id
       WHERE s.name = @p1 AND o.name = @p2 AND i.name IS NOT NULL
       ORDER BY i.name, CASE WHEN ic.key_ordinal = 0 THEN 1 ELSE 0 END, ic.key_ordinal, ic.index_column_id`,
      [ref.schema || 'dbo', ref.table],
    )
    return groupIndexes(r.rows)
  },

  async ddl(s, ref, kind) {
    const db = ref.db
    const schema = ref.schema || 'dbo'
    const name = `${q(schema)}.${q(ref.table)}`
    if (kind === 'view') {
      const r = await s.query(
        `SELECT m.definition FROM ${sys(db, 'sql_modules')} m JOIN ${sys(db, 'objects')} o ON o.object_id = m.object_id
         JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id WHERE s.name = @p1 AND o.name = @p2`,
        [schema, ref.table],
      )
      return str(r.rows[0]?.[0]).trim()
    }
    const cols = await columnRows(s, ref)
    const lines = cols.rows.map((x) => {
      if (bool(x[12])) return `  ${q(str(x[0]))} AS ${str(x[13])}${bool(x[14]) ? ' PERSISTED' : ''}`
      const ident = bool(x[8]) ? ` IDENTITY(${str(x[10]) || 1},${str(x[11]) || 1})` : ''
      return `  ${q(str(x[0]))} ${sqlType(str(x[1]), Number(x[2]), Number(x[3]), Number(x[4]))}${ident}${bool(x[5]) ? ' NULL' : ' NOT NULL'}${x[6] !== null ? ' DEFAULT ' + str(x[6]) : ''}`
    })
    const ix = await mssqlDriver.indexes(s, ref)
    const pk = ix.find((i) => i.primary)
    if (pk) lines.push(`  CONSTRAINT ${q(pk.name)} PRIMARY KEY (${pk.columns.map(q).join(', ')})`)
    const fks = await s.query(
      `SELECT fk.name, pc.name, rs.name, rt.name, rc.name
       FROM ${sys(db, 'foreign_keys')} fk JOIN ${sys(db, 'foreign_key_columns')} fkc ON fkc.constraint_object_id = fk.object_id
       JOIN ${sys(db, 'columns')} pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
       JOIN ${sys(db, 'objects')} rt ON rt.object_id = fkc.referenced_object_id JOIN ${sys(db, 'schemas')} rs ON rs.schema_id = rt.schema_id
       JOIN ${sys(db, 'columns')} rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
       JOIN ${sys(db, 'objects')} o ON o.object_id = fk.parent_object_id JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id
       WHERE s.name = @p1 AND o.name = @p2 ORDER BY fk.name, fkc.constraint_column_id`,
      [schema, ref.table],
    )
    const byFk = new Map<string, { cols: string[]; ref: string; refCols: string[] }>()
    for (const f of fks.rows) {
      const k = str(f[0])
      const e = byFk.get(k) ?? { cols: [], ref: `${q(str(f[2]))}.${q(str(f[3]))}`, refCols: [] }
      e.cols.push(q(str(f[1])))
      e.refCols.push(q(str(f[4])))
      byFk.set(k, e)
    }
    for (const [k, e] of byFk) lines.push(`  CONSTRAINT ${q(k)} FOREIGN KEY (${e.cols.join(', ')}) REFERENCES ${e.ref} (${e.refCols.join(', ')})`)
    const checks = await checkRows(s, ref)
    for (const c of checks) lines.push(`  CONSTRAINT ${q(c.name)} CHECK (${c.expr})`)
    const out = [`CREATE TABLE ${name} (\n${lines.join(',\n')}\n);`]
    for (const c of checks) if (c.extra) out.push(`ALTER TABLE ${name} NOCHECK CONSTRAINT ${q(c.name)};`)
    for (const i of ix.filter((x) => !x.primary)) out.push(`CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${q(i.name)} ON ${name} (${i.columns.map(q).join(', ')});`)
    return out.join('\n\nGO\n\n')
  },

  async foreignKeys(s, ref) {
    const db = ref.db
    const r = await s.query(
      `SELECT fk.name, pc.name, rs.name, rt.name, rc.name
       FROM ${sys(db, 'foreign_keys')} fk
       JOIN ${sys(db, 'foreign_key_columns')} fkc ON fkc.constraint_object_id = fk.object_id
       JOIN ${sys(db, 'objects')} t ON t.object_id = fk.parent_object_id JOIN ${sys(db, 'schemas')} s ON s.schema_id = t.schema_id
       JOIN ${sys(db, 'columns')} pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
       JOIN ${sys(db, 'objects')} rt ON rt.object_id = fkc.referenced_object_id JOIN ${sys(db, 'schemas')} rs ON rs.schema_id = rt.schema_id
       JOIN ${sys(db, 'columns')} rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
       WHERE s.name = @p1 AND t.name = @p2 ORDER BY fk.name, fkc.constraint_column_id`,
      [ref.schema || 'dbo', ref.table],
    )
    return groupForeignKeys(r.rows, (schema, table) => ({ db: ref.db, schema, table }))
  },

  async schemaForeignKeys(s, db, schema) {
    const r = await s.query(
      `SELECT TOP 20000 t.name, fk.name, pc.name, rs.name, rt.name, rc.name
       FROM ${sys(db, 'foreign_keys')} fk
       JOIN ${sys(db, 'foreign_key_columns')} fkc ON fkc.constraint_object_id = fk.object_id
       JOIN ${sys(db, 'objects')} t ON t.object_id = fk.parent_object_id JOIN ${sys(db, 'schemas')} s ON s.schema_id = t.schema_id
       JOIN ${sys(db, 'columns')} pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
       JOIN ${sys(db, 'objects')} rt ON rt.object_id = fkc.referenced_object_id JOIN ${sys(db, 'schemas')} rs ON rs.schema_id = rt.schema_id
       JOIN ${sys(db, 'columns')} rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
       WHERE s.name = @p1 ORDER BY t.name, fk.name, fkc.constraint_column_id`,
      [schema || 'dbo'],
    )
    return groupSchemaForeignKeys(r.rows, (sch, table) => ({ db, schema: sch, table }))
  },

  async completion(s, db, schema) {
    const r = await s.query(
      `SELECT TOP 50000 o.name, c.name FROM ${sys(db, 'columns')} c JOIN ${sys(db, 'objects')} o ON o.object_id = c.object_id
       JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id WHERE s.name = @p1 AND o.type IN ('U', 'V') ORDER BY o.name, c.column_id`,
      [schema || 'dbo'],
    )
    return groupColumns(r.rows)
  },

  async searchNames(s, db, like) {
    const objs = await s.query(
      `SELECT sc.name, o.name, RTRIM(o.type), ISNULL(p.name, '') FROM ${sys(db, 'objects')} o JOIN ${sys(db, 'schemas')} sc ON sc.schema_id = o.schema_id
       LEFT JOIN ${sys(db, 'objects')} p ON p.object_id = o.parent_object_id
       WHERE o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF', 'TR', 'SO') AND o.is_ms_shipped = 0 AND o.name LIKE @p1 ESCAPE '\\' ORDER BY 1, 2`,
      [like],
    )
    const cols = await s.query(
      `SELECT TOP 1000 sc.name, o.name, c.name, t.name FROM ${sys(db, 'columns')} c JOIN ${sys(db, 'objects')} o ON o.object_id = c.object_id
       JOIN ${sys(db, 'schemas')} sc ON sc.schema_id = o.schema_id JOIN ${sys(db, 'types')} t ON t.user_type_id = c.user_type_id
       WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND c.name LIKE @p1 ESCAPE '\\' ORDER BY 1, 2, c.column_id`,
      [like],
    )
    const kind = (k: string) => ({ U: 'table', V: 'view', P: 'procedure', TR: 'trigger', SO: 'sequence' } as Record<string, string>)[k] ?? 'function'
    return [
      ...objs.rows.map((x) => ({ db, schema: str(x[0]), kind: kind(str(x[2])) as SearchHit['kind'], table: str(x[2]) === 'TR' ? str(x[3]) : str(x[1]), name: str(x[1]), extra: '' })),
      ...cols.rows.map((x) => ({ db, schema: str(x[0]), kind: 'column' as const, table: str(x[1]), name: str(x[2]), extra: str(x[3]) })),
    ]
  },

  users: {
    async list(s) {
      const r = await s.query(
        `SELECT name, type_desc, is_disabled, IS_SRVROLEMEMBER('sysadmin', name) FROM sys.server_principals WHERE type IN ('S', 'U', 'G') AND name NOT LIKE '##%' ORDER BY name`,
      )
      return r.rows.map((x) => ({ name: str(x[0]), host: '', login: !bool(x[2]), superuser: Number(x[3]) === 1, attrs: [str(x[1]), Number(x[3]) === 1 ? 'sysadmin' : '', bool(x[2]) ? 'DISABLED' : ''].filter(Boolean) }))
    },
    async grants(s, name, _host, db) {
      const perms = await s.query(
        // Concatenating strings with different collations in SQL errors out, so fetch pieces and join here
        `SELECT p.state_desc, p.permission_name, p.class, os.name, o.name, sc.name, p.class_desc
         FROM ${sys(db, 'database_permissions')} p JOIN ${sys(db, 'database_principals')} u ON u.principal_id = p.grantee_principal_id
         LEFT JOIN ${sys(db, 'objects')} o ON p.class = 1 AND o.object_id = p.major_id LEFT JOIN ${sys(db, 'schemas')} os ON os.schema_id = o.schema_id
         LEFT JOIN ${sys(db, 'schemas')} sc ON p.class = 3 AND sc.schema_id = p.major_id
         WHERE u.sid = SUSER_SID(@p1)`,
        [name],
      )
      const on = (x: Cell[]) => (Number(x[2]) === 0 ? 'DATABASE' : Number(x[2]) === 1 ? `${str(x[3]) || '?'}.${str(x[4]) || '?'}` : Number(x[2]) === 3 ? `SCHEMA::${str(x[5]) || '?'}` : str(x[6]))
      const lines = perms.rows.map((x) => `${str(x[0])} ${str(x[1])} ON ${on(x)}`).sort()
      const roles = await s.query(
        `SELECT r.name FROM ${sys(db, 'database_role_members')} m JOIN ${sys(db, 'database_principals')} r ON r.principal_id = m.role_principal_id
         JOIN ${sys(db, 'database_principals')} u ON u.principal_id = m.member_principal_id WHERE u.sid = SUSER_SID(@p1) ORDER BY 1`,
        [name],
      )
      return [...roles.rows.map((x) => `MEMBER OF ${str(x[0])}`), ...lines]
    },
  },

  stats: async (s) => {
    const r = await s.query(
      `SELECT RTRIM(counter_name), RTRIM(instance_name), CAST(cntr_value AS float) FROM sys.dm_os_performance_counters
       WHERE counter_name IN ('Batch Requests/sec', 'User Connections', 'Transactions/sec', 'Lock Waits/sec', 'Processes blocked', 'Page life expectancy')`,
    )
    const pick = (name: string, inst = '') => Number(r.rows.find((x) => str(x[0]) === name && (!inst || str(x[1]) === inst))?.[2] ?? 0)
    const act = await s.query(`SELECT COUNT(*) FROM sys.dm_exec_requests WHERE session_id <> @@SPID AND status IN ('running', 'runnable', 'suspended') AND session_id > 50`)
    const up = await s.query('SELECT DATEDIFF(SECOND, sqlserver_start_time, GETDATE()) FROM sys.dm_os_sys_info').catch(() => ({ rows: [[null]] as Cell[][] }))
    return {
      gauges: { connections: pick('User Connections'), active: Number(act.rows[0]?.[0] ?? 0), lockWaits: pick('Processes blocked') },
      counters: { queries: pick('Batch Requests/sec'), transactions: pick('Transactions/sec', '_Total'), lockWaitEvents: pick('Lock Waits/sec', '_Total') },
      info: { uptime: str(up.rows[0]?.[0]) },
    }
  },

  partitions: async (s, ref) => {
    const db = ref.db
    const name = `${q(ref.schema || 'dbo')}.${q(ref.table)}`
    const r = await s.query(
      `SELECT CAST(p.partition_number AS nvarchar(10)), COALESCE(CONVERT(nvarchar(4000), rv.value), N''), p.rows, pf.name, pf.type_desc, pf.boundary_value_on_right
       FROM ${sys(db, 'partitions')} p
       JOIN ${sys(db, 'indexes')} i ON i.object_id = p.object_id AND i.index_id = p.index_id AND i.index_id IN (0, 1)
       JOIN ${sys(db, 'partition_schemes')} ps ON ps.data_space_id = i.data_space_id
       JOIN ${sys(db, 'partition_functions')} pf ON pf.function_id = ps.function_id
       LEFT JOIN ${sys(db, 'partition_range_values')} rv ON rv.function_id = pf.function_id AND rv.boundary_id = p.partition_number
       WHERE p.object_id = OBJECT_ID(@p1) ORDER BY p.partition_number`,
      [`${db ? q(db) + '.' : ''}${name}`],
    )
    if (!r.rows.length) return { method: '', parts: [] }
    const right = bool(r.rows[0][5])
    return {
      method: `${str(r.rows[0][4])} ${str(r.rows[0][3])}`,
      parts: r.rows.map((x) => ({ name: t('파티션 {n}', { n: str(x[0]) }), bound: str(x[1]) ? `${right ? '<' : '<='} ${str(x[1])}` : '', rows: x[2] === null ? null : Number(x[2]) })),
    }
  },

  locks: async (s) => {
    const r = await s.query(
      `SELECT CAST(r.session_id AS varchar(10)), ws.login_name, COALESCE(wt.text, N''), CAST(r.blocking_session_id AS varchar(10)), COALESCE(bs.login_name, N''), COALESCE(bt.text, N''),
         r.wait_time / 1000, r.wait_type, COALESCE(r.wait_resource, N'')
       FROM sys.dm_exec_requests r
       JOIN sys.dm_exec_sessions ws ON ws.session_id = r.session_id
       LEFT JOIN sys.dm_exec_sessions bs ON bs.session_id = r.blocking_session_id
       LEFT JOIN sys.dm_exec_connections bc ON bc.session_id = r.blocking_session_id
       OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) wt
       OUTER APPLY sys.dm_exec_sql_text(bc.most_recent_sql_handle) bt
       WHERE r.blocking_session_id > 0
       ORDER BY r.wait_time DESC`,
    )
    return r.rows.map((x) => ({ waiting: str(x[0]), waitingUser: str(x[1]), waitingQuery: str(x[2]), blocking: str(x[3]), blockingUser: str(x[4]), blockingQuery: str(x[5]), seconds: x[6] === null || x[6] === undefined ? null : Number(x[6]), lock: str(x[7]).trim(), object: str(x[8]) }))
  },

  sessions: {
    async list(s) {
      const r = await s.query(
        `SELECT CAST(s.session_id AS nvarchar(10)), ISNULL(s.login_name, ''), ISNULL(DB_NAME(s.database_id), ''), ISNULL(s.host_name, ''), ISNULL(s.program_name, ''),
           ISNULL(r.status, s.status), DATEDIFF(SECOND, ISNULL(r.start_time, s.last_request_start_time), GETDATE()), ISNULL(t.text, ''),
           CASE WHEN s.session_id = @@SPID THEN 1 ELSE 0 END
         FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
         OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
         WHERE s.is_user_process = 1 ORDER BY s.session_id`,
      )
      return r.rows.map((x) => ({ id: str(x[0]), user: str(x[1]), db: str(x[2]), host: str(x[3]), app: str(x[4]), state: str(x[5]), seconds: x[6] === null ? null : Number(x[6]), query: str(x[7]), own: bool(x[8]) }))
    },
    async kill(s, id, queryOnly) {
      if (queryOnly) throw new Error(t('SQL Server는 쿼리만 취소할 수 없어요. 세션을 끊어 주세요.'))
      if (!/^\d+$/.test(id)) throw new Error(t('잘못된 요청'))
      await s.exec(`KILL ${Number(id)}`)
    },
  },

  async extras(s, db, schema) {
    const r = await s.query(
      `SELECT CAST(o.object_id AS nvarchar(20)), o.name, RTRIM(o.type), ISNULL(p.name, '')
       FROM ${sys(db, 'objects')} o JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id
       LEFT JOIN ${sys(db, 'objects')} p ON p.object_id = o.parent_object_id
       WHERE s.name = @p1 AND o.type IN ('P', 'FN', 'IF', 'TF', 'TR', 'SO', 'SN') AND o.is_ms_shipped = 0 ORDER BY o.name`,
      [schema || 'dbo'],
    )
    const kindOf = (type: string) => (type === 'P' ? 'procedure' : type === 'TR' ? 'trigger' : type === 'SO' ? 'sequence' : type === 'SN' ? 'synonym' : 'function') as 'procedure' | 'trigger' | 'sequence' | 'function' | 'synonym'
    const ty = await s.query(
      `SELECT CAST(t.user_type_id AS nvarchar(20)), t.name FROM ${sys(db, 'types')} t JOIN ${sys(db, 'schemas')} s ON s.schema_id = t.schema_id
       WHERE s.name = @p1 AND t.is_user_defined = 1 AND t.is_table_type = 0 ORDER BY t.name`,
      [schema || 'dbo'],
    )
    return [
      ...r.rows.map((x) => ({ kind: kindOf(str(x[2])), name: str(x[1]), id: str(x[0]), table: str(x[3]), args: '' })),
      ...ty.rows.map((x) => ({ kind: 'type' as const, name: str(x[1]), id: 'type:' + str(x[0]), table: '', args: '' })),
    ]
  },

  async source(s, db, schema, kind, id) {
    if (kind === 'type') {
      const m = /^type:(\d+)$/.exec(id)
      if (!m) throw new Error(t('잘못된 요청'))
      const r = await s.query(
        `SELECT t.name, TYPE_NAME(t.system_type_id), t.max_length, t.precision, t.scale, t.is_nullable FROM ${sys(db, 'types')} t WHERE t.user_type_id = @p1`,
        [Number(m[1])],
      )
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      const base = str(x[1])
      const len = Number(x[2])
      const size = /char|binary/i.test(base) ? `(${len === -1 ? 'max' : /^n/i.test(base) ? len / 2 : len})` : /decimal|numeric/i.test(base) ? `(${str(x[3])}, ${str(x[4])})` : ''
      return `CREATE TYPE ${q(schema || 'dbo')}.${q(str(x[0]))} FROM ${base}${size}${bool(x[5]) ? ' NULL' : ' NOT NULL'};`
    }
    if (!/^-?\d+$/.test(id)) throw new Error(t('잘못된 요청'))
    if (kind === 'synonym') {
      const r = await s.query(`SELECT name, base_object_name FROM ${sys(db, 'synonyms')} WHERE object_id = @p1`, [Number(id)])
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      return `CREATE SYNONYM ${q(schema || 'dbo')}.${q(str(x[0]))} FOR ${str(x[1])};`
    }
    if (kind === 'sequence') {
      const r = await s.query(
        `SELECT q.name, TYPE_NAME(q.system_type_id), CAST(q.start_value AS nvarchar(50)), CAST(q.increment AS nvarchar(50)), CAST(q.minimum_value AS nvarchar(50)),
           CAST(q.maximum_value AS nvarchar(50)), q.is_cycling FROM ${sys(db, 'sequences')} q WHERE q.object_id = @p1`,
        [Number(id)],
      )
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      return `CREATE SEQUENCE ${q(schema || 'dbo')}.${q(str(x[0]))} AS ${str(x[1])} START WITH ${str(x[2])} INCREMENT BY ${str(x[3])} MINVALUE ${str(x[4])} MAXVALUE ${str(x[5])}${bool(x[6]) ? ' CYCLE' : ' NO CYCLE'};`
    }
    const r = await s.query(`SELECT m.definition FROM ${sys(db, 'sql_modules')} m WHERE m.object_id = @p1`, [Number(id)])
    const text = r.rows[0]?.[0]
    if (text === null || text === undefined) throw new Error(t('원본을 볼 수 없어요 (권한이 없거나 암호화된 개체예요)'))
    return str(text).trim()
  },

  async routines(s, db, _schema, _kind, id) {
    if (!/^\d+$/.test(id)) throw new Error(t('잘못된 요청'))
    const o = await s.query(`SELECT o.name, RTRIM(o.type), (SELECT m.definition FROM ${sys(db, 'sql_modules')} m WHERE m.object_id = o.object_id) FROM ${sys(db, 'objects')} o WHERE o.object_id = @p1`, [Number(id)])
    const head = o.rows[0]
    if (!head) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
    const r = await s.query(
      `SELECT p.parameter_id, p.name, t.name, p.max_length, p.precision, p.scale, p.is_output, t.is_user_defined, t.is_table_type, ts.name
       FROM ${sys(db, 'parameters')} p JOIN ${sys(db, 'types')} t ON t.user_type_id = p.user_type_id JOIN ${sys(db, 'schemas')} ts ON ts.schema_id = t.schema_id
       WHERE p.object_id = @p1 ORDER BY p.parameter_id`,
      [Number(id)],
    )
    const typeOf = (x: Cell[]) => (bool(x[7]) ? `${q(str(x[9]))}.${q(str(x[2]))}` : sqlType(str(x[2]), Number(x[3]), Number(x[4]), Number(x[5])))
    const args = r.rows.filter((x) => Number(x[0]) > 0)
    const nameOf = (x: Cell[]) => str(x[1]).replace(/^@/, '')
    // sys.parameters has no defaults for T-SQL code
    const defaults = head[2] === null ? {} : headerDefaults('mssql', str(head[2]), args.map(nameOf))
    const type = str(head[1])
    return [{
      kind: type === 'P' ? 'procedure' : 'function', name: str(head[0]), pkg: '', rows: type === 'IF' || type === 'TF',
      params: args.map((x) => routineParam(nameOf(x), typeOf(x), bool(x[6]) ? 'inout' : 'in', defaults[nameOf(x).toLowerCase()] ?? null, bool(x[8]) ? { tableType: true } : {})),
      returns: type === 'P' ? '' : type === 'FN' ? typeOf(r.rows.find((x) => Number(x[0]) === 0) ?? []) : 'TABLE',
    }]
  },
  async design(s, ref) {
    const db = ref.db
    const schema = ref.schema || 'dbo'
    const tb = await s.query(
      `SELECT CAST(ISNULL(ep.value, '') AS nvarchar(4000)) FROM ${sys(db, 'objects')} o JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id
       LEFT JOIN ${sys(db, 'extended_properties')} ep ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.class = 1 AND ep.name = 'MS_Description'
       WHERE s.name = @p1 AND o.name = @p2 AND o.type = 'U'`,
      [schema, ref.table],
    )
    if (!tb.rows.length) throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
    const cols = await columnRows(s, ref)
    const pk = (await mssqlDriver.indexes(s, ref)).find((i) => i.primary)
    const ix = await s.query(
      `SELECT i.name, i.is_unique, col.name, i.is_unique_constraint
       FROM ${sys(db, 'indexes')} i JOIN ${sys(db, 'index_columns')} ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       JOIN ${sys(db, 'columns')} col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
       JOIN ${sys(db, 'objects')} o ON o.object_id = i.object_id JOIN ${sys(db, 'schemas')} s ON s.schema_id = o.schema_id
       WHERE s.name = @p1 AND o.name = @p2 AND i.name IS NOT NULL AND i.is_primary_key = 0 AND ic.is_included_column = 0
       ORDER BY i.name, ic.key_ordinal`,
      [schema, ref.table],
    )
    const fks = await s.query(
      `SELECT fk.name, pc.name, rs.name, rt.name, rc.name, fk.update_referential_action_desc, fk.delete_referential_action_desc
       FROM ${sys(db, 'foreign_keys')} fk
       JOIN ${sys(db, 'foreign_key_columns')} fkc ON fkc.constraint_object_id = fk.object_id
       JOIN ${sys(db, 'objects')} t ON t.object_id = fk.parent_object_id JOIN ${sys(db, 'schemas')} s ON s.schema_id = t.schema_id
       JOIN ${sys(db, 'columns')} pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
       JOIN ${sys(db, 'objects')} rt ON rt.object_id = fkc.referenced_object_id JOIN ${sys(db, 'schemas')} rs ON rs.schema_id = rt.schema_id
       JOIN ${sys(db, 'columns')} rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
       WHERE s.name = @p1 AND t.name = @p2 ORDER BY fk.name, fkc.constraint_column_id`,
      [schema, ref.table],
    )
    return {
      name: ref.table,
      comment: str(tb.rows[0][0]),
      columns: cols.rows.map((x) => ({
        name: str(x[0]),
        type: sqlType(str(x[1]), Number(x[2]), Number(x[3]), Number(x[4])),
        nullable: bool(x[5]),
        default: x[6] === null ? '' : str(x[6]),
        autoIncrement: bool(x[8]),
        comment: str(x[9]),
        generated: bool(x[12]),
        orig: str(x[0]),
      })),
      primaryKey: pk?.columns ?? [],
      pkName: pk?.name ?? '',
      indexes: groupDesignIndexes(ix.rows, t('(식)')),
      foreignKeys: groupDesignFks(fks.rows),
      checks: await checkRows(s, ref),
      unsupported: [],
    }
  },
}
