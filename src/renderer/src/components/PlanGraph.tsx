// Execution plan graph: parses indented plan text (PostgreSQL, MySQL TREE, SQLite, SQL Server SHOWPLAN_TEXT) into a tree and draws boxes. Costlier steps get longer bars
import type { Dialect } from '../../../shared/types'
import { t } from '../i18n'

export interface PlanNode {
  label: string
  details: string[]
  cost: number | null
  rows: number | null
  children: PlanNode[]
}

const MARK = /^(\s*)(->\s+|└─\s*|\|--)/

function node(text: string, d: Dialect): PlanNode {
  let label = text.trim()
  let cost: number | null = null
  let rows: number | null = null
  const pg = /\s*\(cost=([\d.]+)\.\.([\d.]+) rows=(\d+)[^)]*\)/.exec(label)
  const my = /\s*\(cost=([\d.e+]+)(?: rows=([\d.e+]+))?\)/.exec(label)
  if (d === 'postgres' && pg) {
    cost = Number(pg[2])
    rows = Number(pg[3])
    label = label.replace(pg[0], '')
  } else if (my) {
    cost = Number(my[1])
    rows = my[2] ? Number(my[2]) : null
    label = label.replace(my[0], '')
  }
  return { label: label.trim(), details: [], cost, rows, children: [] }
}

const oraNum = (s: string): number | null => {
  const m = /^([\d.]+)\s*([KMG])?$/i.exec(s.trim())
  if (!m) return null
  return Number(m[1]) * ({ K: 1e3, M: 1e6, G: 1e9 }[(m[2] ?? '').toUpperCase() as 'K'] ?? 1)
}

/** Oracle DBMS_XPLAN table: | Id | Operation (indent = depth) | Name | Rows | ... | Cost (%CPU) | plus Predicate Information */
function parseOracle(lines: string[]): PlanNode[] {
  const head = lines.find((l) => /^\|\s*Id\s*\|\s*Operation/i.test(l))
  if (!head) return []
  const cols = head.split('|').map((x) => x.trim().toLowerCase())
  const at = (name: RegExp) => cols.findIndex((c) => name.test(c))
  const [iOp, iName, iRows, iCost] = [at(/^operation/), at(/^name/), at(/^rows/), at(/^cost/)]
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
    const n: PlanNode = { label: op.trim() + (name ? ' ' + name : ''), details: [], cost, rows: iRows >= 0 ? oraNum(cells[iRows] ?? '') : null, children: [] }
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
  return roots
}

export function parsePlan(text: string, d: Dialect): PlanNode[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  if (d === 'oracle') return parseOracle(lines)
  // DuckDB output is box-drawing text, shown as is
  if (d === 'duckdb') return []
  const roots: PlanNode[] = []
  const stack: { depth: number; n: PlanNode }[] = []
  const hasMarks = lines.some((l) => MARK.test(l))
  lines.forEach((line, i) => {
    const m = MARK.exec(line)
    let depth: number
    let body: string
    if (m) {
      depth = m[1].length + 1
      body = line.slice(m[0].length)
    } else if (d === 'mssql' && hasMarks) {
      return // SQL Server: the top line is the statement text
    } else if (d === 'postgres' && i > 0 && stack.length) {
      stack[stack.length - 1].n.details.push(line.trim())
      return
    } else {
      depth = line.length - line.trimStart().length
      body = line
    }
    const n = node(body, d)
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop()
    if (stack.length) stack[stack.length - 1].n.children.push(n)
    else roots.push(n)
    stack.push({ depth, n })
  })
  return roots
}

function Node({ n, max }: { n: PlanNode; max: number }) {
  const share = n.cost !== null && max > 0 ? n.cost / max : null
  const heavy = share !== null && share >= 0.5
  return (
    <li>
      <div className={`plan-node ${heavy ? 'heavy' : ''}`} title={[n.label, ...n.details].join('\n')}>
        <div className="plan-label">{n.label}</div>
        {(n.cost !== null || n.rows !== null) && (
          <div className="plan-meta">
            {n.cost !== null && <span>{t('비용 {n}', { n: n.cost.toLocaleString('en-US', { maximumFractionDigits: 2 }) })}</span>}
            {n.rows !== null && <span>{t('행 {n}', { n: n.rows.toLocaleString('en-US', { maximumFractionDigits: 0 }) })}</span>}
          </div>
        )}
        {share !== null && <div className="plan-bar"><span style={{ width: `${Math.max(3, Math.round(share * 100))}%` }} /></div>}
        {n.details.slice(0, 4).map((x, i) => <div key={i} className="plan-detail mono">{x}</div>)}
        {n.details.length > 4 && <div className="plan-detail muted">{t('… {n}줄 더', { n: n.details.length - 4 })}</div>}
      </div>
      {n.children.length > 0 && <ul>{n.children.map((c, i) => <Node key={i} n={c} max={max} />)}</ul>}
    </li>
  )
}

export function PlanGraph({ roots }: { roots: PlanNode[] }) {
  let max = 0
  const walk = (n: PlanNode) => {
    if (n.cost !== null) max = Math.max(max, n.cost)
    n.children.forEach(walk)
  }
  roots.forEach(walk)
  return (
    <div className="plan-graph">
      <ul className="plan-tree">{roots.map((r, i) => <Node key={i} n={r} max={max} />)}</ul>
    </div>
  )
}
