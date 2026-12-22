// PostgreSQL (pg + pg-cursor, pure JS). Explorer levels: DB → schema → table/view; each DB gets its own connection
import pg from 'pg'
import Cursor from 'pg-cursor'
import { unwrapCheck } from '../../shared/check'
import { literal, quoteIdent } from '../../shared/dialect'
import { t } from '../../shared/i18n'
import type { Cell, ColumnInfo, DbObject, ResultColumn, StatementResult, TableRef } from '../../shared/types'
import { toCell, toParam } from '../values'
import { bool, elapsed, readSslFiles, tlsServerName, groupColumns, groupDesignFks, groupDesignIndexes, groupForeignKeys, groupIndexes, groupSchemaForeignKeys, routineParam, Session, str, type DriverModule, type OnColumns, type OnRows, type OpenOptions, type Rows } from './base'
import { errorMessage } from '../errors'

/** Value conversion: only booleans and small ints/floats become JS values; everything else (dates, bigint, numeric, json, arrays) stays as the DB's string, keeping precision/format so edited values can be sent back unchanged */
const RAW = (v: string) => v
function getTypeParser(oid: number, format?: string): (v: string) => unknown {
  if (format === 'binary') return pg.types.getTypeParser(oid, 'binary') as (v: string) => unknown
  switch (oid) {
    case 16:
      return (v) => v === 't'
    case 21:
    case 23:
    case 26:
    case 700:
    case 701:
      return (v) => Number(v)
    case 17:
      return pg.types.getTypeParser(17, 'text') as (v: string) => unknown
    default:
      return RAW
  }
}

const KNOWN_TYPES: Record<number, string> = {
  16: 'bool', 17: 'bytea', 18: 'char', 19: 'name', 20: 'int8', 21: 'int2', 23: 'int4', 25: 'text', 26: 'oid', 114: 'json', 142: 'xml',
  700: 'float4', 701: 'float8', 790: 'money', 1042: 'bpchar', 1043: 'varchar', 1082: 'date', 1083: 'time', 1114: 'timestamp',
  1184: 'timestamptz', 1186: 'interval', 1266: 'timetz', 1560: 'bit', 1562: 'varbit', 1700: 'numeric', 2950: 'uuid', 3802: 'jsonb',
  1000: '_bool', 1005: '_int2', 1007: '_int4', 1016: '_int8', 1009: '_text', 1015: '_varchar', 1021: '_float4', 1022: '_float8',
}

type Field = { name: string; dataTypeID: number }
type PgError = Error & { detail?: string; hint?: string; position?: string; where?: string }

function pgError(e: unknown, sql?: string): Error {
  const err = e as PgError
  if (!(err instanceof Error)) return new Error(String(e))
  const parts = [errorMessage(err)]
  if (err.detail) parts.push(err.detail)
  if (err.hint) parts.push(t('힌트: {hint}', { hint: err.hint }))
  if (err.position && sql) {
    const pos = Number(err.position) - 1
    const line = sql.slice(0, pos).split('\n').length
    parts.push(t('위치: {line}번째 줄', { line }))
  }
  // Keep code (used to detect dropped-connection errors)
  return Object.assign(new Error(parts.join('\n')), { code: (err as { code?: string }).code })
}

function clientOf(o: OpenOptions): pg.Client {
  const c = o.config
  return new pg.Client({
    host: o.endpoint.host,
    port: o.endpoint.port,
    user: c.user,
    password: o.password,
    database: o.database || 'postgres',
    ssl: c.ssl === 'off' ? false : { rejectUnauthorized: c.ssl === 'verify', ...readSslFiles(o), ...(tlsServerName(o) ? { servername: tlsServerName(o) } : {}) },
    connectionTimeoutMillis: 15_000,
    application_name: 'DBoard',
    types: { getTypeParser } as never,
  })
}

export class PgSession extends Session {
  readonly dialect = 'postgres' as const
  private typeNames = new Map<number, string>(Object.entries(KNOWN_TYPES).map(([k, v]) => [Number(k), v]))

  constructor(private client: pg.Client, private opts: OpenOptions) {
    super()
    const die = () => {
      this.dead = true
    }
    client.on('error', die)
    client.on('end', die)
  }

