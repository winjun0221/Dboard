// Execution plans as a tree: indented plan text (estimated or measured), MariaDB/DuckDB JSON, SQL Server XML
import { t } from './i18n'
import type { Dialect } from './types'

export interface PlanNode {
  label: string
  details: string[]
  cost: number | null
  /** Estimated rows, as the DB writes them (usually per loop) */
  rows: number | null
  children: PlanNode[]
  /** Only on plans that were really run */
  actual?: PlanActual
}

export interface PlanActual {
  /** Milliseconds over all loops, children included; null = the DB did not measure this step */
  time: number | null
  /** Without the children */
  self: number | null
  /** Rows over all loops */
  rows: number | null
  /** Estimate for the same loops, to compare with rows */
  est: number | null
  loops: number | null
  never?: boolean
}

const MARK = /^(\s*)(->\s+|└─\s*|\|--)/
const NUM = '(\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)'
const COST = new RegExp(`\\s*\\(cost=${NUM}(?:\\.\\.${NUM})?(?: rows=${NUM})?[^)]*\\)`, 'i')
const TIMED = new RegExp(`\\s*\\(actual(?: time=${NUM}\\.\\.${NUM})? rows=${NUM} loops=(\\d+)\\)`, 'i')
const NEVER = /\s*\(never executed\)/i
/** Settings, planning and execution times that PostgreSQL writes after the tree */
const PG_TAIL = /^\S/

const num = (v: string | undefined): number | null => (v === undefined ? null : Number(v))
const times = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a * b)

function node(text: string): PlanNode {
  let label = text.trim()
  const c = COST.exec(label)
  const cost = c ? num(c[2] ?? c[1]) : null
  const rows = c ? num(c[3]) : null
  if (c) label = label.replace(c[0], '')
  const a = TIMED.exec(label)
  const never = NEVER.exec(label)
  let actual: PlanActual | undefined
  if (a) {
    const loops = Number(a[4])
    actual = { time: times(num(a[2]), loops), self: null, rows: times(num(a[3]), loops), est: times(rows, loops), loops }
    label = label.replace(a[0], '')
  } else if (never) {
    actual = { time: 0, self: 0, rows: 0, est: null, loops: 0, never: true }
    label = label.replace(never[0], '')
  }
  return { label: label.trim(), details: [], cost, rows, children: [], ...(actual ? { actual } : {}) }
}

/** PostgreSQL adds up the times of processes that ran side by side; share them out below a Gather */
function shareWorkers(n: PlanNode, processes: number) {
  if (n.actual && n.actual.time !== null) n.actual.time /= processes
  const launched = /^Gather\b/.test(n.label) ? Number(/^Workers Launched: (\d+)/.exec(n.details.find((x) => x.startsWith('Workers Launched')) ?? '')?.[1] ?? 0) : 0
  for (const c of n.children) shareWorkers(c, processes * (launched + 1))
}

/** Self time from the total (or the total from self time where only that is known) */
function fillTimes(n: PlanNode) {
  n.children.forEach(fillTimes)
  const a = n.actual
  if (!a) return
  const below = n.children.reduce((sum, c) => sum + (c.actual?.time ?? 0), 0)
  if (a.time === null && a.self !== null) a.time = a.self + below
  else if (a.time === null && n.children.length) a.time = below
  if (a.self === null && a.time !== null) a.self = Math.max(0, a.time - below)
}

const finish = (roots: PlanNode[]): PlanNode[] => {
  roots.forEach(fillTimes)
  return roots
}

