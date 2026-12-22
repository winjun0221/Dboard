// Starting SQL for a new view, procedure, function or trigger. Runs as it is, so the user only fills in the body
import { asScript } from './comparecode'
import { quoteIdent } from './dialect'
import { t, tk } from './i18n'
import { dialectOf, type Dialect, type DriverKind } from './types'

export const NEW_KINDS = ['view', 'mview', 'procedure', 'function', 'trigger'] as const
export type NewKind = (typeof NEW_KINDS)[number]
export type TriggerTiming = 'BEFORE' | 'AFTER' | 'INSTEAD OF'
export type TriggerEvent = 'INSERT' | 'UPDATE' | 'DELETE'

export const NEW_LABEL: Record<NewKind, string> = { view: tk('뷰|one'), mview: tk('구체화 뷰|one'), procedure: tk('프로시저|one'), function: tk('함수|one'), trigger: tk('트리거|one') }

const KINDS: Partial<Record<Dialect, NewKind[]>> = {
  sqlite: ['view', 'trigger'],
  mysql: ['view', 'procedure', 'function', 'trigger'],
  postgres: ['view', 'mview', 'procedure', 'function', 'trigger'],
  mssql: ['view', 'procedure', 'function', 'trigger'],
  oracle: ['view', 'mview', 'procedure', 'function', 'trigger'],
  clickhouse: ['view', 'mview'],
  duckdb: ['view', 'function'],
  firebird: ['view', 'procedure', 'function', 'trigger'],
}

/** Views over a folder of files are made again on every connection, so nothing new would last there */
export const newKinds = (driver: DriverKind): NewKind[] => (driver === 'files' ? [] : (KINDS[dialectOf(driver)] ?? []))

export const triggerTimings = (d: Dialect): TriggerTiming[] => (d === 'mssql' ? ['AFTER', 'INSTEAD OF'] : ['BEFORE', 'AFTER'])

export interface NewObject {
  kind: NewKind
  name: string
  schema: string
  /** The trigger's table, or the table a view starts from */
  table: string
  columns: string[]
  timing: TriggerTiming
  event: TriggerEvent
}

/** Oracle and Firebird keep plain names in upper case, as when typed without quotes */
function newName(d: Dialect, name: string): string {
  const n = (d === 'oracle' || d === 'firebird') && /^[A-Za-z][\w$]*$/.test(name) ? name.toUpperCase() : name
  return quoteIdent(d, n)
}

export function newObjectSql(d: Dialect, o: NewObject): string {
  const name = o.name.trim()
  const space = d === 'postgres' || d === 'mssql' || d === 'oracle' || (d === 'duckdb' && o.schema !== 'main') ? o.schema : ''
  const pre = space ? quoteIdent(d, space) + '.' : ''
  const full = pre + newName(d, name)
  const table = pre + quoteIdent(d, o.table)
  const todo = (text = t('여기에 할 일을 적으세요')) => `-- ${text}`

  if (o.kind === 'view' || o.kind === 'mview') {
    const cols = o.columns.map((c) => `  ${quoteIdent(d, c)}`).join(',\n') || '  *'
    const from = o.table ? `\nFROM ${table}` : d === 'oracle' ? '\nFROM dual' : d === 'firebird' ? '\nFROM RDB$DATABASE' : ''
    const select = `SELECT\n${o.table ? cols : '  1 AS id'}${from}`
    if (o.kind === 'view') return `CREATE VIEW ${full} AS\n${select};`
    const how = d === 'oracle' ? '\nBUILD IMMEDIATE\nREFRESH COMPLETE ON DEMAND' : d === 'clickhouse' ? '\nENGINE = MergeTree\nORDER BY tuple()' : ''
    return `CREATE MATERIALIZED VIEW ${full}${how}${how ? '\n' : ' '}AS\n${select};`
  }
  return asScript(d, body(d, o, full, pre, table, todo))
}