  /** Unknown type OIDs are looked up once and cached */
  private async columnsOf(fields: Field[]): Promise<ResultColumn[]> {
    const unknown = [...new Set(fields.map((f) => f.dataTypeID).filter((id) => !this.typeNames.has(id)))]
    if (unknown.length) {
      try {
        const r = await this.client.query({ text: 'SELECT oid, format_type(oid, NULL) FROM pg_type WHERE oid = ANY($1::oid[])', values: [unknown], rowMode: 'array' })
        for (const row of r.rows as unknown[][]) this.typeNames.set(Number(row[0]), String(row[1]))
      } catch {
        // Show results even if type names are unknown
      }
    }
    return fields.map((f) => ({ name: f.name, type: this.typeNames.get(f.dataTypeID) ?? String(f.dataTypeID) }))
  }

  protected async runRaw(sql: string, maxRows: number): Promise<StatementResult[]> {
    const t0 = performance.now()
    const cursor = this.client.query(new Cursor(sql, [], { rowMode: 'array' }))
    try {
      const { rows, result } = await new Promise<{ rows: unknown[][]; result: { fields: Field[]; rowCount: number | null; command: string | null } }>((resolve, reject) => {
        cursor.read(maxRows + 1, (err, rows, result) => (err ? reject(err) : resolve({ rows: rows as unknown[][], result: result as never })))
      })
      const ms = elapsed(t0)
      const fields = result?.fields ?? []
      if (fields.length === 0) {
        const affected = /^(INSERT|UPDATE|DELETE|MERGE|COPY|SELECT)$/.test(result?.command ?? '') ? result.rowCount : null
        return [{ sql, columns: null, rows: [], truncated: false, affected, ms }]
      }
      const columns = await this.columnsOf(fields)
      const truncated = rows.length > maxRows
      const affected = /^(INSERT|UPDATE|DELETE|MERGE)$/.test(result?.command ?? '') ? result.rowCount : null
      return [{ sql, columns, rows: rows.slice(0, maxRows).map((r) => r.map((v) => toCell(v))), truncated, affected, ms }]
    } catch (e) {
      throw pgError(e, sql)
    } finally {
      await cursor.close().catch(() => undefined)
    }
  }

  protected async queryRaw(sql: string, params: Cell[], binLimit: number): Promise<Rows> {
    try {
      const r = await this.client.query({ text: sql, values: params.map(toParam), rowMode: 'array' })
      return { columns: await this.columnsOf(r.fields), rows: (r.rows as unknown[][]).map((row) => row.map((v) => toCell(v, binLimit))) }
    } catch (e) {
      throw pgError(e, sql)
    }
  }

  protected async execRaw(sql: string, params: Cell[]): Promise<number | null> {
    try {
      const r = await this.client.query({ text: sql, values: params.map(toParam) })
      return r.rowCount
    } catch (e) {
      throw pgError(e, sql)
    }
  }

  protected async streamRaw(sql: string, onColumns: OnColumns, onRows: OnRows): Promise<number> {
    const cursor = this.client.query(new Cursor(sql, [], { rowMode: 'array' }))
    let total = 0
    let first = true
    try {
      for (;;) {
        const { rows, result } = await new Promise<{ rows: unknown[][]; result: { fields: Field[] } }>((resolve, reject) => {
          cursor.read(1000, (err, rows, result) => (err ? reject(err) : resolve({ rows: rows as unknown[][], result: result as never })))
        })
        if (first) {
          onColumns(await this.columnsOf(result?.fields ?? []))
          first = false
        }
        if (rows.length === 0) return total
        total += rows.length
        await onRows(rows.map((r) => r.map((v) => toCell(v, Infinity))))
      }
    } catch (e) {
      throw pgError(e, sql)
    } finally {
      await cursor.close().catch(() => undefined)
    }
  }

  async cancel(): Promise<void> {
    const pid = (this.client as unknown as { processID?: number }).processID
    if (!pid) return
    const other = clientOf(this.opts)
    await other.connect()
    try {
      await other.query('SELECT pg_cancel_backend($1)', [pid])
    } finally {
      await other.end().catch(() => undefined)
    }
  }

  async close(): Promise<void> {
    await this.client.end().catch(() => undefined)
  }

  async useDatabase(db: string): Promise<boolean> {
    return !db || db === (this.opts.database || 'postgres')
  }

  async setSchema(schema: string): Promise<void> {
    const path = !schema || schema === 'public' ? '"$user", public' : `${quoteIdent('postgres', schema)}, public`
    await this.exec(`SET search_path TO ${path}`)
  }
}

