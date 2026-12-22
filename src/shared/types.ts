// Shapes exchanged between UI and main process. Api method name = IPC channel name (API_METHODS and the handlers in main.ts list the same methods)
import type { LangSetting } from './i18n'
import type { FakeSpec } from './fakedata'
import type { LintIssue } from './sqllint'
import type { PlanNode } from './plan'
import type { RoutineInfo } from './routine'
import type { TaskSchedule } from './schedule'
import type { DashFile, Dashboard } from './dashboard'

/** Connection kind. mariadb uses the mysql driver; MySQL/PostgreSQL-compatible DBs (TiDB, CockroachDB, ...) connect as the same kind */
/** files = folder of CSV/Parquet/JSON/Excel exposed as views in an in-memory DuckDB (dialect duckdb) */
export type DriverKind = 'sqlite' | 'mysql' | 'mariadb' | 'postgres' | 'mssql' | 'oracle' | 'clickhouse' | 'duckdb' | 'files' | 'redis' | 'mongodb' | 'firebird'
export type Dialect = 'sqlite' | 'mysql' | 'postgres' | 'mssql' | 'oracle' | 'clickhouse' | 'duckdb' | 'redis' | 'mongodb' | 'firebird'
export const DRIVER_KINDS: readonly DriverKind[] = ['sqlite', 'mysql', 'mariadb', 'postgres', 'mssql', 'oracle', 'clickhouse', 'duckdb', 'files', 'redis', 'mongodb', 'firebird']
export const dialectOf = (k: DriverKind): Dialect => (k === 'mariadb' ? 'mysql' : k === 'files' ? 'duckdb' : k)
/** Kinds that use the DuckDB engine (downloaded on first use) */
export const usesDuckdb = (k: DriverKind) => k === 'duckdb' || k === 'files'

/** off: no encryption; require: encrypted, certificate not checked; verify: encrypted and certificate checked */
export type SslMode = 'off' | 'require' | 'verify'

export interface SshHop {
  host: string
  port: number
  user: string
  /** agent = key held by this PC's SSH agent (OpenSSH agent, Pageant) */
  auth: 'password' | 'key' | 'agent'
  keyFile: string
}

export interface SshConfigHost extends SshHop {
  alias: string
  /** ProxyJump hosts, nearest to this PC first */
  jumps: SshHop[]
  /** Alias uses ProxyCommand, which DBoard cannot follow (the UI warns) */
  proxyCommand: boolean
}

/** Jump host: secrets are stored under this id (so reordering keeps passwords attached) */
export interface SshJump extends SshHop {
  id: string
}

export interface SshConfig extends SshHop {
  enabled: boolean
  /** Jump hosts to traverse first (nearest to this PC first); then the SSH server above, then the DB, like ssh -J */
  jumps?: SshJump[]
}

/** Proxy used to reach the first hop (the first SSH server if SSH is on, else the DB) */
export interface ProxyConfig {
  type: 'none' | 'socks5' | 'http'
  host: string
  port: number
  /** Empty = no auth (the password is the proxyPassword secret) */
  user: string
}

/** SSL certificate files (full paths, '' = unused). Key/wallet passphrase is the sslPassphrase secret */
export interface SslFiles {
  ca: string
  /** Client certificate and key (when the server requires certificate login) */
  cert: string
  key: string
  /** Oracle: wallet folder containing ewallet.pem */
  wallet: string
}

export const MAX_SSH_JUMPS = 8

export interface ConnectionConfig {
  /** '' when creating a new one */
  id: string
  name: string
  driver: DriverKind
  /** Explorer color ('' = default) */
  color: string
  host: string
  port: number
  /** Initial DB ('' = server default) */
  database: string
  user: string
  file: string
  /** Store the password with Windows encryption (DPAPI); if off, ask on every connect */
  savePassword: boolean
  ssl: SslMode
  showSystem: boolean
  ssh: SshConfig
  /** Production DB: editor defaults to manual commit, data-changing statements ask for confirmation, red marker on tabs/status bar (absent in older connections = false) */
  production?: boolean
  /** Read-only: blocks modifying statements, data edits and imports (also enforced via server settings on MySQL, PostgreSQL, SQLite) */
  readOnly?: boolean
  /** Explorer group folder ('' = none) */
  folder?: string
  proxy?: ProxyConfig
  sslFiles?: SslFiles
  /** SQL run on every connect (e.g. SET statements; multiple statements allowed) */
  initSql?: string
  /** Keep-alive: seconds between lightweight queries on idle connections (0/unset = off) */
  keepAlive?: number
  /** SQL Server login method (absent in older connections = sql) */
  mssqlAuth?: MssqlAuth
  entra?: EntraConfig
}

/**
 * sql = SQL login; integrated = current Windows account (SSPI, no password); windows = domain account (NTLM, user = DOMAIN\name); entra-interactive = browser Entra ID login (MFA)
 * entra-password = Entra ID user/password; entra-sp = service principal (app ID + secret in the password secret); entra-default = this PC's Azure login (CLI, env vars, managed identity)
 */
export type MssqlAuth = 'sql' | 'integrated' | 'windows' | 'entra-interactive' | 'entra-password' | 'entra-sp' | 'entra-default'
export const MSSQL_AUTHS = ['sql', 'integrated', 'windows', 'entra-interactive', 'entra-password', 'entra-sp', 'entra-default'] as const satisfies readonly MssqlAuth[]
export const isEntraAuth = (a: MssqlAuth | undefined): boolean => !!a && a.startsWith('entra-')

export interface EntraConfig {
  /** Tenant (directory) ID or domain ('' = any work/school account; required for service principal) */
  tenant: string
  /** App (client) ID ('' = default public app; required for service principal) */
  clientId: string
}