const oraNum = (s: string): number | null => {
  const m = /^([\d.]+)\s*([KMGT])?$/i.exec(s.trim())
  if (!m) return null
  return Number(m[1]) * ({ K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[(m[2] ?? '').toUpperCase() as 'K'] ?? 1)
}

/** Oracle DBMS_XPLAN table: | Id | Operation (indent = depth) | Name | Rows | ... | Cost (%CPU) | plus Predicate Information; DISPLAY_CURSOR adds Starts, E-Rows, A-Rows, A-Time */
function parseOracle(lines: string[]): PlanNode[] {
  const head = lines.find((l) => /^\|\s*Id\s*\|\s*Operation/i.test(l))
  if (!head) return []
  const cols = head.split('|').map((x) => x.trim().toLowerCase())
  const at = (name: RegExp) => cols.findIndex((c) => name.test(c))
  const [iOp, iName, iRows, iCost, iStarts, iActual, iTime] = [at(/^operation/), at(/^name/), at(/^(e-)?rows/), at(/^cost/), at(/^starts/), at(/^a-rows/), at(/^a-time/)]
  const byId = new Map<number, PlanNode>()
  const roots: PlanNode[] = []
  const stack: { depth: number; n: PlanNode }[] = []
  for (const l of lines) {
    const cells = l.split('|')
    const id = /^\*?\s*(\d+)\s*$/.exec((cells[1] ?? '').trim().replace(/^\*/, ''))
    if (!/^\|/.test(l) || !id || cells.length < cols.length) continue
    const op = cells[iOp] ?? ''
    const depth = op.length - op.trimStart().length
    const name = (cells[iName] ?? '').trim()
    const cost = iCost >= 0 ? oraNum((cells[iCost] ?? '').replace(/\(.*\)/, '')) : null
    const rows = iRows >= 0 ? oraNum(cells[iRows] ?? '') : null
    const n: PlanNode = { label: op.trim() + (name ? ' ' + name : ''), details: [], cost, rows, children: [] }
    if (iActual >= 0) {
      const loops = oraNum(cells[iStarts] ?? '')
      const time = /^(\d+):(\d+):([\d.]+)$/.exec((cells[iTime] ?? '').trim())
      n.actual = {
        time: time ? (Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])) * 1000 : null, self: null,
        rows: oraNum(cells[iActual] ?? ''), est: times(rows, loops), loops, ...(loops === 0 ? { never: true } : {}),
      }
    }
    byId.set(Number(id[1]), n)
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop()
    if (stack.length) stack[stack.length - 1].n.children.push(n)
    else roots.push(n)
    stack.push({ depth, n })
  }
  // Lines like "   1 - access("ID"=1)" are conditions of that step
  for (const l of lines) {
    const p = /^\s*(\d+)\s+-\s+(.+)$/.exec(l)
    if (p) byId.get(Number(p[1]))?.details.push(p[2].trim())
  }
  return finish(roots)
}

export function parsePlan(text: string, d: Dialect): PlanNode[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  if (d === 'oracle') return parseOracle(lines)
  // DuckDB output is box-drawing text, shown as is
  if (d === 'duckdb') return []
  const roots: PlanNode[] = []
  const stack: { depth: number; n: PlanNode }[] = []
  const hasMarks = lines.some((l) => MARK.test(l))
  for (const [i, line] of lines.entries()) {
    const m = MARK.exec(line)
    let depth: number
    let body: string
    if (m) {
      depth = m[1].length + 1
      body = line.slice(m[0].length)
    } else if (d === 'mssql' && hasMarks) {
      continue // SQL Server: the top line is the statement text
    } else if (d === 'postgres' && i > 0 && stack.length) {
      if (PG_TAIL.test(line)) break
      stack[stack.length - 1].n.details.push(line.trim())
      continue
    } else {
      depth = line.length - line.trimStart().length
      body = line
    }
    const n = node(body)
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop()
    if (stack.length) stack[stack.length - 1].n.children.push(n)
    else roots.push(n)
    stack.push({ depth, n })
  }
  if (d === 'postgres') roots.forEach((r) => shareWorkers(r, 1))
  return finish(roots)
}

/** Lines PostgreSQL writes after the tree (planning and execution time, triggers, JIT) */
export function pgSummary(text: string): string[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  const from = lines.findIndex((l, i) => i > 0 && PG_TAIL.test(l) && !MARK.test(l))
  return from < 0 ? [] : lines.slice(from).map((l) => l.trim()).filter((l) => /^(Planning Time|Execution Time|Trigger )/.test(l))
}

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const jnum = (v: unknown): number | null => (typeof v === 'number' ? v : typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null)