const SYS_SCHEMA = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`

async function tableOid(s: Session, ref: TableRef): Promise<number> {
  const r = await s.query('SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2', [ref.schema, ref.table])
  if (!r.rows.length) throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
  return Number(r.rows[0][0])
}

const SERIAL = /^nextval\('((?:[^']|'')+)'::regclass\)$/

/** Column info + IDENTITY kind ('a' always / 'd' by default / '' none) */
async function pgColumns(s: Session, ref: TableRef): Promise<(ColumnInfo & { identity: string })[]> {
  const r = await s.query(
    `SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
       EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)),
       a.attidentity <> '' OR COALESCE(pg_get_expr(d.adbin, d.adrelid), '') LIKE 'nextval(%',
       COALESCE(col_description(c.oid, a.attnum), ''), a.attidentity::text, a.attgenerated <> ''
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    [ref.schema, ref.table],
  )
  return r.rows.map((x) => ({
    name: str(x[0]),
    type: str(x[1]),
    nullable: bool(x[2]),
    default: x[3] === null ? null : str(x[3]),
    pk: bool(x[4]),
    autoIncrement: bool(x[5]),
    comment: str(x[6]),
    identity: str(x[7]).trim(),
    generated: bool(x[8]),
  }))
}

export const postgresDriver: DriverModule = {
  dialect: 'postgres',
  perDatabase: true,
  defaultDatabase: (c) => c.database || 'postgres',

  async open(o) {
    const client = clientOf(o)
    try {
      await client.connect()
    } catch (e) {
      await client.end().catch(() => undefined)
      throw pgError(e)
    }
    return new PgSession(client, o)
  },

  async version(s) {
    const r = await s.query('SELECT version()')
    return str(r.rows[0]?.[0]).split(' on ')[0].split(',')[0]
  },

  async databases(s, o) {
    const r = await s.query(`SELECT datname FROM pg_database WHERE datallowconn${o.showSystem ? '' : ' AND NOT datistemplate'} ORDER BY datname`)
    return { databases: r.rows.map((x) => str(x[0])), hasSchemas: true, defaultSchema: 'public' }
  },

  async schemas(s, _db, o) {
    const r = await s.query(`SELECT n.nspname FROM pg_namespace n WHERE ${o.showSystem ? 'true' : SYS_SCHEMA} ORDER BY n.nspname`)
    return r.rows.map((x) => str(x[0]))
  },

  async objects(s, _db, schema) {
    const r = await s.query(
      `SELECT c.relname, c.relkind, COALESCE(obj_description(c.oid, 'pg_class'), '')
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition ORDER BY c.relname`,
      [schema],
    )
    return r.rows.map((x): DbObject => ({ name: str(x[0]), kind: str(x[1]) === 'v' || str(x[1]) === 'm' ? 'view' : 'table', comment: str(x[2]), ...(str(x[1]) === 'm' ? { materialized: true } : {}) }))
  },

  async columns(s, ref) {
    return (await pgColumns(s, ref)).map(({ identity: _identity, ...c }) => c)
  },

  async indexes(s, ref) {
    const r = await s.query(
      `SELECT ic.relname, i.indisunique, i.indisprimary, pg_get_indexdef(i.indexrelid, k.n, true)
       FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace ns ON ns.oid = c.relnamespace CROSS JOIN LATERAL generate_series(1, i.indnatts) AS k(n)
       WHERE ns.nspname = $1 AND c.relname = $2 ORDER BY ic.relname, k.n`,
      [ref.schema, ref.table],
    )
    return groupIndexes(r.rows)
  },

  async ddl(s, ref, kind) {
    const oid = await tableOid(s, ref)
    const name = `${quoteIdent('postgres', ref.schema)}.${quoteIdent('postgres', ref.table)}`
    if (kind === 'view') {
      const r = await s.query('SELECT pg_get_viewdef($1::oid, true), relkind FROM pg_class WHERE oid = $1::oid', [oid])
      const mat = str(r.rows[0]?.[1]) === 'm'
      return `${mat ? 'CREATE MATERIALIZED VIEW' : 'CREATE OR REPLACE VIEW'} ${name} AS\n${str(r.rows[0]?.[0]).trim().replace(/;$/, '')};`
    }
    const cols = await pgColumns(s, ref)
    // Auto numbering: IDENTITY as GENERATED … AS IDENTITY; serial creates the sequence first and ties it to the table; computed columns as GENERATED … STORED
    const seqs: { seq: string; col: string }[] = []
    const lines = cols.map((c) => {
      let extra = c.default !== null ? ' DEFAULT ' + c.default : ''
      if (c.identity) extra = c.identity === 'a' ? ' GENERATED ALWAYS AS IDENTITY' : ' GENERATED BY DEFAULT AS IDENTITY'
      else if (c.generated) extra = ` GENERATED ALWAYS AS (${c.default ?? ''}) STORED`
      else {
        const seq = SERIAL.exec(c.default ?? '')
        if (seq) seqs.push({ seq: seq[1].replace(/''/g, "'"), col: c.name })
      }
      return `  ${quoteIdent('postgres', c.name)} ${c.type}${c.nullable ? '' : ' NOT NULL'}${extra}`
    })
    const cons = await s.query(
      `SELECT conname, pg_get_constraintdef(oid, true) FROM pg_constraint WHERE conrelid = $1::oid AND contype <> 'n' ORDER BY contype = 'p' DESC, conname`,
      [oid],
    )
    for (const c of cons.rows) lines.push(`  CONSTRAINT ${quoteIdent('postgres', str(c[0]))} ${str(c[1])}`)
    const out = [
      ...seqs.map((x) => `CREATE SEQUENCE IF NOT EXISTS ${x.seq};`),
      `CREATE TABLE ${name} (\n${lines.join(',\n')}\n);`,
      ...seqs.map((x) => `ALTER SEQUENCE ${x.seq} OWNED BY ${name}.${quoteIdent('postgres', x.col)};`),
    ]
    const idx = await s.query(
      `SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i WHERE i.indrelid = $1::oid
         AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid) ORDER BY 1`,
      [oid],
    )
    for (const i of idx.rows) out.push(str(i[0]) + ';')
    const tc = await s.query(`SELECT obj_description($1::oid, 'pg_class')`, [oid])
    if (tc.rows[0]?.[0]) out.push(`COMMENT ON TABLE ${name} IS '${str(tc.rows[0][0]).replace(/'/g, "''")}';`)
    for (const c of cols) if (c.comment) out.push(`COMMENT ON COLUMN ${name}.${quoteIdent('postgres', c.name)} IS '${c.comment.replace(/'/g, "''")}';`)
    return out.join('\n\n')
  },

  async foreignKeys(s, ref) {
    const r = await s.query(
      `SELECT c.conname, a.attname, rn.nspname, rc.relname, ra.attname
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_class rc ON rc.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(col, refcol, n)
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col
       JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.refcol
       WHERE c.contype = 'f' AND n.nspname = $1 AND t.relname = $2 ORDER BY c.conname, k.n`,
      [ref.schema, ref.table],
    )
    return groupForeignKeys(r.rows, (schema, table) => ({ db: ref.db, schema, table }))
  },

  async schemaForeignKeys(s, db, schema) {
    const r = await s.query(
      `SELECT t.relname, c.conname, a.attname, rn.nspname, rc.relname, ra.attname
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_class rc ON rc.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(col, refcol, n)
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col
       JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.refcol
       WHERE c.contype = 'f' AND n.nspname = $1 ORDER BY t.relname, c.conname, k.n LIMIT 20000`,
      [schema],
    )
    return groupSchemaForeignKeys(r.rows, (sch, table) => ({ db, schema: sch, table }))
  },

  async completion(s, _db, schema) {
    const r = await s.query(
      `SELECT c.relname, a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum LIMIT 50000`,
      [schema],
    )
    return groupColumns(r.rows)
  },

  async searchNames(s, db, like, o) {
    const sys = o.showSystem ? 'true' : SYS_SCHEMA
    const objs = await s.query(
      `SELECT n.nspname, c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE ${sys} AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND c.relname ILIKE $1 ORDER BY 1, 2 LIMIT 1000`,
      [like],
    )
    const cols = await s.query(
      `SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE ${sys} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped AND a.attname ILIKE $1 ORDER BY 1, 2, a.attnum LIMIT 1000`,
      [like],
    )
    const fns = await s.query(
      `SELECT n.nspname, p.proname, p.prokind FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${sys} AND p.prokind IN ('f', 'p') AND p.proname ILIKE $1 ORDER BY 1, 2 LIMIT 500`,
      [like],
    )
    const kind = (k: string) => (k === 'v' || k === 'm' ? 'view' : k === 'S' ? 'sequence' : 'table') as 'view' | 'sequence' | 'table'
    return [
      ...objs.rows.map((x) => ({ db, schema: str(x[0]), kind: kind(str(x[2])), table: str(x[1]), name: str(x[1]), extra: '' })),
      ...cols.rows.map((x) => ({ db, schema: str(x[0]), kind: 'column' as const, table: str(x[1]), name: str(x[2]), extra: str(x[3]) })),
      ...fns.rows.map((x) => ({ db, schema: str(x[0]), kind: (str(x[2]) === 'p' ? 'procedure' : 'function') as 'procedure' | 'function', table: '', name: str(x[1]), extra: '' })),
    ]
  },

  users: {
    async list(s) {
      const r = await s.query(`SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolvaliduntil::text FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1`)
      return r.rows.map((x) => ({
        name: str(x[0]),
        host: '',
        login: bool(x[1]),
        superuser: bool(x[2]),
        attrs: [bool(x[2]) && 'SUPERUSER', bool(x[3]) && 'CREATEDB', bool(x[4]) && 'CREATEROLE', bool(x[5]) && 'REPLICATION', x[6] ? `VALID UNTIL ${str(x[6])}` : ''].filter((v): v is string => !!v),
      }))
    },
    async grants(s, name) {
      const sup = await s.query('SELECT rolsuper FROM pg_roles WHERE rolname = $1', [name])
      if (bool(sup.rows[0]?.[0])) return [t('슈퍼유저: 모든 권한')]
      const member = await s.query('SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1 ORDER BY 1', [name])
      const tables = await s.query(
        `SELECT n.nspname || '.' || c.relname, array_to_string(ARRAY(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p WHERE has_table_privilege($1, c.oid, p)), ', ')
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE ${SYS_SCHEMA} AND c.relkind IN ('r', 'p', 'v', 'm') ORDER BY 1 LIMIT 2000`,
        [name],
      )
      return [
        ...member.rows.map((x) => `MEMBER OF ${str(x[0])}`),
        ...tables.rows.filter((x) => str(x[1])).map((x) => `${str(x[1])} ON ${str(x[0])}`),
      ]
    },
  },

  stats: async (s) => {
    const r = await s.query(
      `SELECT (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend'),
         (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND state = 'active'),
         (SELECT count(*) FROM pg_locks WHERE NOT granted),
         COALESCE(SUM(xact_commit + xact_rollback), 0)::float8, COALESCE(SUM(tup_returned + tup_fetched), 0)::float8,
         COALESCE(SUM(tup_inserted + tup_updated + tup_deleted), 0)::float8, COALESCE(SUM(blks_hit), 0)::float8, COALESCE(SUM(blks_read), 0)::float8,
         EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::bigint, pg_size_pretty(pg_database_size(current_database()))
       FROM pg_stat_database`,
    )
    const x = r.rows[0] ?? []
    const hit = Number(x[6])
    const read = Number(x[7])
    return {
      gauges: { connections: Number(x[0]), active: Number(x[1]), lockWaits: Number(x[2]), cacheHit: hit + read > 0 ? Math.round((hit / (hit + read)) * 1000) / 10 : 100 },
      counters: { transactions: Number(x[3]), rowsRead: Number(x[4]), rowsWritten: Number(x[5]) },
      info: { uptime: str(x[8]), dbSize: str(x[9]) },
    }
  },

  partitions: async (s, ref) => {
    const head = await s.query(
      `SELECT pg_get_partkeydef(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'p'`,
      [ref.schema || 'public', ref.table],
    )
    if (!head.rows.length) return { method: '', parts: [] }
    const r = await s.query(
      `SELECT c.relname, COALESCE(pg_get_expr(c.relpartbound, c.oid), ''), c.reltuples::bigint
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace n ON n.oid = p.relnamespace
       WHERE n.nspname = $1 AND p.relname = $2 ORDER BY c.relname`,
      [ref.schema || 'public', ref.table],
    )
    return { method: str(head.rows[0][0]), parts: r.rows.map((x) => ({ name: str(x[0]), bound: str(x[1]), rows: x[2] === null || Number(x[2]) < 0 ? null : Number(x[2]) })) }
  },

  tablespaces: async (s) => {
    const r = await s.query(`SELECT spcname, pg_tablespace_size(oid), pg_tablespace_location(oid), pg_get_userbyid(spcowner) FROM pg_tablespace ORDER BY spcname`)
    return r.rows.map((x) => ({ name: str(x[0]), size: x[1] === null ? null : Number(x[1]), detail: [str(x[2]) || t('기본 위치'), str(x[3])].filter(Boolean).join(' · ') }))
  },

  locks: async (s) => {
    const r = await s.query(
      `SELECT w.pid::text, COALESCE(w.usename, ''), COALESCE(w.query, ''), b.pid::text, COALESCE(b.usename, ''), COALESCE(b.query, ''),
         EXTRACT(EPOCH FROM (now() - COALESCE(w.state_change, w.query_start)))::int,
         COALESCE((SELECT string_agg(DISTINCT l.locktype || ' ' || l.mode, ', ') FROM pg_locks l WHERE l.pid = w.pid AND NOT l.granted), COALESCE(w.wait_event_type || ' ' || w.wait_event, '')),
         COALESCE((SELECT string_agg(DISTINCT n.nspname || '.' || c.relname, ', ') FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE l.pid = w.pid AND NOT l.granted), '')
       FROM pg_stat_activity w
       CROSS JOIN LATERAL unnest(pg_blocking_pids(w.pid)) AS bp(pid)
       JOIN pg_stat_activity b ON b.pid = bp.pid
       ORDER BY 7 DESC NULLS LAST, 1`,
    )
    return r.rows.map((x) => ({ waiting: str(x[0]), waitingUser: str(x[1]), waitingQuery: str(x[2]), blocking: str(x[3]), blockingUser: str(x[4]), blockingQuery: str(x[5]), seconds: x[6] === null || x[6] === undefined ? null : Number(x[6]), lock: str(x[7]).trim(), object: str(x[8]) }))
  },

  sessions: {
    async list(s) {
      const r = await s.query(
        `SELECT pid::text, COALESCE(usename, ''), COALESCE(datname, ''), COALESCE(client_addr::text, client_hostname, ''), COALESCE(application_name, ''),
           COALESCE(state, ''), EXTRACT(EPOCH FROM now() - COALESCE(CASE WHEN state = 'active' THEN query_start END, state_change, backend_start))::bigint,
           COALESCE(query, ''), pid = pg_backend_pid()
         FROM pg_stat_activity WHERE backend_type = 'client backend' ORDER BY pid`,
      )
      return r.rows.map((x) => ({ id: str(x[0]), user: str(x[1]), db: str(x[2]), host: str(x[3]), app: str(x[4]), state: str(x[5]), seconds: x[6] === null ? null : Number(x[6]), query: str(x[7]), own: bool(x[8]) }))
    },
    async kill(s, id, queryOnly) {
      if (!/^\d+$/.test(id)) throw new Error(t('잘못된 요청'))
      const r = await s.query(`SELECT ${queryOnly ? 'pg_cancel_backend' : 'pg_terminate_backend'}($1::int)`, [Number(id)])
      if (!bool(r.rows[0]?.[0])) throw new Error(t('세션을 찾지 못했거나 권한이 없어요'))
    },
  },

  async extras(s, _db, schema) {
    // Exclude extension-created functions. prokind: f function, p procedure (PostgreSQL 11+)
    const fn = await s.query(
      `SELECT p.oid::text, p.proname, pg_get_function_identity_arguments(p.oid), p.prokind
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = $1 AND p.prokind IN ('f', 'p')
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
       ORDER BY p.proname, 3`,
      [schema],
    )
    const tr = await s.query(
      `SELECT t.oid::text, t.tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY t.tgname`,
      [schema],
    )
    const sq = await s.query(
      `SELECT c.oid::text, c.relname,
         (SELECT d.deptype::text FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i') LIMIT 1)
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'S' ORDER BY c.relname`,
      [schema],
    )
    // User types (enum/composite/range) and domains; excludes table row types and extension-created ones
    const ty = await s.query(
      `SELECT t.oid::text, t.typname, t.typtype FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = $1 AND (t.typtype IN ('e', 'r', 'd') OR (t.typtype = 'c' AND (SELECT c.relkind FROM pg_class c WHERE c.oid = t.typrelid) = 'c'))
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
       ORDER BY t.typname`,
      [schema],
    )
    const ex = await s.query(`SELECT e.oid::text, e.extname, e.extversion FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE n.nspname = $1 ORDER BY 2`, [schema])
    return [
      ...ty.rows.map((x) => ({ kind: str(x[2]) === 'd' ? 'domain' as const : 'type' as const, name: str(x[1]), id: str(x[0]), table: '', args: '' })),
      ...ex.rows.map((x) => ({ kind: 'extension' as const, name: str(x[1]), id: str(x[0]), table: '', args: str(x[2]) })),
      ...fn.rows.map((x) => ({ kind: str(x[3]) === 'p' ? 'procedure' as const : 'function' as const, name: str(x[1]), id: str(x[0]), table: '', args: str(x[2]) })),
      ...tr.rows.map((x) => ({ kind: 'trigger' as const, name: str(x[1]), id: str(x[0]), table: str(x[2]), args: '' })),
      ...sq.rows.map((x) => ({ kind: 'sequence' as const, name: str(x[1]), id: str(x[0]), table: '', args: '', ...(x[2] ? { owned: x[2] === 'i' ? 'identity' as const : 'serial' as const } : {}) })),
    ]
  },

  async source(s, _db, _schema, kind, id) {
    if (!/^\d+$/.test(id)) throw new Error(t('잘못된 요청'))
    if (kind === 'procedure' || kind === 'function') {
      const r = await s.query('SELECT pg_get_functiondef($1::oid)', [id])
      return str(r.rows[0]?.[0]).trim() + ';'
    }
    if (kind === 'trigger') {
      const r = await s.query('SELECT pg_get_triggerdef($1::oid, true)', [id])
      return str(r.rows[0]?.[0]).trim() + ';'
    }
    if (kind === 'sequence') {
      const r = await s.query(
        `SELECT n.nspname, c.relname, format_type(q.seqtypid, NULL), q.seqstart::text, q.seqincrement::text, q.seqmin::text, q.seqmax::text, q.seqcache::text, q.seqcycle
         FROM pg_sequence q JOIN pg_class c ON c.oid = q.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE q.seqrelid = $1::oid`,
        [id],
      )
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      const name = `${quoteIdent('postgres', str(x[0]))}.${quoteIdent('postgres', str(x[1]))}`
      return `CREATE SEQUENCE ${name} AS ${str(x[2])} START WITH ${str(x[3])} INCREMENT BY ${str(x[4])} MINVALUE ${str(x[5])} MAXVALUE ${str(x[6])} CACHE ${str(x[7])}${bool(x[8]) ? ' CYCLE' : ' NO CYCLE'};`
    }
    if (kind === 'extension') {
      const r = await s.query('SELECT e.extname, n.nspname, e.extversion FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.oid = $1::oid', [id])
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      return `CREATE EXTENSION IF NOT EXISTS ${quoteIdent('postgres', str(x[0]))} WITH SCHEMA ${quoteIdent('postgres', str(x[1]))} VERSION ${literal('postgres', str(x[2]))};`
    }
    if (kind === 'type' || kind === 'domain') {
      const r = await s.query(
        `SELECT n.nspname, t.typname, t.typtype, format_type(t.typbasetype, t.typtypmod), t.typnotnull, t.typdefault,
           (SELECT string_agg('CONSTRAINT ' || quote_ident(c.conname) || ' ' || pg_get_constraintdef(c.oid), ' ' ORDER BY c.conname) FROM pg_constraint c WHERE c.contypid = t.oid AND c.contype <> 'n'),
           (SELECT string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid),
           (SELECT string_agg(quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped),
           (SELECT format_type(rg.rngsubtype, NULL) FROM pg_range rg WHERE rg.rngtypid = t.oid)
         FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.oid = $1::oid`,
        [id],
      )
      const x = r.rows[0]
      if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
      const name = `${quoteIdent('postgres', str(x[0]))}.${quoteIdent('postgres', str(x[1]))}`
      const tt = str(x[2])
      if (tt === 'd') return `CREATE DOMAIN ${name} AS ${str(x[3])}${x[5] !== null ? ' DEFAULT ' + str(x[5]) : ''}${bool(x[4]) ? ' NOT NULL' : ''}${x[6] !== null ? ' ' + str(x[6]) : ''};`
      if (tt === 'e') return `CREATE TYPE ${name} AS ENUM (${str(x[7])});`
      if (tt === 'r') return `CREATE TYPE ${name} AS RANGE (SUBTYPE = ${str(x[9])});`
      return `CREATE TYPE ${name} AS (${str(x[8])});`
    }
    throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
  },

  async routines(s, _db, _schema, _kind, id) {
    if (!/^\d+$/.test(id)) throw new Error(t('잘못된 요청'))
    const types = 'unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY x(oid, ord)'
    const r = await s.query(
      `SELECT p.proname, p.prokind::text, p.proretset, format_type(p.prorettype, NULL), t.typtype::text, array_to_json(p.proargnames)::text, array_to_json(p.proargmodes::text[])::text,
         (SELECT json_agg(format_type(x.oid, NULL) ORDER BY x.ord) FROM ${types})::text,
         (SELECT json_agg(pg_get_function_arg_default(p.oid, x.ord::int) ORDER BY x.ord) FROM ${types})::text
       FROM pg_proc p JOIN pg_type t ON t.oid = p.prorettype WHERE p.oid = $1::oid`,
      [id],
    )
    const x = r.rows[0]
    if (!x) throw new Error(t('개체를 찾지 못했어요: {name}', { name: id }))
    const returns = str(x[3])
    if (/^(event_)?trigger$/.test(returns)) throw new Error(t('트리거 함수는 직접 실행할 수 없어요. 트리거가 걸린 표를 바꾸면 실행돼요.'))
    const list = <T,>(v: Cell): T[] => (v === null ? [] : (JSON.parse(str(v)) as T[]))
    const [names, modes, argTypes, defaults] = [list<string>(x[5]), list<string>(x[6]), list<string>(x[7]), list<string | null>(x[8])]
    const params = argTypes.flatMap((type, i) => {
      const m = modes[i] ?? 'i'
      return m === 't' ? [] : [routineParam(names[i] ?? '', type, m === 'o' ? 'out' : m === 'b' ? 'inout' : 'in', defaults[i] ?? null, m === 'v' ? { variadic: true } : {})]
    })
    const procedure = str(x[1]) === 'p'
    const shaped = returns !== 'record' || modes.some((m) => m === 'o' || m === 'b' || m === 't')
    return [{ kind: procedure ? 'procedure' : 'function', name: str(x[0]), pkg: '', params, returns: procedure ? '' : returns, rows: !procedure && shaped && (bool(x[2]) || str(x[4]) === 'c' || returns === 'record') }]
  },
  async design(s, ref) {
    const oid = await tableOid(s, ref)
    const cols = await pgColumns(s, ref)
    const pk = await s.query(
      `SELECT c.conname, a.attname FROM pg_constraint c CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(col, n)
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col WHERE c.conrelid = $1::oid AND c.contype = 'p' ORDER BY k.n`,
      [oid],
    )
    // Skip PK/exclusion constraint indexes; UNIQUE constraints shown as constraints; expression/partial indexes carry their original statement
    const ix = await s.query(
      `SELECT ic.relname, i.indisunique, a.attname, EXISTS (SELECT 1 FROM pg_constraint u WHERE u.conindid = i.indexrelid AND u.contype = 'u'),
         CASE WHEN i.indexprs IS NOT NULL OR i.indpred IS NOT NULL THEN pg_get_indexdef(i.indexrelid) END
       FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(col, n)
       LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.col AND k.col > 0
       WHERE i.indrelid = $1::oid AND NOT i.indisprimary AND k.n <= i.indnkeyatts
         AND NOT EXISTS (SELECT 1 FROM pg_constraint x WHERE x.conindid = i.indexrelid AND x.contype NOT IN ('u'))
       ORDER BY ic.relname, k.n`,
      [oid],
    )
    const indexes = groupDesignIndexes(ix.rows, t('(식)'))
    for (const r of ix.rows) {
      const found = indexes.find((i) => i.name === str(r[0]))
      if (found && r[4] !== null) found.sql = str(r[4])
    }
    const fks = await s.query(
      `SELECT c.conname, a.attname, rn.nspname, rc.relname, ra.attname, c.confupdtype, c.confdeltype
       FROM pg_constraint c
       JOIN pg_class rc ON rc.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(col, refcol, n)
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col
       JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.refcol
       WHERE c.contype = 'f' AND c.conrelid = $1::oid ORDER BY c.conname, k.n`,
      [oid],
    )
    // Constraints inherited from a parent table can only be changed there
    const cks = await s.query(
      `SELECT conname, pg_get_expr(conbin, conrelid), pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = $1::oid AND contype = 'c' AND conislocal ORDER BY conname`,
      [oid],
    )
    const tc = await s.query(`SELECT obj_description($1::oid, 'pg_class')`, [oid])
    return {
      name: ref.table,
      comment: str(tc.rows[0]?.[0]),
      columns: cols.map((c) => ({
        name: c.name,
        type: c.type,
        nullable: c.nullable,
        default: c.identity || c.generated ? '' : c.default ?? '',
        autoIncrement: c.identity !== '',
        comment: c.comment,
        generated: !!c.generated,
        orig: c.name,
      })),
      primaryKey: pk.rows.map((r) => str(r[1])),
      pkName: str(pk.rows[0]?.[0]),
      indexes,
      foreignKeys: groupDesignFks(fks.rows),
      checks: cks.rows.map((x) => {
        const head = `CHECK (${str(x[1])})`
        const extra = str(x[2]).startsWith(head) ? str(x[2]).slice(head.length).trim() : ''
        return { name: str(x[0]), expr: unwrapCheck('postgres', str(x[1])), orig: str(x[0]), ...(extra ? { extra } : {}) }
      }),
      unsupported: [],
    }
  },
}