/** Whether this connection uses the DB password secret: not for file DBs, nor SQL Server Windows auth, browser login or this-PC login */
export function needsPassword(c: Pick<ConnectionConfig, 'driver' | 'mssqlAuth'>): boolean {
  if (isFileDriver(c.driver)) return false
  if (c.driver === 'mssql') return c.mssqlAuth !== 'integrated' && c.mssqlAuth !== 'entra-interactive' && c.mssqlAuth !== 'entra-default'
  return true
}

export type JumpSecretName = `jumpPassword:${string}` | `jumpPassphrase:${string}`
export type SecretName = 'password' | 'sshPassword' | 'sshPassphrase' | 'proxyPassword' | 'sslPassphrase' | JumpSecretName
export const FIXED_SECRETS = ['password', 'sshPassword', 'sshPassphrase', 'proxyPassword', 'sslPassphrase'] as const
export const isSecretName = (k: string): k is SecretName => (FIXED_SECRETS as readonly string[]).includes(k) || /^jump(Password|Passphrase):[\w-]{1,64}$/.test(k)

/** Secrets sent from the UI. Missing fields (undefined) keep the stored value. Never returned to the UI */
export type SecretsInput = Partial<Record<SecretName, string>>

export interface ConnectionInfo extends ConnectionConfig {
  saved: Partial<Record<SecretName, boolean>>
}

/** need: secrets to ask for. newHostKey: fingerprint if a first-seen SSH host key was remembered */
export type ConnectResult = { ok: true; version: string; newHostKey: string | null } | { ok: false; need: SecretName[] }

export interface TestResult {
  version: string
  ms: number
}

/** Cell value. Dates, big integers and decimals stay as the string the DB returned; binary is a hex prefix plus size */
export type Cell = null | string | number | boolean | BinCell
export interface BinCell {
  bin: string
  size: number
}
export const isBin = (v: Cell): v is BinCell => typeof v === 'object' && v !== null

export interface ResultColumn {
  name: string
  type: string
}

/** Execution plan: text (tree) or a table (MariaDB etc.) */
export interface ExplainResult {
  text: string | null
  result: StatementResult | null
  /** The statement was really run, so the steps have times and row counts */
  actual?: boolean
  /** Steps of an answer that is not indented text (JSON, XML) */
  nodes?: PlanNode[]
  /** Total times, missing indexes */
  summary?: string[]
}

export interface StatementResult {
  sql: string
  /** null = statement without a result table (INSERT, CREATE, ...) */
  columns: ResultColumn[] | null
  rows: Cell[][]
  truncated: boolean
  /** Affected rows (null if unknown) */
  affected: number | null
  ms: number
  /** Editor connection state the rows were read in; editing them needs the same state (see Session.place) */
  place?: number
}

/** Table behind an editable query result */
export interface ResultSource {
  ref: TableRef
  key: string[]
  /** Per result column: its table column, or null for an expression */
  columns: ({ name: string; type: string; pk: boolean; writable: boolean; autoIncrement: boolean } | null)[]
}

export interface ResultEdit {
  key: Cell[]
  values: Record<string, Cell>
  /** The row as shown (table column → value); saving stops if the DB has something else now */
  before: Record<string, Cell>
}

export interface ResultChanges {
  edits: ResultEdit[]
  deletes: Omit<ResultEdit, 'values'>[]
  /** New rows: table column → value (missing columns use the DB default) */
  inserts: Record<string, Cell>[]
}

export interface ResultEditDone {
  /** Rows as stored now, in the order of the edits (table column → value) */
  rows: Record<string, Cell>[]
  /** The query run again after rows were added (their keys and defaults come from the DB); null when it was not or could not be */
  result: StatementResult | null
  /** False inside a transaction the user still has to commit */
  committed: boolean
}

export interface DatabaseList {
  databases: string[]
  /** Whether a schema level exists under the DB (PostgreSQL, SQL Server) */
  hasSchemas: boolean
  defaultSchema: string
}

export type ObjectKind = 'table' | 'view'

export interface DbObject {
  name: string
  kind: ObjectKind
  comment: string
  /** Materialized view (PostgreSQL, Oracle, ClickHouse; grouped separately in the explorer) */
  materialized?: boolean
}

export interface PartitionInfo {
  name: string
  /** Partition bound text from the server (FOR VALUES ..., LESS THAN ..., etc.) */
  bound: string
  /** Approximate row count (null if unknown) */
  rows: number | null
}

export interface TablePartitions {
  /** Partition method and key (e.g. RANGE (created)) */
  method: string
  parts: PartitionInfo[]
}

export interface TablespaceInfo {
  name: string
  /** Bytes (null if unknown) */
  size: number | null
  detail: string
}

export type ExtraKind = 'procedure' | 'function' | 'package' | 'trigger' | 'sequence' | 'event' | 'type' | 'domain' | 'synonym' | 'dblink' | 'extension'
export const EXTRA_KINDS: readonly ExtraKind[] = ['procedure', 'function', 'package', 'trigger', 'sequence', 'event', 'type', 'domain', 'synonym', 'dblink', 'extension']

export interface EngineStatus {
  installed: boolean
  version: string
  /** Approximate download size in bytes */
  size: number
  progress: { done: number; total: number } | null
  error: string
}

export interface ExtraObject {
  kind: ExtraKind
  name: string
  /** Key to look up the source (oid/object_id on PostgreSQL and SQL Server, name elsewhere) */
  id: string
  table: string
  /** PostgreSQL function arguments (tell same-named functions apart, needed for dropping) */
  args: string
  /** PostgreSQL sequence made by an IDENTITY or serial column (comes and goes with its table) */
  owned?: 'identity' | 'serial'
}

export interface ColumnInfo {
  name: string
  type: string
  nullable: boolean
  default: string | null
  pk: boolean
  autoIncrement: boolean
  comment: string
  /** Computed column (GENERATED / AS expression); cannot be assigned a value */
  generated?: boolean
}

