// Extra autocomplete on top of lang-sql (which covers keywords, table names, table.column and alias.column of the current schema)
import { snippetCompletion, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete'
import { syntaxTree } from '@codemirror/language'
import type { CodeTemplate, Dialect, SchemaForeignKey } from '../../../shared/types'
import { fromTables, mask, statementAt, tableNames } from '../../../shared/sql'
import { quoteIdent, selectTop } from '../../../shared/dialect'
import { derivedTables, type Derived } from '../../../shared/select'
import { ident, joinHints, onHints, spaceOf, type Here } from '../../../shared/sqlassist'
import { t } from '../i18n'

const WORD = /[\p{L}\p{N}_$]+/u
const VALID = /^[\p{L}\p{N}_$]*$/u
const PLAIN = /^[A-Za-z_][A-Za-z0-9_$]*$/
const WINDOW = 40_000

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

/** Built-in templates plus the user's own, which win over a built-in one of the same name */
export function templatesFor(d: Dialect, own: CodeTemplate[] = []): [string, string][] {
  const taken = new Set(own.map((x) => x.name.toLowerCase()))
  const built: [string, string][] = [...TEMPLATES, ['top', selectTop(d, '${table}', 100)]]
  return [...own.map((x): [string, string] => [x.name, x.sql]), ...built.filter(([name]) => !taken.has(name))]
}

const templateOptions = (d: Dialect, own?: CodeTemplate[]) => templatesFor(d, own).map(([label, tpl]) =>
  snippetCompletion(tpl, { label, detail: tpl.replace(/\$\{(?:\d+:)?([^}]*)\}/g, '$1').replace(/\s+/g, ' ').trim().slice(0, 80), type: 'text', boost: 99 }))

/** Extra completion data from the editor tab (beyond the current schema's tables and columns) */
export interface CompletionAssist {
  /** DB and schema the editor is on (names qualified with another one are not looked up here) */
  here: Here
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
  templates?: CodeTemplate[]
}

const quietNode = (ctx: CompletionContext) => /String|Comment|QuotedIdentifier/i.test(syntaxTree(ctx.state).resolveInner(ctx.pos, -1).type.name)

/** Statement at the cursor: whole text and the part up to `upTo` (document position) */
function statement(ctx: CompletionContext, upTo: number, d: Dialect): { text: string; before: string } | null {
  const start = Math.max(0, ctx.pos - WINDOW)
  const text = ctx.state.sliceDoc(start, Math.min(ctx.state.doc.length, ctx.pos + WINDOW))
  const st = statementAt(text, ctx.pos - start, d)
  if (!st) return null
  return { text: st.text, before: text.slice(st.from, Math.max(st.from, upTo - start)) }
}

const statementBefore = (ctx: CompletionContext, upTo: number, d: Dialect) => statement(ctx, upTo, d)?.before ?? null

/** Whether the text ends with this keyword. The mask blanks quoted names too, so check that only spaces really follow */
const endsWith = (before: string, masked: string, re: RegExp) => {
  const k = re.exec(masked)
  return k && /^\w+\s+$/.test(before.slice(k.index)) ? k : null
}

/** A table name goes here (after FROM, JOIN, ...), so columns would only be noise. Not in EXTRACT(x FROM ...) or IS DISTINCT FROM */
export function wantsTable(before: string, d: Dialect): boolean {
  const m = mask(before, d)
  const k = endsWith(before, m, /\b(FROM|JOIN|INTO|UPDATE|TABLE)\s+$/i)
  if (!k) return false
  const head = m.slice(0, k.index)
  if (k[1].toUpperCase() !== 'FROM') return true
  if (/\bDISTINCT\s+$/i.test(head)) return !/\bIS\s+(NOT\s+)?DISTINCT\s+$/i.test(head)
  let depth = 0
  for (let i = head.length - 1; i >= 0; i--) {
    if (head[i] === ')') depth++
    else if (head[i] === '(' && depth-- === 0) return !/\b(EXTRACT|SUBSTRING|TRIM|OVERLAY|POSITION)\s*$/i.test(head.slice(0, i))
  }
  return true
}

const byName = <T,>(o: Record<string, T> | undefined, name: string): [string, T] | undefined => {
  if (!o) return undefined
  if (Object.hasOwn(o, name)) return [name, o[name]]
  return Object.entries(o).find(([k]) => k.toLowerCase() === name.toLowerCase())
}

/**
 * Sources that read their data through `get` on every call. They are created once per editor, so open results
 * survive language reconfiguration (a new function identity would close the list).
 */
