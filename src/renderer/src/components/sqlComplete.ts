// Extra autocomplete: columns of tables named in the current statement's FROM/JOIN etc. (table.column, alias.column, table names and keywords are lang-sql's job)
import { snippetCompletion, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete'
import { syntaxTree } from '@codemirror/language'
import type { Dialect, SchemaForeignKey } from '../../../shared/types'
import { fromTables, mask, referencedTables, statementAt } from '../../../shared/sql'
import { quoteIdent, selectTop } from '../../../shared/dialect'
import { ident, joinHints, onHints } from '../../../shared/sqlassist'
import { t } from '../i18n'

const WORD = /[\p{L}\p{N}_$]+/u
const VALID = /^[\p{L}\p{N}_$]*$/u
const PLAIN = /^[A-Za-z_][A-Za-z0-9_$]*$/
const WINDOW = 40_000

export function columnCompletion(schema: Record<string, string[]> | undefined, d: Dialect) {
  const byLower = new Map<string, string>()
  for (const k of Object.keys(schema ?? {})) byLower.set(k.toLowerCase(), k)

  return (ctx: CompletionContext): CompletionResult | null => {
    if (!schema || byLower.size === 0) return null
    const word = ctx.matchBefore(WORD)
    if (!word && !ctx.explicit) return null
    const from = word?.from ?? ctx.pos
    // After a dot (table.column) lang-sql handles it
    if (ctx.state.sliceDoc(Math.max(0, from - 1), from) === '.') return null
    const node = syntaxTree(ctx.state).resolveInner(ctx.pos, -1)
    if (/String|Comment|QuotedIdentifier/i.test(node.type.name)) return null

    const start = Math.max(0, ctx.pos - WINDOW)
    const text = ctx.state.sliceDoc(start, Math.min(ctx.state.doc.length, ctx.pos + WINDOW))
    const st = statementAt(text, ctx.pos - start, d)
    if (!st) return null

    const options = new Map<string, Completion>()
    for (const name of referencedTables(st.text, d)) {
      const table = byLower.get(name.toLowerCase())
      if (!table) continue
      for (const col of schema[table]) {
        const had = options.get(col)
        if (had) had.detail += ', ' + table
        else options.set(col, { label: col, type: 'property', detail: table, boost: 2, ...(PLAIN.test(col) ? {} : { apply: quoteIdent(d, col) }) })
      }
    }
    if (options.size === 0) return null
    return { from, options: [...options.values()], validFor: VALID }
  }
}

/** Code templates: sel + Tab -> SELECT * FROM ... (Tab moves to the next slot). Same number like ${1:x} edits together */
const TEMPLATES: [string, string][] = [
  ['sel', 'SELECT * FROM ${table}'],
  ['selw', 'SELECT * FROM ${table} WHERE ${condition}'],
  ['cnt', 'SELECT COUNT(*) FROM ${table}'],
  ['gb', 'SELECT ${1:column}, COUNT(*) FROM ${2:table} GROUP BY ${1:column}'],
  ['ins', 'INSERT INTO ${table} (${columns}) VALUES (${values})'],
  ['upd', 'UPDATE ${table} SET ${column} = ${value} WHERE ${condition}'],
  ['del', 'DELETE FROM ${table} WHERE ${condition}'],
  ['join', 'JOIN ${table} ON ${condition}'],
]

export function templateCompletion(d: Dialect) {
  const list: [string, string][] = [...TEMPLATES, ['top', selectTop(d, '${table}', 100)]]
  const options = list.map(([label, tpl]) => snippetCompletion(tpl, { label, detail: tpl.replace(/\$\{(?:\d+:)?([^}]*)\}/g, '$1'), type: 'text', boost: 99 }))
  return (ctx: CompletionContext): CompletionResult | null => {
    const w = ctx.matchBefore(/[A-Za-z]+/)
    if (!w || (w.from === w.to && !ctx.explicit)) return null
    // Not inside strings, comments, or names after a dot
    const node = syntaxTree(ctx.state).resolveInner(ctx.pos, -1)
    if (/String|Comment|QuotedIdentifier/.test(node.name)) return null
    if (w.from > 0 && ctx.state.sliceDoc(w.from - 1, w.from) === '.') return null
    return { from: w.from, options, validFor: /^[A-Za-z]*$/ }
  }
}

/** Extra completion data from the editor tab (beyond the current schema's tables and columns) */
export interface CompletionAssist {
  /** Lower-case table name → boost for recently used tables */
  boost: Record<string, number>
  /** Other schemas (or DBs, where there are no schemas) usable as name.table */
  spaces: string[]
  spaceKind: 'schema' | 'db'
  /** Tables and columns of one of `spaces` (cached by the caller) */
  loadSpace(name: string): Promise<Record<string, string[]> | null>
  /** Foreign keys of the current schema */
  links: SchemaForeignKey[]
  routines: { name: string; kind: 'function' | 'procedure' }[]
}