export interface ForeignKeyInfo {
  name: string
  columns: string[]
  ref: TableRef
  refColumns: string[]
}

/** A foreign key of `table`, from a schema-wide read (JOIN hints in the SQL editor) */
export interface SchemaForeignKey extends ForeignKeyInfo {
  table: string
}

export interface IndexInfo {
  name: string
  columns: string[]
  unique: boolean
  primary: boolean
}

export interface TableRef {
  db: string
  /** '' for DBs without schemas (SQLite, MySQL) */
  schema: string
  table: string
}

export type FkAction = 'NO ACTION' | 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT'
export const FK_ACTIONS: readonly FkAction[] = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT']

/** orig: original name (null for newly added); diffed against the original design to build ALTER statements */
export interface DesignColumn {
  name: string
  type: string
  nullable: boolean
  /** Default value as SQL expression ('' = none); strings include quotes: 'abc' */
  default: string
  autoIncrement: boolean
  comment: string
  /** Computed column: not editable in the designer */
  generated: boolean
  orig: string | null
  /** MySQL: column collation (when different from the table default) and ON UPDATE expression; kept so rewrites don't lose them */
  collation?: string
  onUpdate?: string
  /** MariaDB: CHECK written with the column (part of its definition, no name of its own) */
  check?: string
}

export interface DesignIndex {
  name: string
  columns: string[]
  unique: boolean
  orig: string | null
  /** UNIQUE constraint (dropped as a constraint, not an index: PostgreSQL, SQL Server) */
  constraint?: boolean
  /** Original CREATE INDEX statement (keeps expression/partial indexes intact when rebuilding the table: SQLite) */
  sql?: string
}

export interface DesignForeignKey {
  name: string
  columns: string[]
  /** Referenced schema (DB on MySQL, '' on SQLite) */
  refSchema: string
  refTable: string
  refColumns: string[]
  onDelete: FkAction
  onUpdate: FkAction
  orig: string | null
}

export interface DesignCheck {
  /** '' = unnamed */
  name: string
  /** Condition without CHECK and the outer parentheses */
  expr: string
  /** Id in the loaded design (name, or a number where the DB keeps no name) */
  orig: string | null
  /** Name made by the server: left out when it is created again */
  auto?: boolean
  /** Words after the condition (NOT ENFORCED, DISABLE, ...), kept when it is created again */
  extra?: string
}

export interface TableDesign {
  name: string
  comment: string
  columns: DesignColumn[]
  primaryKey: string[]
  /** Primary key constraint name ('' = unnamed, DB decides) */
  pkName: string
  indexes: DesignIndex[]
  foreignKeys: DesignForeignKey[]
  checks: DesignCheck[]
  /** Settings the designer doesn't handle (SQLite COLLATE, ON CONFLICT, ...); changes that would need a table rebuild are blocked when present */
  unsupported: string[]
  /** SQLite: preserved on table rebuild: options after the closing paren (WITHOUT ROWID, STRICT) and trigger CREATE statements */
  options?: string
  triggers?: string[]
}

export interface SortKey {
  column: string
  desc: boolean
}

export interface DataQuery {
  /** Condition after WHERE (user-written SQL) */
  filter: string
  order: SortKey[]
  offset: number
  limit: number
}

/** Row locator: primary key, else (SQLite) rowid, else all columns */
export interface TableKey {
  kind: 'pk' | 'rowid' | 'all'
  columns: string[]
}

export interface TableData {
  columns: ResultColumn[]
  rows: Cell[][]
  /** Per-row rowid when key.kind = rowid */
  rowids: Cell[] | null
  hasMore: boolean
  key: TableKey
  ms: number
  /** Redis/MongoDB only */
  nosql?: NosqlPage
}

export interface NosqlPage {
  /** Opaque row ids for NosqlChange */
  ids: string[]
  /** MongoDB: BSON type of each cell ('' = the document has no such field) */
  kinds?: string[][]
  /** Redis: key type and remaining seconds (null = never expires) */
  keyType?: string
  ttl?: number | null
}

/** text = typed in the cell, keeps the field's type; literal = mongosh value such as ISODate("…"). Redis takes text only */
export interface NosqlValue {
  as: 'text' | 'literal' | 'null' | 'unset'
  text: string
}

export type NosqlChange =
  | { op: 'update'; id: string; values: Record<string, NosqlValue>; before: Record<string, Cell> }
  | { op: 'insert'; values: Record<string, string> }
  | { op: 'delete'; id: string }

export interface NosqlDone {
  /** The commands as they would be typed in the editor */
  commands: string[]
  done: number
  /** MongoDB saves one by one: why it stopped after `done` changes */
  error: string | null
}

export const REDIS_NEW_TYPES = ['string', 'hash', 'list', 'set', 'zset', 'stream', 'ReJSON-RL'] as const
export type RedisNewType = (typeof REDIS_NEW_TYPES)[number]

/** Whole key or collection. create: Redis needs a first value (field = hash field, zset member or stream field) */
export type NosqlAction =
  | { kind: 'drop' }
  | { kind: 'clear' }
  | { kind: 'rename'; name: string }
  | { kind: 'expire'; seconds: number | null }
  | { kind: 'create'; type?: RedisNewType; field?: string; value?: string; seconds?: number | null }

export interface NosqlDoc {
  /** mongosh text that keeps every type */
  text: string
  /** Same without _id, for making a copy */
  copy: string
  /** Why it cannot be saved back as text */
  problem: string | null
}

/** A change to save. key holds the original values in TableKey.columns order ([rowid] for rowid) */
export type RowChange =
  | { op: 'update'; key: Cell[]; values: Record<string, Cell> }
  | { op: 'insert'; values: Record<string, Cell> }
  | { op: 'delete'; key: Cell[] }