export function assistSources(get: () => AssistState): CompletionSource[] {
  const NOWHERE: Here = { db: '', schema: '' }

  let made: { d: Dialect; own?: CodeTemplate[]; options: Completion[] } | null = null
  // sel + Tab
  const templates: CompletionSource = (ctx) => {
    const { d, templates: own } = get()
    const w = ctx.matchBefore(/[\p{L}_][\p{L}\p{N}_]*/u)
    if (!w || quietNode(ctx) || (w.from > 0 && ctx.state.sliceDoc(w.from - 1, w.from) === '.')) return null
    if (!made || made.d !== d || made.own !== own) made = { d, own, options: templateOptions(d, own) }
    return { from: w.from, options: made.options, validFor: /^[\p{L}\p{N}_]*$/u }
  }

  /** WITH queries and FROM subqueries of the statement, with their columns */
  const derived = (text: string, s: AssistState): Derived[] => {
    if (!/\bWITH\b|\(\s*SELECT\b/i.test(mask(text, s.d))) return []
    return derivedTables(text, s.d, (name, path) => (spaceOf(s.d, path, s.assist?.here ?? NOWHERE) ? undefined : byName(s.schema, name)?.[1]))
  }

  // Unqualified columns of the tables named in this statement (table.column is handled by lang-sql, `spaces` and `parts`)
  const columns: CompletionSource = (ctx) => {
    const s = get()
    const { d, schema, assist } = s
    const word = ctx.matchBefore(WORD)
    if (!word && !ctx.explicit) return null
    const from = word?.from ?? ctx.pos
    if (from > 0 && ctx.state.sliceDoc(from - 1, from) === '.') return null
    if (quietNode(ctx)) return null
    const st = statement(ctx, from, d)
    if (!st || wantsTable(st.before, d)) return null

    const options = new Map<string, Completion>()
    const add = (table: string, cols: string[]) => {
      for (const col of cols) {
        const had = options.get(col)
        if (had) had.detail += ', ' + table
        else options.set(col, { label: col, type: 'property', detail: table, boost: 2, ...(PLAIN.test(col) ? {} : { apply: quoteIdent(d, col) }) })
      }
    }
    const made = derived(st.text, s)
    const names = tableNames(st.text, d)
    for (const x of made) if (!x.cte || names.some((n) => !n.path.length && n.name.toLowerCase() === x.name.toLowerCase())) add(x.name, x.columns)
    const away: { table: string; space: string }[] = []
    for (const n of names) {
      const space = spaceOf(d, n.path, assist?.here ?? NOWHERE)
      if (space) {
        const known = assist?.spaces.find((x) => x.toLowerCase() === space.toLowerCase())
        if (known) away.push({ table: n.name, space: known })
      } else if (!made.some((x) => x.cte && !n.path.length && x.name.toLowerCase() === n.name.toLowerCase())) {
        const t = byName(schema, n.name)
        if (t) add(t[0], t[1])
      }
    }
    const result = (): CompletionResult | null => (options.size ? { from, options: [...options.values()], validFor: VALID } : null)
    if (!assist || !away.length) return result()
    return Promise.all(away.map(async (x) => {
      const t = byName((await assist.loadSpace(x.space)) ?? undefined, x.table)
      if (t) add(`${x.space}.${t[0]}`, t[1])
    })).then(result)
  }

  // Names of WITH queries where a table goes, and columns after `name.` / `alias.` of a WITH query or subquery
  const parts: CompletionSource = (ctx) => {
    const s = get()
    const m = ctx.matchBefore(/(?:[\p{L}\p{N}_$]+\.)?[\p{L}\p{N}_$]*/u)
    if (!m || (!m.text && !ctx.explicit) || (m.from > 0 && ctx.state.sliceDoc(m.from - 1, m.from) === '.')) return null
    if (quietNode(ctx)) return null
    const st = statement(ctx, m.from, s.d)
    if (!st) return null
    const made = derived(st.text, s)
    if (!made.length) return null
    const dot = m.text.indexOf('.')
    const name = (label: string, type: string, extra: Partial<Completion>): Completion => ({ label, type, ...extra, ...(PLAIN.test(label) ? {} : { apply: quoteIdent(s.d, label) }) })
    if (dot < 0) {
      if (!wantsTable(st.before, s.d)) return null
      const ctes = made.filter((x) => x.cte)
      return ctes.length ? { from: m.from, options: ctes.map((x) => name(x.name, 'type', { detail: 'WITH', boost: 3 })), validFor: VALID } : null
    }
    const q = m.text.slice(0, dot).toLowerCase()
    const ref = fromTables(st.text, s.d).find((r) => r.alias?.toLowerCase() === q)
    const hit = ref ? made.find((x) => x.cte && !ref.path.length && x.name.toLowerCase() === ref.name.toLowerCase()) : made.find((x) => x.name.toLowerCase() === q)
    return hit?.columns.length ? { from: m.from + dot + 1, options: hit.columns.map((c) => name(c, 'property', { detail: hit.name, boost: 2 })), validFor: VALID } : null
  }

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
    if (endsWith(before, masked, /\bJOIN\s+$/i)) {
      options = joinHints(before, d, assist.links, tables, assist.here).map((h) => ({ label: h.text, type: 'type', detail: t('외래 키로 이어진 표'), boost: 60 }))
    } else if (/\bJOIN\b/i.test(masked) && endsWith(before, masked, /\bON\s+$/i)) {
      options = onHints(before, d, assist.links, tables, assist.here).map((on) => ({ label: on, type: 'keyword', detail: t('외래 키|one'), boost: 60 }))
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
    const lower = (o: Record<string, string[]>, name: string) => byName(o, name)?.[1]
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
        const ref = fromTables(statement(ctx, m.from, d)?.text ?? '', d).find((r) => r.alias?.toLowerCase() === parts[0].toLowerCase())
        const away = ref && spaceOf(d, ref.path, assist.here)
        if (!away) return null
        space = findSpace(away)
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

  return [columns, parts, joins, routines, spaces, templates]
}
