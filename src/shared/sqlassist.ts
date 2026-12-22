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

/** Schema (or DB, where there are no schemas) the editor is on */
export interface Here {
  db: string
  schema: string
}

const HAS_SCHEMA = new Set<Dialect>(['postgres', 'mssql', 'oracle', 'duckdb'])
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Schema/DB a name is in: '' = the current one (path = parts written before the name) */
export function spaceOf(d: Dialect, path: string[], here: Here): string {
  if (!path.length) return ''
  const last = path[path.length - 1]
  if (!HAS_SCHEMA.has(d)) return same(last, here.db) ? '' : last
  // SQL Server db..table = that DB's default schema
  const schema = last || (d === 'mssql' ? 'dbo' : here.schema)
  const db = path.length > 1 ? path[path.length - 2] : ''
  if (db && !same(db, here.db)) return `${db}.${schema}`
  return same(schema, here.schema) ? '' : schema
}

interface Node {
  /** '' = the current schema */
  space: string
  table: string
}

interface Present extends Node {
  /** How the statement refers to it (alias, or the name as written) */
  ref: string
}

const at = (a: Node, b: Node) => same(a.space, b.space) && same(a.table, b.table)
const refNode = (d: Dialect, l: SchemaForeignKey, here: Here): Node => ({ space: spaceOf(d, HAS_SCHEMA.has(d) ? [l.ref.db || here.db, l.ref.schema] : [l.ref.db || here.db], here), table: l.ref.table })

function present(sql: string, d: Dialect, tables: Map<string, string>, here: Here): { list: Present[]; taken: Set<string> } {
  const list: Present[] = []
  const taken = new Set<string>()
  for (const r of fromTables(sql, d)) {
    taken.add(r.name.toLowerCase())
    if (r.alias) taken.add(r.alias.toLowerCase())
    const space = spaceOf(d, r.path, here)
    const table = space ? r.name : tables.get(r.name.toLowerCase())
    if (table) list.push({ space, table, ref: r.alias ?? [...r.path, r.name].map((x) => (x ? ident(d, x) : '')).join('.') })
  }
  return { list, taken }
}

/** Conditions linking `target` (written as `ref`) to the tables already present, both FK directions */
function linkConditions(d: Dialect, links: SchemaForeignKey[], target: Present, others: Present[], here: Here): string[] {
  const out: string[] = []
  const cond = (a: string, ac: string[], b: string, bc: string[]) => ac.map((c, i) => `${a}.${ident(d, c)} = ${b}.${ident(d, bc[i])}`).join(' AND ')
  for (const l of links) {
    const src: Node = { space: '', table: l.table }
    const dst = refNode(d, l, here)
    for (const o of others) {
      // target → other (target holds the foreign key)
      if (at(src, target) && at(dst, o)) out.push(cond(target.ref, l.columns, o.ref, l.refColumns))
      // other → target
      if (at(src, o) && at(dst, target) && !(at(src, target) && target.ref === o.ref)) out.push(cond(target.ref, l.refColumns, o.ref, l.columns))
    }
  }
  return [...new Set(out)]
}

/**
 * Tables that can be joined to the statement so far (text before the cursor) through a foreign key.
 * links: foreign keys of the current schema's tables. tables: lower-case name → actual name of those tables
 */
export function joinHints(sqlBefore: string, d: Dialect, links: SchemaForeignKey[], tables: Map<string, string>, here: Here): JoinHint[] {
  const { list, taken } = present(sqlBefore, d, tables, here)
  if (!list.length) return []
  const out: JoinHint[] = []
  const candidates: Node[] = []
  const add = (n: Node) => {
    if (!candidates.some((c) => at(c, n))) candidates.push(n)
  }
  for (const l of links) {
    const src: Node = { space: '', table: l.table }
    const dst = refNode(d, l, here)
    for (const p of list) {
      if (at(src, p)) add(dst)
      if (at(dst, p)) add(src)
    }
  }
  for (const c of candidates) {
    const table = c.space ? c.table : tables.get(c.table.toLowerCase())
    if (!table) continue
    const alias = aliasFor(table, taken)
    const name = (c.space ? ident(d, c.space) + '.' : '') + ident(d, table)
    for (const on of linkConditions(d, links, { space: c.space, table, ref: alias }, list, here)) {
      const text = `${name} ${alias} ON ${on}`
      if (!out.some((x) => x.text === text)) out.push({ table, alias, on, text })
    }
  }
  return out
}

/** ON conditions for the table joined last (the statement so far ends with "JOIN t [alias] ON") */
export function onHints(sqlBefore: string, d: Dialect, links: SchemaForeignKey[], tables: Map<string, string>, here: Here): string[] {
  const { list } = present(sqlBefore, d, tables, here)
  const last = list[list.length - 1]
  if (!last || list.length < 2) return []
  return linkConditions(d, links, last, list.slice(0, -1), here)
}