export type CsvDelimiter = ',' | ';' | '\t' | '|'
export const CSV_DELIMITERS: readonly CsvDelimiter[] = [',', ';', '\t', '|']

export type ExportFormat = 'csv' | 'json' | 'md' | 'xlsx' | 'sql' | 'html' | 'xml' | 'txt'
export const EXPORT_FORMATS: readonly ExportFormat[] = ['csv', 'xlsx', 'json', 'md', 'html', 'xml', 'txt', 'sql']

export interface CsvWriteOptions {
  format: ExportFormat
  /** Table name and quoting style for SQL (INSERT) format */
  table: string
  dialect: Dialect
  delimiter: CsvDelimiter
  header: boolean
  /** UTF-8 BOM so Excel detects the encoding */
  bom: boolean
  /** Text written for NULL (default empty) */
  nullText: string
}

export type CsvEncoding = 'utf8' | 'euc-kr'

export interface CsvReadOptions {
  delimiter: CsvDelimiter | 'auto'
  header: boolean
  encoding: CsvEncoding | 'auto'
  /** Excel sheet (0-based) */
  sheet?: number
}

export interface CsvPreview {
  format: 'csv' | 'xlsx' | 'json'
  sheets?: string[]
  path: string
  name: string
  encoding: CsvEncoding
  delimiter: CsvDelimiter
  headers: string[]
  rows: string[][]
  total: number
}

export interface ImportOptions extends CsvReadOptions {
  /** Target table column per CSV column (null = skip) */
  mapping: (string | null)[]
  emptyAsNull: boolean
}

/** A file to load into MongoDB or Redis */
export interface NosqlFile {
  name: string
  format: 'csv' | 'xlsx' | 'json'
  /** docs = documents as they are, keys = written by "export keys", rows = a table */
  shape: 'docs' | 'keys' | 'rows'
  total: number
  /** The first documents or keys */
  sample: string[]
  sheets?: string[]
  encoding: CsvEncoding
  delimiter: CsvDelimiter
  headers: string[]
  /** MongoDB: suggested type per column */
  kinds: string[]
  rows: string[][]
}

/** What to do with an _id or key that is already there */
export type SameKey = 'stop' | 'skip' | 'replace'
/** Field per file column, null = leave out */
export type NosqlFields = ({ name: string; kind: string } | null)[]

export interface NosqlImport {
  read: CsvReadOptions
  same: SameKey
  skipEmpty: boolean
  fields: NosqlFields
  /** Redis, table files: key and value columns by position */
  keys: { as: 'hash' | 'string'; key: number; value: number; prefix: string }
}

export interface NosqlLoaded {
  done: number
  skipped: number
}

export interface ExportResult {
  path: string
  rows: number
}

export interface DumpOptions {
  structure: boolean
  data: boolean
  drop: boolean
  /** Rows per INSERT statement (SQL Server allows up to 1000) */
  batch: number
}

export interface DumpObject {
  name: string
  kind: ObjectKind
}

export interface DumpResult {
  path: string
  tables: number
  views: number
  rows: number
}

export interface SqlFileResult {
  statements: number
  ms: number
}

export interface ErTable {
  name: string
  comment: string
  columns: { name: string; type: string; pk: boolean; nullable: boolean }[]
}

export interface ErLink {
  name: string
  from: string
  fromColumns: string[]
  to: string
  toColumns: string[]
}

export interface ErModel {
  tables: ErTable[]
  links: ErLink[]
  /** Whether only the first tables were included because there were too many */
  truncated: boolean
}

/** same = equal, changed = differs, source = only in source, target = only in target */
export type CompareStatus = 'same' | 'changed' | 'source' | 'target'

export interface CompareItem {
  /** Unique within one result */
  key: string
  name: string
  kind: ObjectKind | ExtraKind
  /** Trigger's table or function's arguments */
  detail: string
  status: CompareStatus
  changes: string[]
  /** Definitions on both sides ('' where missing); null for tables and equal objects */
  code: { source: string; target: string } | null
  /** Statements that make the target match the source (none when it has to be done by hand) */
  statements: string[]
  warnings: string[]
  error: string | null
}

export interface CompareResult {
  dialect: Dialect
  /** In the order the statements have to run */
  items: CompareItem[]
}

export interface TransferOptions {
  /** Create the table in the target if missing (types adapted to the target DB, foreign keys omitted) */
  create: boolean
  truncate: boolean
  batch: number
  stopOnError: boolean
}

export interface TransferResult {
  tables: { name: string; rows: number; created: boolean; error: string | null }[]
  ms: number
}

export type SearchKind = 'table' | 'view' | 'column' | ExtraKind

/** Name search result: for column hits, table is the column's table */
export interface SearchHit {
  db: string
  schema: string
  kind: SearchKind
  table: string
  name: string
  extra: string
}

export interface DataHit {
  table: string
  columns: string[]
  count: number
  error: string | null
}

/** gauges: current values (connections, ...); counters: cumulative (query count, ...; the UI derives per-second values from deltas); info: text */
export interface ServerStats {
  at: number
  gauges: Record<string, number>
  counters: Record<string, number>
  info: Record<string, string>
}

export interface DbUser {
  name: string
  /** Hosts the MySQL account may connect from ('' elsewhere) */
  host: string
  login: boolean
  superuser: boolean
  attrs: string[]
}

export type UserAction =
  | { kind: 'create'; name: string; host: string; password: string; login: boolean }
  | { kind: 'drop'; name: string; host: string }
  | { kind: 'password'; name: string; host: string; password: string }
  | { kind: 'grant' | 'revoke'; name: string; host: string; privileges: string[]; db: string; schema: string; table: string }