const MARIA_LABEL: Record<string, string> = {
  query_block: 'Select', filesort: 'Sort', temporary_table: 'Temporary table', nested_loop: 'Nested loop', union_result: 'Union', recursive_union: 'Recursive union', materialized: 'Materialize',
  subqueries: 'Subqueries', query_specifications: 'Queries', read_sorted_file: 'Read sorted', 'block-nl-join': 'Block nested loop join', window_functions_computation: 'Window functions', sorts: 'Sort',
  duplicates_removal: 'Remove duplicates', expression_cache: 'Expression cache', 'range-checked-for-each-record': 'Range checked for each row', buffer_result: 'Buffer result', insert_buffer: 'Insert', table: 'Table',
}

/** MariaDB ANALYZE FORMAT=JSON */
export function parseMaria(text: string): PlanNode[] {
  const children = (o: Json): PlanNode[] =>
    Object.entries(o).flatMap(([k, v]): PlanNode[] => {
      if (!(k in MARIA_LABEL)) return []
      if (Array.isArray(v)) {
        const inner = v.filter(isObj).flatMap(children)
        return inner.length > 1 ? [{ label: MARIA_LABEL[k], details: [], cost: null, rows: null, children: inner, actual: { time: null, self: null, rows: null, est: null, loops: null } }] : inner
      }
      return isObj(v) ? [one(k, v)] : []
    })
  const one = (key: string, o: Json): PlanNode => {
    const loops = jnum(o.r_loops)
    const rows = jnum(o.rows)
    const table = key === 'table'
    const own = table ? [jnum(o.r_table_time_ms), jnum(o.r_other_time_ms)].reduce((a, b) => (b === null ? a : (a ?? 0) + b), null) : key === 'query_block' ? null : jnum(o.r_total_time_ms)
    const text = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '')
    return {
      label: table ? [text('access_type'), text('table_name'), text('key') && `(${text('key')})`].filter(Boolean).join(' ') : key === 'query_block' && jnum(o.select_id) !== null ? `Select #${jnum(o.select_id)}` : MARIA_LABEL[key],
      details: [text('attached_condition') || text('having_condition'), text('index_condition'), text('sort_key'), text('message'), text('r_sort_mode') && `Sort mode: ${text('r_sort_mode')}`, table && (jnum(o.r_filtered) ?? 100) < 100 && `Kept by the condition: ${Math.round(jnum(o.r_filtered)! * 10) / 10}%`].filter((x): x is string => !!x),
      cost: jnum(o.cost), rows, children: children(o),
      actual: {
        time: key === 'query_block' ? jnum(o.r_total_time_ms) : null, self: own,
        rows: times(jnum(o.r_rows) ?? jnum(o.r_output_rows), loops), est: times(rows, loops), loops, ...(loops === 0 ? { never: true } : {}),
      },
    }
  }
  return finish(children(JSON.parse(text) as Json))
}