function body(d: Dialect, o: NewObject, full: string, pre: string, table: string, todo: (text?: string) => string): string[] {
  if (o.kind === 'procedure') {
    switch (d) {
      case 'mysql': return [`CREATE PROCEDURE ${full}(IN a INT)\nBEGIN\n  ${todo()}\n  SELECT a AS a;\nEND`]
      case 'postgres': return [`CREATE PROCEDURE ${full}(a integer)\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  ${todo()}\n  RAISE NOTICE 'a = %', a;\nEND;\n$$;`]
      case 'mssql': return [`CREATE PROCEDURE ${full}\n  @a int\nAS\nBEGIN\n  SET NOCOUNT ON;\n  ${todo()}\n  SELECT @a AS a;\nEND`]
      case 'oracle': return [`CREATE PROCEDURE ${full}(a IN NUMBER)\nAS\nBEGIN\n  ${todo()}\n  DBMS_OUTPUT.PUT_LINE('a = ' || a);\nEND;`]
      default: return [`CREATE PROCEDURE ${full} (A INTEGER)\nRETURNS (RESULT INTEGER)\nAS\nBEGIN\n  ${todo()}\n  RESULT = A;\n  SUSPEND;\nEND`]
    }
  }
  if (o.kind === 'function') {
    switch (d) {
      case 'mysql': return [`CREATE FUNCTION ${full}(a INT, b INT)\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  ${todo()}\n  RETURN a + b;\nEND`]
      case 'postgres': return [`CREATE FUNCTION ${full}(a integer, b integer)\nRETURNS integer\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  ${todo()}\n  RETURN a + b;\nEND;\n$$;`]
      case 'mssql': return [`CREATE FUNCTION ${full} (@a int, @b int)\nRETURNS int\nAS\nBEGIN\n  ${todo()}\n  RETURN @a + @b;\nEND`]
      case 'oracle': return [`CREATE FUNCTION ${full}(a IN NUMBER, b IN NUMBER)\nRETURN NUMBER\nAS\nBEGIN\n  ${todo()}\n  RETURN a + b;\nEND;`]
      case 'duckdb': return [`CREATE MACRO ${full}(a, b) AS\n  a + b`]
      default: return [`CREATE FUNCTION ${full} (A INTEGER, B INTEGER)\nRETURNS INTEGER\nAS\nBEGIN\n  ${todo()}\n  RETURN A + B;\nEND`]
    }
  }
  const when = `${o.timing} ${o.event}`
  const c = o.columns[0] ?? 'id'
  const row = o.event === 'DELETE' ? 'OLD' : 'NEW'
  /** Example of reading the row, with the DB's way to say NEW/OLD */
  const rows = t('바뀐 행은 {names}로 읽어요', { names: d === 'mssql' ? 'inserted, deleted' : `${d === 'oracle' ? ':' : ''}${row}.${quoteIdent(d, c)}` })
  switch (d) {
    case 'sqlite': return [`CREATE TRIGGER ${full}\n${when} ON ${table}\nFOR EACH ROW\nBEGIN\n  ${todo()}\n  -- ${rows}\n  SELECT ${row}.${quoteIdent(d, c)};\nEND`]
    case 'mysql': return [`CREATE TRIGGER ${full}\n${when} ON ${table}\nFOR EACH ROW\nBEGIN\n  ${todo()}\n  -- ${rows}\nEND`]
    case 'postgres': {
      const fn = pre + quoteIdent(d, `${o.name.trim()}_fn`)
      return [
        `CREATE FUNCTION ${fn}()\nRETURNS trigger\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  ${todo()}\n  -- ${rows}\n  RETURN ${row};\nEND;\n$$;\n`,
        `CREATE TRIGGER ${quoteIdent(d, o.name.trim())}\n${when} ON ${table}\nFOR EACH ROW\nEXECUTE FUNCTION ${fn}();`,
      ]
    }
    case 'mssql': return [`CREATE TRIGGER ${full}\nON ${table}\n${when}\nAS\nBEGIN\n  SET NOCOUNT ON;\n  ${todo()}\n  -- ${rows}\nEND`]
    case 'oracle': return [`CREATE TRIGGER ${full}\n${when} ON ${table}\nFOR EACH ROW\nBEGIN\n  ${todo()}\n  -- ${rows}\n  NULL;\nEND;`]
    default: return [`CREATE TRIGGER ${full} FOR ${table}\nACTIVE ${when} POSITION 0\nAS\nBEGIN\n  ${todo()}\n  -- ${rows}\nEND`]
  }
}