/** Lock wait: waiting session and the session blocking it (ids match the session manager) */
export interface LockWait {
  waiting: string
  waitingUser: string
  waitingQuery: string
  blocking: string
  blockingUser: string
  blockingQuery: string
  seconds: number | null
  lock: string
  object: string
}

/** One row of a data-compare difference (for display: long values truncated) */
export interface DataDiffRow {
  kind: 'insert' | 'update' | 'delete'
  /** Source values (column order = DataCompareResult.columns); null for rows to delete */
  source: Cell[] | null
  /** Target values; null for rows to insert */
  target: Cell[] | null
  changed: number[]
}

export interface DataCompareResult {
  /** Comparison result cached by main (used for apply and SQL generation) */
  token: string
  /** Compared columns (source names; the first keyCount are the matching key) */
  columns: string[]
  targetColumns: string[]
  keyCount: number
  sourceRows: number
  targetRows: number
  same: number
  /** Only in source (rows to insert into target) */
  inserts: number
  updates: number
  deletes: number
  sample: DataDiffRow[]
  /** Columns skipped: present on one side only, or computed */
  ignored: { source: string[]; target: string[] }
  /** Too many differences; apply and SQL generation are disabled */
  tooMany: boolean
  identity: boolean
}

export interface DataCompareApply {
  insert: boolean
  update: boolean
  delete: boolean
}

export type TaskKind = 'export' | 'dump' | 'transfer' | 'compare' | 'sql' | 'keys'
export const TASK_KINDS: readonly TaskKind[] = ['export', 'dump', 'transfer', 'compare', 'sql', 'keys']

export interface TaskRun {
  at: number
  ok: boolean
  message: string
  ms: number
  auto?: boolean
}

export interface SavedTask {
  /** '' when saving a new one */
  id: string
  name: string
  kind: TaskKind
  lastRun?: TaskRun
  schedule?: TaskSchedule
  /** Last saved time (schedule counting restarts from here when the schedule is edited) */
  savedAt?: number
  /** Table to file ({date} in the file name is replaced by the run date/time) */
  export?: { connId: string; ref: TableRef; filter: string; order: SortKey[]; options: CsvWriteOptions; file: string }
  dump?: { connId: string; db: string; schema: string; objects: DumpObject[]; options: DumpOptions; file: string }
  transfer?: { srcConn: string; srcDb: string; srcSchema: string; dstConn: string; dstDb: string; dstSchema: string; tables: string[]; options: TransferOptions }
  compare?: { srcConn: string; src: TableRef; dstConn: string; dst: TableRef; key: string[]; apply: DataCompareApply }
  sql?: SqlTask
  /** Redis keys matching a pattern ('' = all) to one JSON file */
  keys?: { connId: string; db: string; pattern: string; file: string }
}

export interface SqlTask {
  connId: string
  db: string
  schema: string
  sql: string
  /** One transaction: a failing statement undoes the ones before it */
  atomic: boolean
  /** File for the last statement's result; null = just run */
  result: { options: CsvWriteOptions; file: string } | null
}

export function taskConns(x: SavedTask): string[] {
  const ids = x.export ? [x.export.connId] : x.dump ? [x.dump.connId] : x.transfer ? [x.transfer.srcConn, x.transfer.dstConn] : x.compare ? [x.compare.srcConn, x.compare.dstConn] : x.sql ? [x.sql.connId] : x.keys ? [x.keys.connId] : []
  return [...new Set(ids)]
}

export interface MaintResult {
  op: string
  sql: string[]
  ms: number
  results: StatementResult[]
  error: string | null
}

export interface ServerSession {
  id: string
  user: string
  db: string
  host: string
  app: string
  state: string
  seconds: number | null
  query: string
  /** The connection that read this list */
  own: boolean
}

export interface SqlFile {
  path: string
  name: string
  text: string
}

export interface ScriptEntry {
  path: string
  name: string
  /** Folder relative to the scripts folder ('' = top level); null for files outside it (recently opened) */
  folder: string | null
  mtime: number
  size: number
}

export interface HistoryEntry {
  id: number
  at: number
  connId: string
  connName: string
  db: string
  sql: string
  ms: number
  rows: number | null
  error: string | null
}

export interface CodeTemplate {
  name: string
  /** ${name} = a slot to fill in, Tab moves to the next one */
  sql: string
}

/** Typed as one word in the editor */
export const TEMPLATE_NAME = /^[\p{L}_][\p{L}\p{N}_]{0,39}$/u
export const MAX_TEMPLATES = 200
export const MAX_TEMPLATE_SQL = 20_000

export interface AppSettings {
  theme: 'system' | 'light' | 'dark'
  language: LangSetting
  /** 0 = auto */
  zoom: number
  autoUpdate: boolean
  maxRows: number
  pageSize: number
  editorFontSize: number
  confirmDangerous: boolean
  queryParams: boolean
  /** The user's own code templates (same name as a built-in one replaces it) */
  templates: CodeTemplate[]
  /** Auto-lock after this many idle minutes when a master password is set (0 = off) */
  autoLockMinutes: number
}

export interface LockState {
  enabled: boolean
  /** Locked (connecting and saving secrets are blocked until unlocked) */
  locked: boolean
}

export interface UpdateStatus {
  current: string
  state: 'idle' | 'disabled' | 'checking' | 'latest' | 'downloading' | 'ready' | 'error'
  message: string | null
  newVersion: string | null
  progress: number | null
  checkedAt: number | null
}

export interface AppInfo {
  version: string
  secureStorage: boolean
}