/** DuckDB EXPLAIN (ANALYZE, FORMAT JSON) */
export function parseDuck(text: string): { nodes: PlanNode[]; summary: string[] } {
  const root = JSON.parse(text) as Json
  const kids = (o: Json) => ((o.operator ?? o.children) as unknown[] | undefined ?? []).filter(isObj)
  const conv = (o: Json): PlanNode[] => {
    const name = String(o.name ?? o.operator_name ?? o.type ?? o.operator_type ?? '').trim()
    const below = kids(o).flatMap(conv)
    // Wrappers of EXPLAIN itself
    if (!name || name === 'RESULT_COLLECTOR' || name === 'EXPLAIN_ANALYZE') return below
    const info = isObj(o.extra_info) ? o.extra_info : {}
    const est = jnum(info['Estimated Cardinality'])
    const seconds = jnum(o.timing ?? o.operator_timing)
    const table = typeof info.Table === 'string' ? info.Table : ''
    return [{
      label: name.replace(/_/g, ' ') + (table ? ' ' + table : ''),
      details: Object.entries(info).filter(([k]) => k !== 'Estimated Cardinality' && k !== 'Table').map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`).filter((x) => !/: $/.test(x)),
      cost: null, rows: est, children: below,
      actual: { time: null, self: seconds === null ? null : seconds * 1000, rows: jnum(o.intermediate_rows ?? o.operator_cardinality), est, loops: null },
    }]
  }
  const total = isObj(root.query) ? jnum(root.query.total_time) : jnum(root.latency)
  return { nodes: finish(conv(root)), summary: total === null ? [] : [t('전체 시간 {ms}', { ms: planMs(total * 1000) })] }
}

interface El {
  name: string
  attrs: Record<string, string>
  children: El[]
}

const ENTITY: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }
const unescapeXml = (s: string) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (_, h: string, n: string, w: string) => (h ? String.fromCodePoint(parseInt(h, 16)) : n ? String.fromCodePoint(Number(n)) : ENTITY[w.toLowerCase()]))

/** Elements and attributes only (Showplan XML has no text content worth keeping) */
function parseXml(text: string): El {
  const root: El = { name: '', attrs: {}, children: [] }
  const stack = [root]
  for (const m of text.matchAll(/<(\/?)([\w:]+)((?:\s+[\w:]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g)) {
    if (m[1]) {
      if (stack.length > 1) stack.pop()
      continue
    }
    const attrs: Record<string, string> = {}
    for (const a of m[3].matchAll(/([\w:]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = unescapeXml(a[2] ?? a[3] ?? '')
    const el: El = { name: m[2], attrs, children: [] }
    stack[stack.length - 1].children.push(el)
    if (!m[4]) stack.push(el)
  }
  return root
}

const bare = (s: string | undefined) => (s ?? '').replace(/^\[|\]$/g, '')

/** SQL Server SET STATISTICS XML */
export function parseShowplan(xml: string): { nodes: PlanNode[]; summary: string[] } {
  /** Descendants by name without entering another operator */
  const find = (e: El, name: string): El[] => e.children.flatMap((c) => (c.name === name ? [c, ...(name === 'RelOp' ? [] : find(c, name))] : c.name === 'RelOp' ? [] : find(c, name)))
  const conv = (e: El): PlanNode => {
    const a = e.attrs
    const obj = find(e, 'Object')[0]?.attrs
    const place = obj?.Table ? [bare(obj.Schema), bare(obj.Table)].filter(Boolean).join('.') + (obj.Index ? `.${bare(obj.Index)}` : '') + (obj.Alias && bare(obj.Alias) !== bare(obj.Table) ? ` ${bare(obj.Alias)}` : '') : ''
    const exprs = (name: string) => find(e, name).flatMap((p) => find(p, 'ScalarOperator')).map((x) => x.attrs.ScalarString).filter(Boolean)
    const sort = find(e, 'OrderBy').flatMap((x) => find(x, 'OrderByColumn')).map((x) => `${bare(find(x, 'ColumnReference')[0]?.attrs.Column)}${x.attrs.Ascending === '0' || x.attrs.Ascending === 'false' ? ' DESC' : ''}`)
    const threads = find(e, 'RunTimeCountersPerThread').map((x) => x.attrs)
    const sum = (k: string) => threads.reduce((n, x) => n + Number(x[k] ?? 0), 0)
    const ran = threads.filter((x) => Number(x.ActualExecutions ?? 0) > 0)
    const elapsed = threads.length && threads.some((x) => x.ActualElapsedms !== undefined) ? Math.max(...threads.map((x) => Number(x.ActualElapsedms ?? 0))) : null
    // Batch mode measures each operator alone, row mode includes what is below
    const batch = threads.some((x) => x.ActualExecutionMode === 'Batch')
    const rows = jnum(a.EstimateRows)
    const est = rows === null ? null : rows * (1 + Number(a.EstimateRebinds ?? 0) + Number(a.EstimateRewinds ?? 0))
    return {
      label: a.PhysicalOp + (a.LogicalOp && a.LogicalOp !== a.PhysicalOp ? ` (${a.LogicalOp})` : '') + (place ? ' ' + place : ''),
      details: [
        ...exprs('SeekPredicates').map((x) => `Seek: ${x}`), ...exprs('Predicate').map((x) => `Predicate: ${x}`), ...(sort.length ? [`Order by: ${sort.join(', ')}`] : []),
        ...find(e, 'Warnings').flatMap((w) => w.children.map((c) => `Warning: ${c.name}`)),
      ],
      cost: jnum(a.EstimatedTotalSubtreeCost), rows: est,
      children: find(e, 'RelOp').map(conv),
      actual: {
        time: batch ? null : elapsed, self: batch ? elapsed : null, rows: threads.length ? sum('ActualRows') : null, est: threads.length ? est : null, loops: threads.length ? sum('ActualExecutions') : null,
        ...(threads.length && !ran.length ? { never: true } : {}),
      },
    }
  }
  const root = parseXml(xml)
  const deep = (e: El, name: string): El[] => e.children.flatMap((c) => (c.name === name ? [c] : deep(c, name)))
  const summary: string[] = []
  for (const q of deep(root, 'QueryTimeStats')) summary.push(t('전체 시간 {ms}', { ms: planMs(Number(q.attrs.ElapsedTime ?? 0)) }), t('CPU 시간 {ms}', { ms: planMs(Number(q.attrs.CpuTime ?? 0)) }))
  for (const g of deep(root, 'MissingIndexGroup')) {
    const ix = deep(g, 'MissingIndex')[0]
    if (!ix) continue
    const cols = (usage: string) => ix.children.filter((c) => c.attrs.Usage === usage).flatMap((c) => c.children.map((x) => bare(x.attrs.Name)))
    const [keys, include] = [[...cols('EQUALITY'), ...cols('INEQUALITY')], cols('INCLUDE')]
    summary.push(t('있으면 좋은 인덱스: {table} ({columns})', { table: `${bare(ix.attrs.Schema)}.${bare(ix.attrs.Table)}`, columns: keys.join(', ') }) + (include.length ? ` INCLUDE (${include.join(', ')})` : ''))
  }
  return { nodes: finish(deep(root, 'RelOp').map(conv)), summary }
}

export function planMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)} s`
  return `${ms >= 100 ? Math.round(ms) : ms >= 1 ? Math.round(ms * 10) / 10 : Math.round(ms * 1000) / 1000} ms`
}

const count = (n: number) => Math.round(n).toLocaleString('en-US')

/** How far off the row estimate was: 20 = twenty times more rows than expected, -20 = twenty times fewer; null = close enough */
export function misestimate(n: PlanNode): number | null {
  const a = n.actual
  if (!a || a.never || a.rows === null || a.est === null) return null
  const [got, est] = [Math.max(1, a.rows), Math.max(1, a.est)]
  const ratio = got >= est ? got / est : est / got
  if (ratio < 10 || Math.max(got, est) < 100) return null
  return Math.round(ratio) * (got >= est ? 1 : -1)
}

/** Text form for DBs that answer in JSON or XML */
export function planText(roots: PlanNode[]): string {
  const out: string[] = []
  const walk = (n: PlanNode, depth: number) => {
    const a = n.actual
    const pad = depth ? '  '.repeat(depth - 1) + '-> ' : ''
    const facts = !a ? [] : a.never ? [t('실행 안 함')] : [
      a.time !== null && t('시간 {ms}', { ms: planMs(a.time) }), a.self !== null && n.children.length > 0 && t('자기 시간 {ms}', { ms: planMs(a.self) }),
      a.rows !== null && t('행 {n}', { n: count(a.rows) }), a.est !== null && t('예상 {n}', { n: count(a.est) }), a.loops !== null && a.loops > 1 && t('반복 {n}', { n: count(a.loops) }),
    ].filter((x): x is string => !!x)
    out.push(`${pad}${n.label}${facts.length ? `  (${facts.join(', ')})` : ''}`)
    for (const x of n.details) out.push(`${'  '.repeat(depth)}  ${x}`)
    n.children.forEach((c) => walk(c, depth + 1))
  }
  roots.forEach((r) => walk(r, 0))
  return out.join('\n')
}