export interface AssistState {
  d: Dialect
  schema?: Record<string, string[]>
  assist?: CompletionAssist
}

const quietNode = (ctx: CompletionContext) => /String|Comment|QuotedIdentifier/i.test(syntaxTree(ctx.state).resolveInner(ctx.pos, -1).type.name)

/** Statement text from its start up to `upTo` (document position) */
function statementBefore(ctx: CompletionContext, upTo: number, d: Dialect): string | null {
  const start = Math.max(0, ctx.pos - WINDOW)
  const text = ctx.state.sliceDoc(start, Math.min(ctx.state.doc.length, ctx.pos + WINDOW))
  const st = statementAt(text, ctx.pos - start, d)
  if (!st) return null
  return text.slice(st.from, Math.max(st.from, upTo - start))
}

/**
 * Sources that read their data through `get` on every call. They are created once per editor, so open results
 * survive language reconfiguration (a new function identity would close the list).
 */
export function assistSources(get: () => AssistState): CompletionSource[] {
  // After JOIN: tables linked by a foreign key, with alias and ON condition. After ON: the condition alone
  const joins: CompletionSource = (ctx) => {
    const { d, schema, assist } = get()
    if (!assist?.links.length || !schema) return null
    const word = ctx.matchBefore(/[\p{L}\p{N}_$]*/u)
    const from = word?.from ?? ctx.pos
    if (from > 0 && ctx.state.sliceDoc(from - 1, from) === '.') return null
    if (quietNode(ctx)) return null
    const before = statementBefore(ctx, from, d)
    if (before == null) return null
    const masked = mask(before, d)
    const tables = new Map(Object.keys(schema).map((k) => [k.toLowerCase(), k]))
    let options: Completion[]
    if (/\bJOIN\s+$/i.test(masked)) {
      options = joinHints(before, d, assist.links, tables).map((h) => ({ label: h.text, type: 'type', detail: t('외래 키로 이어진 표'), boost: 60 }))
    } else if (/\bJOIN\b[^;]*\bON\s+$/i.test(masked)) {
      options = onHints(before, d, assist.links, tables).map((on) => ({ label: on, type: 'keyword', detail: t('외래 키|one'), boost: 60 }))
    } else return null
    if (!options.length) return null
    return { from, options, validFor: VALID }
  }

  const routines: CompletionSource = (ctx) => {
    const { d, assist } = get()
    if (!assist?.routines.length) return null
    const word = ctx.matchBefore(WORD)
    if (!word && !ctx.explicit) return null
    const from = word?.from ?? ctx.pos
    if (from > 0 && ctx.state.sliceDoc(from - 1, from) === '.') return null
    if (quietNode(ctx)) return null
    const options = assist.routines.map((r): Completion => ({
      label: r.name,
      type: 'function',
      detail: r.kind === 'procedure' ? t('프로시저|one') : t('함수|one'),
      ...(ident(d, r.name) === r.name ? {} : { apply: ident(d, r.name) }),
    }))
    return { from, options, validFor: VALID }
  }

  // schema.table / schema.table.column / alias.column where alias is a table of another schema (loaded on first use)
  const spaces: CompletionSource = async (ctx) => {
    const { d, schema, assist } = get()
    if (!assist?.spaces.length) return null
    const m = ctx.matchBefore(/[\p{L}\p{N}_$]+(?:\.[\p{L}\p{N}_$]+)?\.[\p{L}\p{N}_$]*/u)
    if (!m || (m.from > 0 && ctx.state.sliceDoc(m.from - 1, m.from) === '.')) return null
    if (quietNode(ctx)) return null
    const parts = m.text.split('.')
    const from = m.to - parts[parts.length - 1].length
    const findSpace = (name: string) => assist.spaces.find((x) => x.toLowerCase() === name.toLowerCase())
    const lower = (o: Record<string, string[]>, name: string) => o[name] ?? Object.entries(o).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1]
    let space: string | undefined
    let table: string | null = null
    if (parts.length === 3) {
      space = findSpace(parts[0])
      table = parts[1]
    } else {
      space = findSpace(parts[0])
      if (space && schema && lower(schema, parts[0])) space = undefined
      if (!space) {
        // alias of a table written as space.table in this statement
        const before = statementBefore(ctx, m.from, d) ?? ''
        const ref = fromTables(before, d).find((r) => r.alias?.toLowerCase() === parts[0].toLowerCase())
        if (!ref?.qualifier) return null
        space = findSpace(ref.qualifier)
        table = ref.name
      }
    }
    if (!space) return null
    const tables = await assist.loadSpace(space)
    if (!tables) return null
    const name = (n: string, type: string): Completion => ({ label: n, type, ...(ident(d, n) === n ? {} : { apply: ident(d, n) }) })
    if (table === null) return { from, options: Object.keys(tables).map((n) => name(n, 'type')), validFor: VALID }
    const cols = lower(tables, table)
    return cols ? { from, options: cols.map((c) => name(c, 'property')), validFor: VALID } : null
  }

  return [joins, routines, spaces]
}