export interface Api {
  listConnections(): Promise<ConnectionInfo[]>
  saveConnection(config: ConnectionConfig, secrets: SecretsInput): Promise<ConnectionInfo>
  deleteConnection(id: string): Promise<void>
  duplicateConnection(id: string): Promise<ConnectionInfo>
  moveConnection(id: string, toIndex: number): Promise<void>
  /** Group connections into a folder ('' = remove from folder); does not disconnect */
  setConnectionFolder(ids: string[], folder: string): Promise<void>
  /** Export the connection list to JSON (without passwords) / import it (added as new connections); null if the picker is cancelled */
  exportConnections(): Promise<number | null>
  importConnections(): Promise<number | null>
  testConnection(config: ConnectionConfig, secrets: SecretsInput): Promise<TestResult>
  connect(id: string, prompt: SecretsInput | null): Promise<ConnectResult>
  disconnect(id: string): Promise<void>
  connectedIds(): Promise<string[]>
  /** mode: open = existing file, create = new file name; for the files driver: open = one file, folder = a folder */
  pickDbFile(driver: 'sqlite' | 'duckdb' | 'files', mode: 'open' | 'create' | 'folder'): Promise<string | null>
  engineStatus(): Promise<EngineStatus>
  installEngine(): Promise<void>
  pickKeyFile(): Promise<string | null>
  sshConfigHosts(): Promise<SshConfigHost[]>
  pickCertFile(kind: 'file' | 'folder'): Promise<string | null>
  forgetHostKey(host: string, port: number): Promise<void>
  forgetEntraLogins(): Promise<void>

  databases(connId: string): Promise<DatabaseList>
  schemas(connId: string, db: string): Promise<string[]>
  objects(connId: string, db: string, schema: string): Promise<DbObject[]>
  columns(connId: string, ref: TableRef): Promise<ColumnInfo[]>
  indexes(connId: string, ref: TableRef): Promise<IndexInfo[]>
  ddl(connId: string, ref: TableRef, kind: ObjectKind): Promise<string>
  /** For autocomplete: table name -> column names */
  completion(connId: string, db: string, schema: string): Promise<Record<string, string[]>>
  extraObjects(connId: string, db: string, schema: string): Promise<ExtraObject[]>
  objectSource(connId: string, db: string, schema: string, kind: ExtraKind, id: string): Promise<string>
  /** What can be run under one procedure, function or package, with its parameters */
  routineInfo(connId: string, db: string, schema: string, kind: ExtraKind, id: string): Promise<RoutineInfo[]>
  /** Schema compare: per-table SQL making dst match src (same-kind DBs only) */
  compareSchemas(srcConn: string, srcDb: string, srcSchema: string, dstConn: string, dstDb: string, dstSchema: string): Promise<CompareResult>
  /** Data transfer (cross-kind DBs too); cancel via tabKey (cancelSql) */
  transferData(srcConn: string, srcDb: string, srcSchema: string, dstConn: string, dstDb: string, dstSchema: string, tables: string[], o: TransferOptions, tabKey: string): Promise<TransferResult>
  erModel(connId: string, db: string, schema: string): Promise<ErModel>
  /** png = base64, svg = SVG text */
  saveImage(defaultName: string, kind: 'png' | 'svg', data: string): Promise<string | null>
  saveDoc(defaultName: string, ext: 'html' | 'md', text: string): Promise<string | null>
  searchNames(connId: string, text: string, allDbs: boolean, db: string): Promise<SearchHit[]>
  /** Data search: per table, number of rows whose text columns contain the value; cancel via tabKey */
  searchData(connId: string, db: string, schema: string, text: string, tabKey: string): Promise<DataHit[]>
  /** Users/privileges: list, a user's privilege lines (within db), changes (passwords are not logged) */
  users(connId: string): Promise<DbUser[]>
  userGrants(connId: string, name: string, host: string, db: string): Promise<string[]>
  runUserAction(connId: string, db: string, schema: string, action: UserAction): Promise<void>
  /** One-shot server status read (none for SQLite) */
  serverStats(connId: string): Promise<ServerStats>
  /** Session manager: server connections; kill cancels only the query (queryOnly) or drops the connection */
  serverSessions(connId: string): Promise<ServerSession[]>
  killSession(connId: string, sessionId: string, queryOnly: boolean): Promise<void>
  lockWaits(connId: string): Promise<LockWait[]>
  tableDesign(connId: string, ref: TableRef): Promise<TableDesign>
  /** Runs structure-changing statements in order; stops on error and tries to roll back */
  runDdl(connId: string, db: string, schema: string, statements: string[]): Promise<void>
  /** Data compare: match rows of two tables by key (key/columns are source column names; empty = primary key / all same-named columns); cancel via tabKey */
  compareData(srcConn: string, src: TableRef, dstConn: string, dst: TableRef, o: { key: string[]; columns: string[] }, tabKey: string): Promise<DataCompareResult>
  applyDataCompare(token: string, o: DataCompareApply, tabKey: string): Promise<{ inserted: number; updated: number; deleted: number }>
  /** SQL to run on the target (opened in the editor; errors if too large - save to a file instead) */
  dataCompareSql(token: string, o: DataCompareApply): Promise<string>
  saveDataCompareSql(token: string, o: DataCompareApply): Promise<string | null>
  dropDataCompare(token: string): Promise<void>
  /** Fake test data: preview returns the first 10 rows without inserting; otherwise inserts in one transaction; cancel via tabKey */
  fakeData(connId: string, ref: TableRef, spec: FakeSpec, preview: boolean, tabKey: string): Promise<{ columns: string[]; rows: Cell[][]; inserted: number }>
  listTasks(): Promise<SavedTask[]>
  saveTask(task: SavedTask): Promise<SavedTask>
  deleteTask(id: string): Promise<void>
  dashboards(): Promise<Dashboard[]>
  saveDashboard(d: Dashboard): Promise<Dashboard>
  deleteDashboard(id: string): Promise<void>
  /** ids null = all of them */
  exportDashboards(ids: string[] | null): Promise<{ path: string; n: number } | null>
  /** Asks for a file and reads it; nothing is saved yet */
  pickDashboards(): Promise<DashFile | null>
  /** Adds them as new dashboards */
  importDashboards(list: Dashboard[]): Promise<Dashboard[]>
  /** Runs a tile's query in a read-only session of the dashboard tab (slot = one of a few per place); cancelSql(tabKey) stops all of them, closeSession(tabKey) closes them */
  dashQuery(tabKey: string, slot: number, connId: string, db: string, schema: string, sql: string): Promise<StatementResult>
  /** Why tasks set to run while the app is closed don't (null = they do) */
  taskBackground(): Promise<string | null>
  /** Run (the UI connects the needed connections first); cancel via tabKey */
  runTask(id: string, tabKey: string): Promise<TaskRun>
  pickTaskFile(defaultName: string, ext: string): Promise<string | null>
  /** Table maintenance (ids from shared/maintenance.ts, run in order, stops at the first error); cancel via tabKey */
  runMaintenance(connId: string, tabKey: string, ref: TableRef, ops: string[]): Promise<MaintResult[]>

