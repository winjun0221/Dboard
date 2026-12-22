// SQL editor (CodeMirror 6): per-dialect highlighting, table/column autocomplete (Tab or Enter to accept), Ctrl+Enter runs, Alt+X runs the script
import { useEffect, useImperativeHandle, useRef, type Ref } from 'react'
import { acceptCompletion, autocompletion, closeBrackets, closeBracketsKeymap, closeCompletion, completionKeymap, type Completion, type CompletionSource } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { MSSQL, MySQL, MariaSQL, PLSQL, PostgreSQL, SQLite, StandardSQL, sql, type SQLDialect, type SQLNamespace } from '@codemirror/lang-sql'
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, Prec } from '@codemirror/state'
import {
  crosshairCursor, drawSelection, dropCursor, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers,
  hoverTooltip, placeholder as placeholderExt, rectangularSelection,
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { forceLinting, linter, lintGutter, type Diagnostic } from '@codemirror/lint'
import { lintSql, type LintIssue } from '../../../shared/sqllint'
import { dialectOf, type DriverKind, type CodeTemplate } from '../../../shared/types'
import { nosqlLanguage } from './nosqlComplete'
import { assistSources, type AssistState, type CompletionAssist } from './sqlComplete'
import { t } from '../i18n'

function nameAt(view: EditorView, pos: number): string | null {
  const line = view.state.doc.lineAt(pos)
  const text = line.text
  const i = pos - line.from
  const part = /[`"[\]\p{L}\p{N}_$.]/u
  let a = i
  let b = i
  while (a > 0 && part.test(text[a - 1])) a--
  while (b < text.length && part.test(text[b])) b++
  const w = text.slice(a, b).replace(/^\.+|\.+$/g, '')
  return w || null
}

export interface NameInfo {
  title: string
  columns: { name: string; type: string; pk: boolean }[]
}

// ClickHouse uses the same backtick quoting and # comments as MySQL; DuckDB is close to PostgreSQL
const DIALECT: Record<Exclude<DriverKind, 'redis' | 'mongodb'>, SQLDialect> = { sqlite: SQLite, mysql: MySQL, mariadb: MariaSQL, postgres: PostgreSQL, mssql: MSSQL, oracle: PLSQL, clickhouse: MySQL, duckdb: PostgreSQL, files: PostgreSQL, firebird: StandardSQL }

/** Tables of the current schema (recently used ones boosted) plus other schema names; their tables come from assistSources */
function sqlNamespace(dialect: SQLDialect, schema?: Record<string, string[]>, assist?: CompletionAssist): SQLNamespace | undefined {
  if (!schema && !assist?.spaces.length) return undefined
  // Same quoting rule as lang-sql's own completions
  const quote = dialect.spec.identifierQuotes?.[0] ?? '"'
  const plain = new RegExp('^[a-z_][a-z_\\d]*$', dialect.spec.caseInsensitiveIdentifiers ? 'i' : '')
  const option = (label: string, type: string, extra: Partial<Completion>): Completion => ({ label, type, ...extra, ...(plain.test(label) ? {} : { apply: quote + label + (quote === '[' ? ']' : quote) }) })
  const ns: Record<string, SQLNamespace> = {}
  const taken = new Set<string>()
  for (const [table, cols] of Object.entries(schema ?? {})) {
    taken.add(table.toLowerCase())
    const boost = assist?.boost[table.toLowerCase()]
    ns[table] = boost ? { self: option(table, 'type', { boost }), children: cols } : cols
  }
  const detail = assist?.spaceKind === 'db' ? t('DB') : t('스키마')
  for (const name of assist?.spaces ?? []) {
    if (!taken.has(name.toLowerCase()) && !name.includes('.')) ns[name] = { self: option(name, 'namespace', { boost: -1, detail }), children: {} }
  }
  return ns
}

const language = (driver: DriverKind, schema: Record<string, string[]> | undefined, assist: CompletionAssist | undefined, extra: CompletionSource[]) =>
  driver === 'redis' || driver === 'mongodb'
    ? nosqlLanguage(driver, schema)
    : [
      sql({ dialect: DIALECT[driver], schema: sqlNamespace(DIALECT[driver], schema, assist), upperCaseKeywords: true }),
      ...extra.map((source) => DIALECT[driver].language.data.of({ autocomplete: source })),
      ]

// Colors are CSS variables (set per light/dark theme in styles.css)
const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--syn-kw)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--syn-str)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--syn-num)' },
  { tag: [tags.lineComment, tags.blockComment, tags.comment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.standard(tags.name)], color: 'var(--syn-type)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--syn-op)' },
  { tag: [tags.special(tags.name), tags.quote], color: 'var(--syn-ident)' },
  { tag: tags.variableName, color: 'var(--text)' },
])

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--surface)', color: 'var(--text)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
  '.cm-content': { caretColor: 'var(--text)', padding: '8px 0' },
  '.cm-gutters': { backgroundColor: 'var(--surface)', color: 'var(--muted)', border: 'none', borderRight: '1px solid var(--line-soft)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 14px' },
  '.cm-activeLine': { backgroundColor: 'var(--active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--active-line)', color: 'var(--text)' },
  '&.cm-focused .cm-cursor': { borderLeftColor: 'var(--text)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'var(--sel-bg) !important' },
  '.cm-selectionMatch': { backgroundColor: 'var(--accent-soft)' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--accent-soft)', outline: '1px solid var(--accent)' },
  // Stay below dialogs (.dialog-backdrop z-index 200)
  '.cm-tooltip': { zIndex: '150', backgroundColor: 'var(--surface)', border: '1px solid var(--line)', borderRadius: '8px', boxShadow: 'var(--shadow)', overflow: 'hidden' },
  '.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--mono)', fontSize: '12px', maxHeight: '16em' },
  '.cm-tooltip-autocomplete > ul > li': { padding: '2px 10px 2px 4px', lineHeight: '1.6' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--accent)', color: '#fff' },
  '.cm-completionDetail': { color: 'var(--muted)', fontStyle: 'normal', marginLeft: '14px', fontSize: '11px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail': { color: 'rgba(255, 255, 255, 0.8)' },
  '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '700' },
  '.cm-panels': { backgroundColor: 'var(--surface-2)', color: 'var(--text)', borderColor: 'var(--line)' },
  '.cm-placeholder': { color: 'var(--muted)' },
  '.cm-ran': { backgroundColor: 'var(--ran-bg)' },
})

export interface SqlEditorHandle {
  view(): EditorView | null
  text(): string
  selection(): { from: number; to: number; text: string }
  cursor(): number
  insert(text: string): void
  setText(text: string): void
  focus(): void
  closePopups(): void
  /** Underline results from server-side SQL checks; cleared when the text changes */
  setServerIssues(issues: LintIssue[]): void
}

export function SqlEditor({ initial, driver, schema, assist, templates, fontSize, readOnly, placeholder, onChange, onRun, onRunScript, onFormat, onExplain, onSave, onOpenName, onHoverName, handle }: {
  initial: string
  driver: DriverKind
  schema?: Record<string, string[]>
  /** JOIN hints, other schemas, functions, recently used tables */
  assist?: CompletionAssist
  templates?: CodeTemplate[]
  fontSize: number
  readOnly?: boolean
  placeholder?: string
  onChange?: (text: string) => void
  onRun?: () => void
  onRunScript?: () => void
  /** Ctrl+Shift+F format, Ctrl+Shift+E explain plan */
  onFormat?: () => void
  onExplain?: (actual: boolean) => void
  onSave?: (as: boolean) => void
  onOpenName?: (name: string) => boolean
  onHoverName?: (name: string) => Promise<NameInfo | null>
  handle?: Ref<SqlEditorHandle>
}) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const lang = useRef(new Compartment())
  const size = useRef(new Compartment())
  const ro = useRef(new Compartment())
  const assistState = useRef<AssistState>({ d: dialectOf(driver), schema, assist, templates })
  assistState.current = { d: dialectOf(driver), schema, assist, templates }
  const extraSources = useRef<CompletionSource[]>([])
  if (!extraSources.current.length) extraSources.current = assistSources(() => assistState.current)
  const cb = useRef({ onChange, onRun, onRunScript, onFormat, onExplain, onSave, onOpenName, onHoverName })
  // Underline check: tables/columns missing from the explorer info (schema), plus server check results
  const lintInfo = useRef({ driver, schema })
  lintInfo.current = { driver, schema }
  const serverIssues = useRef<LintIssue[]>([])
  cb.current = { onChange, onRun, onRunScript, onFormat, onExplain, onSave, onOpenName, onHoverName }

  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: initial,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          dropCursor(),
          EditorState.allowMultipleSelections.of(true),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          autocompletion({ activateOnTyping: true, icons: true }),
          EditorView.domEventHandlers({
            mousedown(e, view) {
              if (!(e.ctrlKey || e.metaKey) || e.button !== 0 || !cb.current.onOpenName) return false
              const pos = view.posAtCoords({ x: e.clientX, y: e.clientY })
              const name = pos === null ? null : nameAt(view, pos)
              if (!name || !cb.current.onOpenName(name)) return false
              e.preventDefault()
              return true
            },
          }),
          hoverTooltip(async (view, pos) => {
            const fn = cb.current.onHoverName
            const name = fn ? nameAt(view, pos) : null
            if (!fn || !name) return null
            const info = await fn(name)
            if (!info) return null
            return {
              pos,
              above: true,
              create: () => {
                const dom = document.createElement('div')
                dom.className = 'cm-name-tip'
                const head = dom.appendChild(document.createElement('div'))
                head.className = 'tip-head'
                head.textContent = info.title
                const hint = head.appendChild(document.createElement('span'))
                hint.textContent = t('Ctrl+클릭: 데이터 열기')
                for (const c of info.columns.slice(0, 40)) {
                  const row = dom.appendChild(document.createElement('div'))
                  row.className = 'tip-col' + (c.pk ? ' pk' : '')
                  row.appendChild(document.createElement('b')).textContent = c.name
                  row.appendChild(document.createElement('span')).textContent = c.type
                }
                if (info.columns.length > 40) dom.appendChild(document.createElement('div')).textContent = t('… 열 {n}개 더', { n: info.columns.length - 40 })
                return { dom }
              },
            }
          }, { hoverTime: 450 }),
          rectangularSelection(),
          crosshairCursor(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          syntaxHighlighting(highlight),
          theme,
          placeholder ? placeholderExt(placeholder) : [],
          Prec.highest(keymap.of([
            // Running closes the completion list so it does not linger over other screens
            { key: 'Mod-Enter', run: (v) => { closeCompletion(v); cb.current.onRun?.(); return true } },
            { key: 'Alt-x', run: (v) => { closeCompletion(v); cb.current.onRunScript?.(); return true } },
            { key: 'Alt-X', run: (v) => { closeCompletion(v); cb.current.onRunScript?.(); return true } },
            { key: 'Mod-Shift-f', run: (v) => { closeCompletion(v); cb.current.onFormat?.(); return !!cb.current.onFormat } },
            { key: 'Mod-Shift-e', run: (v) => { closeCompletion(v); cb.current.onExplain?.(false); return !!cb.current.onExplain } },
            { key: 'Alt-e', run: (v) => { closeCompletion(v); cb.current.onExplain?.(true); return !!cb.current.onExplain } },
            { key: 'Alt-E', run: (v) => { closeCompletion(v); cb.current.onExplain?.(true); return !!cb.current.onExplain } },
            { key: 'Mod-s', run: (v) => { closeCompletion(v); cb.current.onSave?.(false); return !!cb.current.onSave } },
            { key: 'Mod-Shift-s', run: (v) => { closeCompletion(v); cb.current.onSave?.(true); return !!cb.current.onSave } },
          ])),
          // Tab accepts a completion when the list is open, otherwise indents
          keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, { key: 'Tab', run: acceptCompletion }, indentWithTab]),
          lang.current.of(language(driver, schema, assist, extraSources.current)),
          size.current.of(EditorView.theme({ '&': { fontSize: fontSize + 'px' } })),
          ro.current.of([EditorState.readOnly.of(!!readOnly), EditorView.editable.of(!readOnly)]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              serverIssues.current = []
              cb.current.onChange?.(u.state.doc.toString())
            }
          }),
          linter((v): Diagnostic[] => {
            const text = v.state.doc.toString()
            const local = text.length > 200_000 ? [] : lintSql(text, dialectOf(lintInfo.current.driver), lintInfo.current.schema)
            return [...serverIssues.current, ...local]
              .filter((x) => x.from <= text.length)
              .map((x) => ({ from: x.from, to: Math.min(Math.max(x.to, x.from + 1), text.length), severity: x.severity, message: x.message }))
          }, { delay: 700 }),
          lintGutter(),
        ],
      }),
    })
    view.current = v
    return () => {
      v.destroy()
      view.current = null
    }
    // Created only once; changing settings are applied below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    view.current?.dispatch({ effects: lang.current.reconfigure(language(driver, schema, assist, extraSources.current)) })
    // Only what the language config depends on; other assist data is read through assistState
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driver, schema, assist?.boost, assist?.spaces, assist?.spaceKind])

  useEffect(() => {
    view.current?.dispatch({ effects: size.current.reconfigure(EditorView.theme({ '&': { fontSize: fontSize + 'px' } })) })
  }, [fontSize])

  useEffect(() => {
    view.current?.dispatch({ effects: ro.current.reconfigure([EditorState.readOnly.of(!!readOnly), EditorView.editable.of(!readOnly)]) })
  }, [readOnly])

  useEffect(() => {
    const v = view.current
    if (!v || !readOnly) return
    if (v.state.doc.toString() !== initial) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: initial } })
  }, [initial, readOnly])

  useEffect(() => {
    if (view.current) forceLinting(view.current)
  }, [schema, driver])

  useImperativeHandle(handle, () => ({
    setServerIssues: (issues) => {
      serverIssues.current = issues
      if (view.current) forceLinting(view.current)
    },
    view: () => view.current,
    text: () => view.current?.state.doc.toString() ?? '',
    selection: () => {
      const v = view.current
      if (!v) return { from: 0, to: 0, text: '' }
      const r = v.state.selection.main
      return { from: r.from, to: r.to, text: v.state.sliceDoc(r.from, r.to) }
    },
    cursor: () => view.current?.state.selection.main.head ?? 0,
    insert: (text) => {
      const v = view.current
      if (!v) return
      const r = v.state.selection.main
      v.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: { anchor: r.from + text.length } })
      v.focus()
    },
    setText: (text) => {
      const v = view.current
      if (!v) return
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text } })
    },
    focus: () => view.current?.focus(),
    closePopups: () => {
      if (view.current) closeCompletion(view.current)
    },
  }))

  return <div className="sql-editor" ref={host} />
}
