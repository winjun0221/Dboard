// Editor hints built from foreign keys: tables to JOIN with their ON condition
import { quoteIdent } from './dialect'
import { fromTables } from './sql'
import type { Dialect, SchemaForeignKey } from './types'

/** Whether the name can be written without quotes and still mean the same table */
export function plainName(d: Dialect, name: string): boolean {
  if (!/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(name)) return false
  if (d === 'postgres') return name === name.toLowerCase()
  if (d === 'oracle' || d === 'firebird') return name === name.toUpperCase()
  return true
}

export const ident = (d: Dialect, name: string) => (plainName(d, name) ? name : quoteIdent(d, name))

const RESERVED = new Set(['as', 'at', 'by', 'do', 'go', 'if', 'in', 'is', 'no', 'of', 'on', 'or', 'to'])

/** Short alias from the table's words (order_items → oi), not clashing with names already used */
export function aliasFor(table: string, taken: Set<string>): string {
  const words = table.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  let base = words.map((w) => w[0]).join('').toLowerCase()
  if (!/^[a-z]/.test(base)) base = 't'
  let alias = RESERVED.has(base) ? base + '1' : base
  for (let n = 2; taken.has(alias); n++) alias = base + n
  return alias
}

export interface JoinHint {
  table: string
  alias: string
  /** ON condition, e.g. c.id = o.customer_id */
  on: string
  /** Whole text to insert after JOIN */
  text: string
}

interface Present {
  table: string
  /** How the statement refers to it (alias, or the name as written) */
  ref: string
}

function present(sql: string, d: Dialect, tables: Map<string, string>): { list: Present[]; taken: Set<string> } {
  const list: Present[] = []
  const taken = new Set<string>()
  for (const r of fromTables(sql, d)) {
    taken.add(r.name.toLowerCase())
    if (r.alias) taken.add(r.alias.toLowerCase())
    const table = tables.get(r.name.toLowerCase())
    if (table) list.push({ table, ref: r.alias ?? (r.qualifier ? `${ident(d, r.qualifier)}.${ident(d, r.name)}` : ident(d, r.name)) })
  }
  return { list, taken }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Conditions linking `target` (written as `ref`) to the tables already present, both FK directions */
function linkConditions(d: Dialect, links: SchemaForeignKey[], targetTable: string, targetRef: string, others: Present[]): string[] {
  const out: string[] = []
  const cond = (a: string, ac: string[], b: string, bc: string[]) => ac.map((c, i) => `${a}.${ident(d, c)} = ${b}.${ident(d, bc[i])}`).join(' AND ')
  for (const o of others) {
    for (const l of links) {
      // target → other (target holds the foreign key)
      if (same(l.table, targetTable) && same(l.ref.table, o.table)) out.push(cond(targetRef, l.columns, o.ref, l.refColumns))
      // other → target
      if (same(l.table, o.table) && same(l.ref.table, targetTable) && !(same(l.table, targetTable) && targetRef === o.ref)) out.push(cond(targetRef, l.refColumns, o.ref, l.columns))
    }
  }
  return [...new Set(out)]
}

/**
 * Tables that can be joined to the statement so far (text before the cursor) through a foreign key.
 * tables: lower-case name → actual name of the tables in the current schema
 */
export function joinHints(sqlBefore: string, d: Dialect, links: SchemaForeignKey[], tables: Map<string, string>): JoinHint[] {
  const { list, taken } = present(sqlBefore, d, tables)
  if (!list.length) return []
  const out: JoinHint[] = []
  const seen = new Set<string>()
  const candidates = new Set<string>()
  for (const l of links) {
    for (const p of list) {
      if (same(l.table, p.table)) candidates.add(l.ref.table)
      if (same(l.ref.table, p.table)) candidates.add(l.table)
    }
  }
  for (const c of candidates) {
    const table = tables.get(c.toLowerCase())
    if (!table) continue
    const alias = aliasFor(table, taken)
    for (const on of linkConditions(d, links, table, alias, list)) {
      const text = `${ident(d, table)} ${alias} ON ${on}`
      if (seen.has(text)) continue
      seen.add(text)
      out.push({ table, alias, on, text })
    }
  }
  return out
}

/** ON conditions for the table joined last (the statement so far ends with "JOIN t [alias] ON") */
export function onHints(sqlBefore: string, d: Dialect, links: SchemaForeignKey[], tables: Map<string, string>): string[] {
  const { list } = present(sqlBefore, d, tables)
  const last = list[list.length - 1]
  if (!last || list.length < 2) return []
  return linkConditions(d, links, last.table, last.ref, list.slice(0, -1))
}