  // One DB connection per editor tab; tabKey is the tab name chosen by the UI
  /** manual = manual commit (stays in a transaction until commit/rollback) */
  runSql(connId: string, tabKey: string, db: string, schema: string, sql: string, maxRows: number, manual: boolean): Promise<StatementResult[]>
  cancelSql(tabKey: string): Promise<void>
  /** Commit/rollback the editor tab's transaction (no-op if the tab has no connection) */
  commitTx(tabKey: string): Promise<void>
  rollbackTx(tabKey: string): Promise<void>
  /** SQL check: asks EXPLAIN per statement without executing, to find syntax/table/column/permission errors (SELECT, INSERT, UPDATE, DELETE, MERGE only; statements with query variables are skipped) */
  checkSql(connId: string, tabKey: string, db: string, schema: string, sql: string): Promise<{ checked: number; skipped: number; issues: LintIssue[] }>
  /** Table and columns behind a query result; rejects with the reason when it cannot be edited */
  resultSource(connId: string, tabKey: string, place: number, sql: string, columns: string[]): Promise<ResultSource>
  /** Saves result edits on the editor's own connection (same transaction, same temp tables and search path) */
  applyResultEdits(connId: string, tabKey: string, place: number, ref: TableRef, changes: ResultChanges, manual: boolean, sql: string, maxRows: number): Promise<ResultEditDone>
  explain(connId: string, tabKey: string, db: string, schema: string, sql: string, manual: boolean, analyze?: boolean): Promise<ExplainResult>
  foreignKeys(connId: string, ref: TableRef): Promise<ForeignKeyInfo[]>
  schemaForeignKeys(connId: string, db: string, schema: string): Promise<SchemaForeignKey[]>
  partitions(connId: string, ref: TableRef): Promise<TablePartitions>
  tablespaces(connId: string): Promise<TablespaceInfo[]>
  /** Full cell value (the UI grid only holds a binary prefix). keyValues follow TableData.key order ([rowid] for rowid) */
  cellValue(connId: string, ref: TableRef, keyValues: Cell[], column: string): Promise<Cell>
  /** Save a cell value to a file (binary as is, text as UTF-8) */
  saveCellValue(connId: string, ref: TableRef, keyValues: Cell[], column: string, defaultName: string): Promise<string | null>
  closeSession(tabKey: string): Promise<void>
  history(search: string, limit: number): Promise<HistoryEntry[]>
  clearHistory(): Promise<void>

  tableData(connId: string, ref: TableRef, q: DataQuery): Promise<TableData>
  countRows(connId: string, ref: TableRef, filter: string): Promise<number>
  applyChanges(connId: string, ref: TableRef, changes: RowChange[]): Promise<number>
  /** Redis/MongoDB: dry only builds the commands (and checks the values) */
  nosqlChange(connId: string, ref: TableRef, changes: NosqlChange[], dry: boolean): Promise<NosqlDone>
  nosqlAction(connId: string, ref: TableRef, action: NosqlAction, dry: boolean): Promise<string[]>
  /** MongoDB: one document, and one field of it as mongosh text */
  nosqlDoc(connId: string, ref: TableRef, id: string): Promise<NosqlDoc>
  nosqlValue(connId: string, ref: TableRef, id: string, field: string): Promise<{ text: string; kind: string }>
  /** id null = insert (a document or an array of documents). before = text the edit started from */
  nosqlSaveDoc(connId: string, ref: TableRef, id: string | null, text: string, before: string): Promise<number>

  saveCsv(defaultName: string, columns: string[], rows: Cell[][], o: CsvWriteOptions): Promise<ExportResult | null>
  exportQueryCsv(connId: string, tabKey: string, db: string, schema: string, sql: string, o: CsvWriteOptions, defaultName: string): Promise<ExportResult | null>
  exportTableCsv(connId: string, ref: TableRef, filter: string, order: SortKey[], o: CsvWriteOptions): Promise<ExportResult | null>
  pickCsv(): Promise<string | null>
  /** Writes tables/views as structure (DDL) and data (INSERT) to a .sql file; cancel via tabKey (cancelSql) */
  exportDump(connId: string, tabKey: string, db: string, schema: string, objects: DumpObject[], o: DumpOptions, name: string): Promise<DumpResult | null>
  pickSqlFile(): Promise<string | null>
  /** Runs a .sql file statement by statement, stops on error; cancel via tabKey */
  runSqlFile(connId: string, tabKey: string, db: string, schema: string, path: string): Promise<SqlFileResult>
  previewCsv(path: string, o: CsvReadOptions): Promise<CsvPreview>
  openSqlFile(): Promise<SqlFile | null>
  readSqlFile(path: string): Promise<SqlFile>
  saveSqlFile(path: string | null, text: string, defaultName: string): Promise<SqlFile | null>
  listScripts(): Promise<{ dir: string; files: ScriptEntry[] }>
  forgetScript(path: string): Promise<void>
  /** Show the file in Windows Explorer (null = open the scripts folder) */
  revealScript(path: string | null): Promise<void>
  importCsv(connId: string, ref: TableRef, path: string, o: ImportOptions): Promise<number>
  /** ref.table may be empty (a new collection, Redis) */
  nosqlFile(connId: string, ref: TableRef, path: string, o: CsvReadOptions): Promise<NosqlFile>
  nosqlImport(connId: string, ref: TableRef, path: string, o: NosqlImport): Promise<NosqlLoaded>
  /** Redis: keys matching a pattern to one JSON file; skipped = kinds that can't be written */
  exportKeys(connId: string, db: string, pattern: string): Promise<(ExportResult & { skipped: number }) | null>

  settings(): Promise<AppSettings>
  saveSettings(s: AppSettings): Promise<AppSettings>
  lockState(): Promise<LockState>
  unlock(password: string): Promise<boolean>
  lockNow(): Promise<void>
  /** Enable/change (old must match if already enabled) */
  setMasterPassword(password: string, old: string): Promise<void>
  disableMaster(password: string): Promise<void>
  /** Forgot: clears all stored passwords and disables the master password */
  resetMaster(): Promise<void>
  appInfo(): Promise<AppInfo>
  copyText(text: string): Promise<void>
  updateStatus(): Promise<UpdateStatus>
  checkForUpdates(): Promise<UpdateStatus>
  installUpdate(): Promise<void>
  openUrl(url: string): Promise<void>
}

export const API_METHODS = [
  'listConnections', 'saveConnection', 'deleteConnection', 'duplicateConnection', 'moveConnection', 'setConnectionFolder', 'exportConnections', 'importConnections', 'testConnection', 'connect',
  'disconnect', 'connectedIds', 'pickDbFile', 'engineStatus', 'installEngine', 'pickKeyFile', 'pickCertFile', 'sshConfigHosts', 'forgetHostKey', 'forgetEntraLogins',
  'databases', 'schemas', 'objects', 'columns', 'indexes', 'ddl', 'completion', 'extraObjects', 'objectSource', 'routineInfo', 'serverSessions', 'killSession', 'lockWaits', 'erModel', 'saveImage', 'saveDoc', 'searchNames', 'searchData', 'serverStats', 'users', 'userGrants', 'runUserAction', 'compareSchemas', 'transferData', 'tableDesign', 'runDdl', 'runMaintenance', 'fakeData', 'listTasks', 'saveTask', 'deleteTask', 'dashboards', 'saveDashboard', 'deleteDashboard', 'exportDashboards', 'pickDashboards', 'importDashboards', 'dashQuery', 'taskBackground', 'runTask', 'pickTaskFile', 'compareData', 'applyDataCompare', 'dataCompareSql', 'saveDataCompareSql', 'dropDataCompare',
  'runSql', 'resultSource', 'applyResultEdits', 'checkSql', 'cancelSql', 'commitTx', 'rollbackTx', 'explain', 'foreignKeys', 'schemaForeignKeys', 'partitions', 'tablespaces', 'cellValue', 'saveCellValue', 'closeSession', 'history', 'clearHistory',
  'tableData', 'countRows', 'applyChanges', 'nosqlChange', 'nosqlAction', 'nosqlDoc', 'nosqlValue', 'nosqlSaveDoc',
  'saveCsv', 'exportQueryCsv', 'exportTableCsv', 'pickCsv', 'previewCsv', 'importCsv', 'nosqlFile', 'nosqlImport', 'exportKeys', 'exportDump', 'pickSqlFile', 'runSqlFile',
  'openSqlFile', 'readSqlFile', 'saveSqlFile', 'listScripts', 'forgetScript', 'revealScript',
  'settings', 'saveSettings', 'appInfo', 'lockState', 'unlock', 'lockNow', 'setMasterPassword', 'disableMaster', 'resetMaster', 'copyText', 'updateStatus', 'checkForUpdates', 'installUpdate', 'openUrl',
] as const satisfies readonly (keyof Api)[]

// Type error here if API_METHODS misses a method
type Missing = Exclude<keyof Api, (typeof API_METHODS)[number]>
export const API_COMPLETE: Missing extends never ? true : Missing = true

export const DEFAULT_PORTS: Record<DriverKind, number> = { sqlite: 0, mysql: 3306, mariadb: 3306, postgres: 5432, mssql: 1433, oracle: 1521, clickhouse: 8123, duckdb: 0, files: 0, redis: 6379, mongodb: 27017, firebird: 3050 }

/** Kinds where one file is the DB (no host, port, password or SSH) */
export const isFileDriver = (k: DriverKind): boolean => k === 'sqlite' || k === 'duckdb' || k === 'files'

const DEFAULT_USERS: Record<DriverKind, string> = { sqlite: '', duckdb: '', files: '', mysql: 'root', mariadb: 'root', postgres: 'postgres', mssql: 'sa', oracle: 'system', clickhouse: 'default', redis: '', mongodb: '', firebird: 'SYSDBA' }

export function newConnection(driver: DriverKind = 'postgres'): ConnectionConfig {
  return {
    id: '',
    name: '',
    driver,
    color: '',
    host: isFileDriver(driver) ? '' : 'localhost',
    port: DEFAULT_PORTS[driver],
    database: '',
    user: DEFAULT_USERS[driver],
    file: '',
    savePassword: true,
    ssl: driver === 'mssql' ? 'require' : 'off',
    showSystem: false,
    ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyFile: '', jumps: [] },
    production: false,
    readOnly: false,
    folder: '',
    proxy: { type: 'none', host: '', port: 1080, user: '' },
    sslFiles: { ca: '', cert: '', key: '', wallet: '' },
    initSql: '',
    keepAlive: 0,
  }
}
