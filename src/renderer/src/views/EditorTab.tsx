// SQL editor tab: editor on top, result tabs and run log below
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { format as formatSql } from 'sql-formatter'
import {
  AlignLeft, CheckCheck, CircleAlert, CircleCheck, CircleCheckBig, Database, FolderTree, GitCommitHorizontal, History, ListChecks, ListTree, LoaderCircle, Lock, Play,
  PlaySquare, RefreshCw, Save, Timer, ShieldAlert, Square, Undo2, Pin, X, SpellCheck } from 'lucide-react'
import { dialectOf, type DriverKind, type ExplainResult, type StatementResult, type TableRef } from '../../../shared/types'
import { bindParams, findParams, firstKeyword, isDangerous, isReadOnlyQuery, splitSql, statementAt, tableNames, referencedTables } from '../../../shared/sql'
import { spaceOf } from '../../../shared/sqlassist'
import { defaultPlace, features } from '../../../shared/features'
import { api, errorText, useCompletion, useDatabases, useExtras, useSchemas } from '../api'
import { recordTableUse, tableBoosts } from '../tableUse'
import type { CompletionAssist } from '../components/sqlComplete'
import { loadText, saveText, setDirty, takeRunOnOpen, useWs, type EditorTab } from '../ws'
import { useUi } from '../ui'
import { useAddToDashboard } from '../dashboards'
import { t, tx } from '../i18n'
import { fmtNum, formatMs } from '../format'
import { SqlEditor, type NameInfo, type SqlEditorHandle } from '../components/SqlEditor'
import { ResultView } from '../components/ResultView'
import { PlanGraph } from '../components/PlanGraph'
import { parsePlan } from '../../../shared/plan'
import { Splitter, usePaneSize, clamp } from '../components/Splitter'
import { DriverBadge } from '../components/DriverBadge'
import { registerActions, registerEditor, type EditorActions } from '../editors'
import { useResultEdits } from '../resultEditing'
import { Dialog } from '../components/Dialog'
import { ParamsDialog } from '../dialogs/ParamsDialog'
import { useSqlTask } from '../dialogs/SqlTaskDialog'

const PARAMS_KEY = 'dboard.params'

function loadParams(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(PARAMS_KEY) ?? '{}') as unknown
    return typeof v === 'object' && v !== null ? (v as Record<string, string>) : {}
  } catch {
    return {}
  }
}

interface RunItem {
  sql: string
  result?: StatementResult
  error?: string
  ms: number
}

const DDL_WORDS = new Set(['CREATE', 'DROP', 'ALTER', 'RENAME', 'TRUNCATE', 'COMMENT'])
const END_WORDS = new Set(['COMMIT', 'ROLLBACK', 'END', 'ABORT'])
const FORMAT_LANG: Partial<Record<DriverKind, 'sqlite' | 'mysql' | 'mariadb' | 'postgresql' | 'transactsql' | 'plsql' | 'clickhouse' | 'duckdb'>> = { files: 'duckdb', sqlite: 'sqlite', mysql: 'mysql', mariadb: 'mariadb', postgres: 'postgresql', mssql: 'transactsql', oracle: 'plsql', clickhouse: 'clickhouse', duckdb: 'duckdb' }

function TxEndDialog({ n, onClose, onPick }: { n: number; onClose: () => void; onPick: (commit: boolean) => void }) {
  return (
    <Dialog title={t('커밋하지 않은 변경')} icon={GitCommitHorizontal} width={460} submitLabel={t('커밋')} onClose={onClose} onSubmit={() => onPick(true)}
      footer={<button type="button" className="btn" onClick={() => onPick(false)}><Undo2 />{t('롤백')}</button>}>
      <p className="confirm-text">{t('이 편집기에 아직 커밋하지 않은 문장이 {n}개 있어요. 커밋할까요, 되돌릴까요?', { n })}</p>
    </Dialog>
  )
}

export function EditorTabView({ tab }: { tab: EditorTab }) {
  const ws = useWs()
  const ui = useUi()
  const qc = useQueryClient()
  const conn = ws.conn(tab.connId)
  const ed = useRef<SqlEditorHandle>(null)
  const split = useRef<HTMLDivElement>(null)
  const [runs, setRuns] = useState<RunItem[]>([])
  const [checking, setChecking] = useState(false)
  const [view, setView] = useState<number | 'log' | 'plan' | `pin:${number}`>('log')
  // Pinned results survive re-runs (dropped when the editor tab closes)
  const [pinned, setPinned] = useState<{ id: number; label: string; sql: string; result: StatementResult }[]>([])
  const pinSeq = useRef(0)
  const [plan, setPlan] = useState<{ sql: string; actual: boolean; result?: ExplainResult; error?: string } | null>(null)
  const [planAsText, setPlanAsText] = useState(false)
  /** Data-changing statements not yet committed in manual-commit mode */
  const [pending, setPending] = useState(0)
  // ClickHouse has no transactions, so it is always autocommit
  const canTx = features(dialectOf(conn?.driver ?? 'sqlite')).transactions
  const manual = canTx && (tab.manual ?? conn?.production === true)
  const [running, setRunning] = useState(false)
  const [started, setStarted] = useState(0)
  const [, tick] = useState(0)
  const cancelled = useRef(false)
  const [editorH, setEditorH, resetEditorH] = usePaneSize('editor', 280)
  const isOn = ws.connected.has(tab.connId)
  const driver = conn?.driver ?? 'sqlite'
  const d = dialectOf(driver)
  const edits = useResultEdits({
    connId: tab.connId, tabId: tab.id, driver, dialect: d, connName: conn?.name ?? '', production: conn?.production === true, manual, maxRows: ws.settings.maxRows,
    onRows: (i, result) => setRuns((list) => list.map((x, k) => (k === i ? { ...x, result } : x))),
    onUncommitted: () => { if (manual) setPending((n) => n + 1) },
  })
  const addToDash = useAddToDashboard(conn, tab.db, tab.schema)
  const sqlTask = useSqlTask()
  // Redis/MongoDB: no formatting, explain, check, or re-run export
  const sqlDb = features(d).sql
  const planNodes = useMemo(() => plan?.result?.nodes ?? (plan?.result?.text ? parsePlan(plan.result.text, d) : []), [plan, d])
  const dbs = useDatabases(tab.connId, isOn)
  const pickSchema = features(d).schemaPicker
  const wantSchemas = isOn && pickSchema && !!tab.db
  const hasSpaces = !!dbs.data?.hasSchemas
  const schemas = useSchemas(tab.connId, tab.db, wantSchemas || (isOn && sqlDb && hasSpaces && !!tab.db))
  const metaOn = isOn && (!!tab.db || driver === 'sqlite')
  const completion = useCompletion(tab.connId, tab.db, tab.schema, metaOn)

  // Autocomplete extras: FK links for JOIN hints, functions, other schemas (DBs), recently used tables
  const fkLinks = useQuery({
    queryKey: ['schemaFks', tab.connId, tab.db, tab.schema],
    queryFn: () => api.schemaForeignKeys(tab.connId, tab.db, tab.schema),
    enabled: metaOn && sqlDb && features(d).foreignKeys,
    retry: false,
    staleTime: 60_000,
  })
  const extras = useExtras(tab.connId, tab.db, tab.schema, metaOn && sqlDb)
  const useScope = `${tab.connId}|${tab.db}|${tab.schema}`
  const [useTick, setUseTick] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const boost = useMemo(() => tableBoosts(useScope), [useScope, useTick])
  const curSchema = tab.schema || dbs.data?.defaultSchema || ''
  const here = useMemo(() => ({ db: tab.db || (driver === 'sqlite' ? 'main' : ''), schema: hasSpaces ? curSchema : '' }), [tab.db, driver, hasSpaces, curSchema])
  const spaceList = hasSpaces ? schemas.data : dbs.data?.databases
  const spaces = useMemo(
    () => (spaceList ?? []).filter((x) => x !== (hasSpaces ? curSchema : tab.db)).slice(0, 300),
    [spaceList, hasSpaces, curSchema, tab.db],
  )
  const loadSpace = useCallback(
    (name: string) => {
      const [db, schema] = hasSpaces ? [tab.db, name] : [name, '']
      return qc.fetchQuery({ queryKey: ['completion', tab.connId, db, schema], queryFn: () => api.completion(tab.connId, db, schema), staleTime: 60_000 }).catch(() => null)
    },
    [qc, tab.connId, tab.db, hasSpaces],
  )
  const assist = useMemo((): CompletionAssist | undefined => {
    if (!sqlDb) return undefined
    return {
      here,
      boost,
      spaces,
      spaceKind: hasSpaces ? 'schema' : 'db',
      loadSpace,
      links: fkLinks.data ?? [],
      routines: (extras.data ?? []).flatMap((x) => (x.kind === 'function' || x.kind === 'procedure' ? [{ name: x.name, kind: x.kind }] : [])),
    }
  }, [sqlDb, here, boost, spaces, hasSpaces, loadSpace, fkLinks.data, extras.data])

  useEffect(() => {
    registerEditor(tab.id, ed.current)
    return () => registerEditor(tab.id, null)
  }, [tab.id])

  // Run/cancel from the title bar SQL menu (always calls the latest closures)
  const actions = useRef<EditorActions | null>(null)
  useEffect(() => {
    registerActions(tab.id, {
      run: (mode) => actions.current?.run(mode),
      cancel: () => actions.current?.cancel(),
      format: () => actions.current?.format(),
      explain: (actual) => actions.current?.explain(actual),
      get canMeasure() {
        return actions.current?.canMeasure ?? false
      },
      commit: () => actions.current?.commit(),
      rollback: () => actions.current?.rollback(),
      toggleManual: () => actions.current?.toggleManual(),
      save: (as) => actions.current?.save(as),
      saveTask: () => actions.current?.saveTask(),
      get running() {
        return actions.current?.running ?? false
      },
      get manual() {
        return actions.current?.manual ?? false
      },
      get pending() {
        return actions.current?.pending ?? 0
      },
    })
    return () => registerActions(tab.id, null)
  }, [tab.id])

  useEffect(() => {
    if (takeRunOnOpen(tab.id)) actions.current?.run('script')
  }, [tab.id])

  // Ask before closing with uncommitted changes (closing rolls them back with the connection)
  useEffect(() => {
    setDirty(tab.id, pending > 0 || !!tab.modified || edits.unsaved > 0)
    return () => setDirty(tab.id, false)
  }, [tab.id, pending, tab.modified, edits.unsaved])

  /** Editor name → table in the current DB/schema (only those in the autocomplete list) */
  const resolveName = (raw: string): TableRef | null => {
    const parts = raw.split('.').map((p) => p.replace(/^[`"[]|[`"\]]$/g, '')).filter(Boolean)
    const table = parts[parts.length - 1]
    if (!table) return null
    const keys = Object.keys(completion.data ?? {})
    const hit = keys.find((k) => k === table) ?? keys.find((k) => k.toLowerCase() === table.toLowerCase())
    if (!hit) return null
    const bySchema = d === 'postgres' || d === 'mssql' || d === 'oracle' || d === 'duckdb'
    if (parts.length >= 2 && bySchema && parts[parts.length - 2].toLowerCase() !== (tab.schema || '').toLowerCase()) return null
    return { db: tab.db, schema: bySchema ? tab.schema : '', table: hit }
  }
  const openName = (raw: string): boolean => {
    const ref = resolveName(raw)
    if (!ref) return false
    void (async () => {
      const objs = await qc.fetchQuery({ queryKey: ['objects', tab.connId, ref.db, ref.schema], queryFn: () => api.objects(tab.connId, ref.db, ref.schema) }).catch(() => [])
      ws.openTable(tab.connId, ref, objs.find((o) => o.name === ref.table)?.kind ?? 'table', 'data')
    })()
    return true
  }
  const hoverName = async (raw: string): Promise<NameInfo | null> => {
    const ref = resolveName(raw)
    if (!ref) return null
    const cols = await qc.fetchQuery({ queryKey: ['columns', tab.connId, ref.db, ref.schema, ref.table], queryFn: () => api.columns(tab.connId, ref) }).catch(() => null)
    return cols ? { title: ref.table, columns: cols.map((c) => ({ name: c.name, type: c.type, pk: c.pk })) } : null
  }

  const saveFile = async (as: boolean) => {
    const text = ed.current?.text() ?? ''
    try {
      const r = await api.saveSqlFile(as ? null : tab.file ?? null, text, tab.title)
      if (!r) return
      ws.updateTab(tab.id, { file: r.path, title: r.name, modified: false })
      // Clear dirty now so an immediate Ctrl+W doesn't prompt (the effect may not have run yet)
      setDirty(tab.id, pending > 0 || edits.unsaved > 0)
      void qc.invalidateQueries({ queryKey: ['scripts'] })
      ui.notify(t('저장했어요: {name}', { name: r.name }), 'success')
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => tick((x) => x + 1), 200)
    return () => window.clearInterval(id)
  }, [running])

  if (!conn) return null

  /** Statements to run: selection (SQL Server: whole batch) / cursor statement / all */
  const piecesFor = (mode: 'current' | 'script'): string[] => {
    const h = ed.current
    if (!h) return []
    const text = h.text()
    const sel = h.selection()
    if (mode === 'current' && sel.text.trim()) return d === 'mssql' ? [sel.text] : splitSql(sel.text, d).map((s) => s.text)
    if (mode === 'current') {
      const st = statementAt(text, h.cursor(), d)
      return st ? [st.text] : []
    }
    return splitSql(text, d).map((s) => s.text)
  }

  /** Results are about to be replaced; ask if values edited in them are not saved yet */
  const dropEditsOk = async () => edits.unsaved === 0 || ui.confirm({
    title: t('저장하지 않은 변경'),
    message: t('결과에서 고친 {n}행을 아직 저장하지 않았어요. 버리고 계속할까요?', { n: edits.unsaved }),
    confirm: t('버리고 계속'),
    danger: true,
  })

  /** Asks for the query variables and puts the values in; null = cancelled */
  const withParams = async (pieces: string[]): Promise<string[] | null> => {
    if (ws.settings.queryParams === false) return pieces
    const names = [...new Set(pieces.flatMap((p) => findParams(p, d).map((x) => x.name)))]
    if (!names.length) return pieces
    const values = await new Promise<Record<string, string> | null>((resolve) => {
      ui.open((close) => <ParamsDialog names={names} initial={loadParams()} onClose={() => { resolve(null); close() }} onSubmit={(v) => { resolve(v); close() }} />)
    })
    if (!values) return null
    try {
      localStorage.setItem(PARAMS_KEY, JSON.stringify({ ...loadParams(), ...values }))
    } catch {
      // Still run even if the values cannot be remembered
    }
    return pieces.map((p) => bindParams(p, d, values))
  }

  /** The selection, otherwise the whole text */
  const saveTask = async () => {
    const h = ed.current
    if (!h) return
    h.closePopups()
    const text = (h.selection().text.trim() || h.text().trim())
    if (!text) return ui.notify(t('작업으로 저장할 SQL이 없어요'), 'warn')
    const bound = await withParams([text])
    if (bound) sqlTask({ connId: tab.connId, db: tab.db, schema: tab.schema, sql: bound[0], name: tab.file ? tab.title.replace(/\.sql$/i, '') : '' })
  }

  const run = async (mode: 'current' | 'script') => {
    if (running) return
    const h = ed.current
    if (!h) return
    h.closePopups()
    let pieces = piecesFor(mode)
    if (pieces.length === 0) {
      ui.notify(t('실행할 SQL이 없어요'), 'warn')
      return
    }
    const bound = await withParams(pieces)
    if (!bound) return
    pieces = bound
    const writes = pieces.filter((p) => !isReadOnlyQuery(p, d) && !END_WORDS.has(firstKeyword(p, d)))
    if (conn.readOnly === true && writes.length) {
      ui.notify(t('읽기 전용 접속이라 데이터나 구조를 바꾸는 문장은 실행할 수 없어요'), 'error')
      return
    }
    // Production DB on autocommit applies immediately, so confirm; with manual commit it asks at commit time
    if (conn.production === true && !manual && writes.length) {
      const ok = await ui.confirm({
        title: t('운영 DB'),
        message: t('운영 DB "{name}"에서 데이터나 구조를 바꾸는 문장 {n}개를 바로 실행해요(자동 커밋). 계속할까요?', { name: conn.name, n: writes.length }),
        confirm: t('실행'),
        danger: true,
      })
      if (!ok) return
    }
    if (ws.settings.confirmDangerous && pieces.some((p) => isDangerous(p, d))) {
      // Redis/MongoDB: FLUSHDB, dropDatabase, unfiltered deleteMany, etc.
      const nosql = !features(d).sql
      const ok = await ui.confirm({
        title: nosql ? t('한꺼번에 지우거나 바꾸는 명령') : t('WHERE 없는 UPDATE·DELETE'),
        message: nosql ? t('키·문서·컬렉션이 한꺼번에 지워지거나 바뀔 수 있어요. 그래도 실행할까요?') : t('표의 모든 행이 바뀌거나 지워질 수 있어요. 그래도 실행할까요?'),
        confirm: t('실행'),
        danger: true,
      })
      if (!ok) return
    }
    if (!(await dropEditsOk())) return
    if (!(await ws.ensureConnected(tab.connId))) return
    cancelled.current = false
    setRunning(true)
    setStarted(performance.now())
    setRuns([])
    edits.reset()
    setView('log')
    const out: RunItem[] = []
    let firstResult = -1
    let ddl = false
    const used: string[] = []
    for (const sql of pieces) {
      const t0 = performance.now()
      try {
        const res = await api.runSql(tab.connId, tab.id, tab.db, tab.schema, sql, ws.settings.maxRows, manual)
        for (const r of res) out.push({ sql, result: r, ms: r.ms })
        if (sqlDb) used.push(...tableNames(sql, d).filter((x) => !spaceOf(d, x.path, here)).map((x) => x.name))
        const kw = firstKeyword(sql, d)
        if (DDL_WORDS.has(kw)) ddl = true
        if (manual) {
          if (END_WORDS.has(kw) && !/\bTO\b/i.test(sql)) setPending(0)
          else if (!isReadOnlyQuery(sql, d)) setPending((n) => n + 1)
        }
      } catch (e) {
        out.push({ sql, error: errorText(e), ms: performance.now() - t0 })
        setRuns([...out])
        break
      }
      if (firstResult < 0) firstResult = out.findIndex((x) => x.result?.columns)
      setRuns([...out])
      if (cancelled.current) break
    }
    setRunning(false)
    const known = new Set(Object.keys(completion.data ?? {}).map((x) => x.toLowerCase()))
    const usedHere = used.filter((x) => known.has(x.toLowerCase()))
    if (usedHere.length) {
      recordTableUse(useScope, usedHere)
      setUseTick((n) => n + 1)
    }
    const failed = out.some((x) => x.error)
    const resIdx = out.findIndex((x) => x.result?.columns)
    setView(failed || resIdx < 0 ? 'log' : resIdx)
    if (ddl) {
      void qc.invalidateQueries({ predicate: (q) => q.queryKey[1] === tab.connId && ['objects', 'columns', 'indexes', 'completion', 'schemas', 'databases', 'extras', 'design', 'ddl', 'schemaFks'].includes(String(q.queryKey[0])) })
    }
  }

  const cancel = async () => {
    cancelled.current = true
    try {
      await api.cancelSql(tab.id)
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  const fetchAllFor = (i: number) => {
    const item = runs[i]
    if (!item.result || !isReadOnlyQuery(item.sql, d)) return null
    return async () => {
      if (!(await dropEditsOk())) return
      setRunning(true)
      setStarted(performance.now())
      try {
        const res = await api.runSql(tab.connId, tab.id, tab.db, tab.schema, item.sql, 1_000_000, manual)
        const r = res.find((x) => x.columns)
        if (r) {
          setRuns((list) => list.map((x, k) => (k === i ? { ...x, result: r, ms: r.ms } : x)))
          edits.reset()
        }
      } catch (e) {
        ui.notify(errorText(e), 'error')
      } finally {
        setRunning(false)
      }
    }
  }

  const exportAllFor = (i: number) => {
    const item = runs[i]
    if (!sqlDb || !item.result || !isReadOnlyQuery(item.sql, d)) return null
    return async (o: Parameters<typeof api.saveCsv>[3]) => {
      const r = await api.exportQueryCsv(tab.connId, tab.id, tab.db, tab.schema, item.sql, o, conn.name)
      if (r) ui.notify(t('{n}행을 저장했어요: {path}', { n: fmtNum(r.rows), path: r.path }), 'success')
    }
  }

  /** Plan of the selection (first statement), cursor statement, or the one already shown. `actual` really runs it and undoes what it changed */
  const showPlan = async (actual: boolean, again?: string) => {
    if (!sqlDb || (actual && !features(d).actualPlan)) return
    if (running) return
    ed.current?.closePopups()
    const picked = again ?? piecesFor('current')[0]
    if (!picked) {
      ui.notify(t('실행 계획을 볼 SQL이 없어요'), 'warn')
      return
    }
    const sql = again ?? (await withParams([picked]))?.[0]
    if (!sql) return
    if (actual && !isReadOnlyQuery(sql, d)) {
      if (conn.readOnly === true) {
        ui.notify(t('읽기 전용 접속이라 데이터나 구조를 바꾸는 문장은 실행할 수 없어요'), 'error')
        return
      }
      // MySQL refuses these anyway, with the reason
      if (d !== 'mysql' && !(await ui.confirm({
        title: conn.production === true ? t('운영 DB') : t('실제 실행 계획'),
        message: t('데이터를 바꾸는 문장이에요. 실제로 실행해서 시간을 잰 다음 모두 되돌려요. 그동안 다른 사람이 같은 행을 기다릴 수 있고, 시퀀스 번호처럼 트랜잭션 밖에 있는 것은 되돌아가지 않아요. 계속할까요?'),
        confirm: t('실행하고 되돌리기'),
        danger: conn.production === true,
      }))) return
    }
    if (!(await ws.ensureConnected(tab.connId))) return
    setRunning(true)
    setStarted(performance.now())
    try {
      setPlan({ sql, actual, result: await api.explain(tab.connId, tab.id, tab.db, tab.schema, sql, manual, actual) })
    } catch (e) {
      setPlan({ sql, actual, error: errorText(e) })
    } finally {
      setRunning(false)
      setView('plan')
    }
  }

  /** Selection or whole text; SQL Server is split per GO */
  const formatText = () => {
    if (!sqlDb) return
    const h = ed.current
    if (!h) return
    const sel = h.selection()
    const src = sel.text.trim() ? sel.text : h.text()
    if (!src.trim()) return
    try {
      const one = (x: string) => formatSql(x, { language: FORMAT_LANG[driver], keywordCase: 'upper', tabWidth: 2, linesBetweenQueries: 1 })
      const out = d === 'mssql' ? src.split(/^\s*GO\s*$/im).map((b) => (b.trim() ? one(b) : '')).filter(Boolean).join('\nGO\n') : one(src)
      if (sel.text.trim()) h.insert(out)
      else h.setText(out)
    } catch (e) {
      ui.notify(t('SQL을 정렬하지 못했어요: {error}', { error: errorText(e) }), 'error')
    }
  }

  const endTx = async (commit: boolean) => {
    if (commit && conn.production === true && pending > 0) {
      const ok = await ui.confirm({ title: t('운영 DB'), message: t('운영 DB "{name}"에 바뀐 내용({n}개 문장)을 커밋할까요?', { name: conn.name, n: pending }), confirm: t('커밋'), danger: true })
      if (!ok) return false
    }
    try {
      await (commit ? api.commitTx(tab.id) : api.rollbackTx(tab.id))
      setPending(0)
      ui.notify(commit ? t('커밋했어요') : t('롤백했어요'), 'success')
      return true
    } catch (e) {
      ui.notify(errorText(e), 'error')
      return false
    }
  }

  /** Ask commit/rollback if changes remain; resolves false if cancelled */
  const settlePending = () => new Promise<boolean>((resolve) => {
    if (pending === 0) return resolve(true)
    ui.open((close) => <TxEndDialog n={pending} onClose={() => { resolve(false); close() }} onPick={async (commit) => { close(); resolve(await endTx(commit)) }} />)
  })

  const toggleManual = async () => {
    if (manual && !(await settlePending())) return
    ws.updateTab(tab.id, { manual: !manual })
  }

  const switchConn = async (id: string) => {
    const c = ws.conn(id)
    if (!c) return
    if (!(await dropEditsOk()) || !(await settlePending())) return
    edits.reset()
    setPending(0)
    void api.closeSession(tab.id).catch(() => undefined)
    const def = defaultPlace(c)
    ws.updateTab(tab.id, { connId: id, db: def.db, schema: def.schema })
    void ws.ensureConnected(id)
  }

  actions.current = {
    run: (mode) => void run(mode), cancel: () => void cancel(), running, format: formatText, explain: (actual) => void showPlan(actual), canMeasure: features(d).actualPlan,
    commit: () => void endTx(true), rollback: () => void endTx(false), toggleManual: () => void toggleManual(), manual, pending, save: (as) => void saveFile(as), saveTask: () => void saveTask(),
  }

  const dbList = dbs.data?.databases ?? []
  /** Check via explain only, underlining errors (selection only, if any) */
  const checkText = async () => {
    if (!sqlDb) return
    const e = ed.current
    if (!e) return
    if (!(await ws.ensureConnected(tab.connId))) return
    const sel = e.selection()
    const base = sel.text.trim() ? sel.from : 0
    const text = sel.text.trim() ? sel.text : e.text()
    if (!text.trim()) return
    setChecking(true)
    try {
      const r = await api.checkSql(tab.connId, tab.id, tab.db, tab.schema, text)
      e.setServerIssues(r.issues.map((x) => ({ ...x, from: x.from + base, to: x.to + base })))
      const skipped = r.skipped ? ' · ' + t('건너뜀 {n}개 (구조 바꾸기·쿼리 변수 등)', { n: r.skipped }) : ''
      ui.notify(r.issues.length ? t('문장 {n}개 검사: 문제 {m}개 — 밑줄에 마우스를 올려 보세요', { n: r.checked, m: r.issues.length }) + skipped : t('문장 {n}개 검사: 문제가 없어요', { n: r.checked }) + skipped, r.issues.length ? 'error' : 'success')
    } catch (err) {
      ui.notify(errorText(err), 'error')
    } finally {
      setChecking(false)
    }
  }
  const resultTabs = runs.map((r, i) => ({ r, i })).filter((x) => x.r.result?.columns)
  /** The first table's name, otherwise the start of the query */
  const dashTitle = (sql: string) => referencedTables(sql, d)[0] ?? sql.replace(/\s+/g, ' ').slice(0, 40)
  const resultLabel = (i: number) => t('결과 {n}', { n: resultTabs.findIndex((x) => x.i === i) + 1 })
  const namedResults = () => [
    ...resultTabs.map(({ r, i }) => ({ label: resultLabel(i), result: r.result! })),
    ...pinned.map((p) => ({ label: p.label, result: p.result })),
  ]
  const elapsed = running ? performance.now() - started : runs.reduce((n, r) => n + r.ms, 0)
  const errors = runs.filter((r) => r.error).length

  return (
    <div className="editor-tab">
      <div className="editor-bar toolbar">
        <button className="tbtn run" onClick={() => void run('current')} disabled={running} title={t('고른 부분, 없으면 커서가 있는 문장 (Ctrl+Enter)')}>
          <Play />{t('실행')}<kbd>Ctrl+Enter</kbd>
        </button>
        <button className="tbtn run" onClick={() => void run('script')} disabled={running} title={t('전체를 문장마다 차례로 (Alt+X)')}>
          <PlaySquare />{t('스크립트 실행')}<kbd>Alt+X</kbd>
        </button>
        <button className="tbtn stop" onClick={() => void cancel()} disabled={!running} title={t('실행 중인 문장 취소')}>
          <Square />{t('취소')}
        </button>
        <span className="bar-sep" />
        {sqlDb && (
          <>
          <button className="tbtn" onClick={formatText} title={t('SQL 줄 맞추기 — 고른 부분 또는 전체 (Ctrl+Shift+F)')}><AlignLeft />{t('정렬')}</button>
          <button className="tbtn" onClick={() => void showPlan(false)} disabled={running} title={t('실행하지 않고 실행 계획만 보기 (Ctrl+Shift+E)')}><ListTree />{t('실행 계획')}</button>
          {features(d).actualPlan && <button className="tbtn icon" onClick={() => void showPlan(true)} disabled={running} aria-label={t('실제 실행 계획')} title={t('실제 실행 계획 — 문장을 실행해서 단계마다 걸린 시간과 행 수 재기 (Alt+E)')}><Timer /></button>}
          <button className="tbtn" onClick={() => void checkText()} disabled={running || checking} title={t('실행하지 않고 서버에 물어 문법·표·열·권한 오류를 미리 찾기 — 고른 부분 또는 전체')}>{checking ? <LoaderCircle className="spin" /> : <SpellCheck />}{t('검사')}</button>
          </>
        )}
        <span className="bar-sep" />
        {canTx && (
          <button className={`tbtn tx-mode ${manual ? 'manual' : ''}`} onClick={() => void toggleManual()} disabled={running}
            title={manual ? t('수동 커밋: 커밋을 눌러야 반영돼요. 눌러서 자동 커밋으로') : t('자동 커밋: 문장마다 바로 반영돼요. 눌러서 수동 커밋으로')}>
            {manual ? <GitCommitHorizontal /> : <CheckCheck />}{manual ? t('수동 커밋') : t('자동 커밋')}
          </button>
        )}
        {manual && (
          <>
            <button className="tbtn commit" onClick={() => void endTx(true)} disabled={running} title={t('바뀐 내용을 DB에 반영')}>
              <CircleCheckBig />{t('커밋')}{pending > 0 && <span className="count warn">{pending}</span>}
            </button>
            <button className="tbtn" onClick={() => void endTx(false)} disabled={running} title={t('커밋하지 않은 변경을 되돌리기')}><Undo2 />{t('롤백')}</button>
          </>
        )}
        <span className="bar-sep" />
        <button className="tbtn icon" title={tab.file ? t('{file}에 저장 (Ctrl+S)', { file: tab.title }) : t('SQL 파일로 저장 (Ctrl+S)')} onClick={() => void saveFile(false)}><Save /></button>
        <button className="tbtn icon" title={t('작업으로 저장 — 예약해서 실행하거나 결과를 파일로 저장 (고른 부분 또는 전체)')} onClick={() => void saveTask()}><ListChecks /></button>
        <button className="tbtn icon" title={t('실행 기록')} onClick={() => ws.setPanel('history')}><History /></button>
        {running && <span className="busy"><LoaderCircle className="spin" />{t('실행 중… {time}', { time: formatMs(elapsed) })}</span>}
        <span className="spacer" />
        {conn.production === true && <span className="chip danger" title={t('운영 DB로 표시한 접속이에요')}><ShieldAlert />{t('운영 DB')}</span>}
        {conn.readOnly === true && <span className="chip" title={t('바꾸는 문장은 실행되지 않아요')}><Lock />{t('읽기 전용')}</span>}
        <label className="ctx-pick" title={t('연결')}>
          <DriverBadge driver={driver} size={14} />
          <select value={tab.connId} onChange={(e) => void switchConn(e.target.value)}>
            {ws.connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        {driver !== 'sqlite' && (
          <label className="ctx-pick" title={t('DB')}>
            <Database />
            <select value={tab.db} onChange={(e) => ws.updateTab(tab.id, { db: e.target.value, schema: driver === 'postgres' ? 'public' : driver === 'duckdb' || driver === 'files' ? 'main' : tab.schema })} disabled={!isOn}>
              {!tab.db && <option value="">{t('(DB 고르기)')}</option>}
              {tab.db && !dbList.includes(tab.db) && <option value={tab.db}>{tab.db}</option>}
              {dbList.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </label>
        )}
        {pickSchema && (
          <label className="ctx-pick" title={t('스키마')}>
            <FolderTree />
            <select value={tab.schema} onChange={(e) => ws.updateTab(tab.id, { schema: e.target.value })} disabled={!isOn}>
              {tab.schema && !(schemas.data ?? []).includes(tab.schema) && <option value={tab.schema}>{tab.schema}</option>}
              {(schemas.data ?? []).map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </label>
        )}
      </div>
      <div className="editor-split" ref={split}>
        <div className="editor-host" style={{ height: editorH }}>
          <SqlEditor
            handle={ed}
            initial={loadText(tab.id)}
            driver={driver}
            schema={completion.data}
            assist={assist}
            templates={ws.settings.templates}
            fontSize={ws.settings.editorFontSize}
            placeholder={t('SQL을 입력하세요. Ctrl+Enter로 실행, Ctrl+Space로 자동 완성')}
            onChange={(text) => {
              saveText(tab.id, text)
              if (tab.file && !tab.modified) {
                ws.updateTab(tab.id, { modified: true })
                setDirty(tab.id, true)
              }
            }}
            onSave={(as) => void saveFile(as)}
            onOpenName={openName}
            onHoverName={hoverName}
            onRun={() => void run('current')}
            onRunScript={() => void run('script')}
            onFormat={formatText}
            onExplain={(actual) => void showPlan(actual)}
          />
        </div>
        <Splitter dir="row" onReset={resetEditorH} onDrag={(_x, y) => {
          const top = split.current?.getBoundingClientRect().top ?? 0
          const h = split.current?.clientHeight ?? 600
          setEditorH(clamp(y - top, 80, h - 120))
        }} />
        <div className="results">
          <div className="result-tabs">
            {resultTabs.map(({ r, i }, n) => (
              <button key={i} className={`rtab ${view === i ? 'on' : ''}`} onClick={() => setView(i)} title={r.sql}>
                {t('결과 {n}', { n: n + 1 })}<span className="count">{fmtNum(r.result!.rows.length)}{r.result!.truncated ? '+' : ''}</span>
              </button>
            ))}
            {pinned.map((p) => (
              <span key={p.id} className={`rtab pinned ${view === `pin:${p.id}` ? 'on' : ''}`} title={p.sql}>
                <button type="button" className="rtab-main" onClick={() => setView(`pin:${p.id}`)}><Pin className="pin-icon" />{p.label}<span className="count">{fmtNum(p.result.rows.length)}</span></button>
                <button type="button" className="rtab-x" aria-label={t('고정 풀기: {name}', { name: p.label })} title={t('고정 풀기')} onClick={() => { setPinned((x) => x.filter((y) => y.id !== p.id)); if (view === `pin:${p.id}`) setView('log') }}><X /></button>
              </span>
            ))}
            <button className={`rtab ${view === 'log' ? 'on' : ''}`} onClick={() => setView('log')}>
              {t('실행 로그')}{errors > 0 && <span className="count err">{errors}</span>}
            </button>
            {plan && <button className={`rtab ${view === 'plan' ? 'on' : ''}`} onClick={() => setView('plan')} title={plan.sql}>{plan.actual ? <Timer /> : <ListTree />}{plan.actual ? t('실제 실행 계획') : t('실행 계획')}</button>}
            <span className="spacer" />
            {runs.length > 0 && !running && <span className="muted small">{t('{n}개 문장 · {time}', { n: new Set(runs.map((r) => r.sql)).size, time: formatMs(elapsed) })}</span>}
          </div>
          {view === 'plan' && plan ? (
            <div className="plan-view">
              <div className="plan-head">
                <code className="plan-sql ellipsis">{plan.sql.replace(/\s+/g, ' ').slice(0, 300)}</code>
                {features(d).actualPlan && (
                  <div className="seg">
                    <button type="button" className={!plan.actual ? 'on' : ''} disabled={running} title={t('실행하지 않고 DB가 짐작한 계획')} onClick={() => plan.actual && void showPlan(false, plan.sql)}>{t('예상')}</button>
                    <button type="button" className={plan.actual ? 'on' : ''} disabled={running} title={t('실행해서 잰 계획')} onClick={() => !plan.actual && void showPlan(true, plan.sql)}>{t('실제')}</button>
                  </div>
                )}
                {plan.actual && <button type="button" className="tbtn icon" disabled={running} title={t('다시 재기')} aria-label={t('다시 재기')} onClick={() => void showPlan(true, plan.sql)}><RefreshCw /></button>}
                {planNodes.length > 0 && (
                  <div className="seg">
                    <button type="button" className={!planAsText ? 'on' : ''} onClick={() => setPlanAsText(false)}>{t('그림')}</button>
                    <button type="button" className={planAsText ? 'on' : ''} onClick={() => setPlanAsText(true)}>{t('글')}</button>
                  </div>
                )}
              </div>
              {!!plan.result?.summary?.length && <div className="plan-summary">{plan.result.summary.map((x, i) => <span key={i}>{x}</span>)}</div>}
              {plan.error ? <pre className="log-error plan-error">{plan.error}</pre>
                : planNodes.length > 0 && !planAsText ? <PlanGraph roots={planNodes} />
                : plan.result?.text !== null && plan.result?.text !== undefined ? <pre className="plan-text">{plan.result.text || t('(계획이 비어 있어요)')}</pre>
                  : plan.result?.result ? <ResultView result={plan.result.result} name={conn.name} dialect={d} fetchAll={null} exportAll={null} /> : null}
            </div>
          ) : typeof view === 'string' && view.startsWith('pin:') && pinned.some((p) => `pin:${p.id}` === view) ? (
            (() => {
              const p = pinned.find((x) => `pin:${x.id}` === view)!
              return <ResultView key={view} result={p.result} name={conn.name} dialect={d} fetchAll={null} exportAll={null} label={p.label} onDash={addToDash(p.sql, p.label)} compareWith={namedResults().filter((x) => x.result !== p.result)} />
            })()
          ) : typeof view !== 'number' || !runs[view]?.result ? (
            <div className="run-log">
              {runs.length === 0 && !running && (
                <div className="log-empty">
                  <p>{tx('{run} 커서가 있는 문장(또는 고른 부분)을 실행하고, {script} 전체를 차례로 실행해요.', { run: <kbd>Ctrl+Enter</kbd>, script: <kbd>Alt+X</kbd> })}</p>
                  {!isOn && <p className="muted">{t('실행하면 자동으로 연결해요.')}</p>}
                </div>
              )}
              {runs.map((r, i) => (
                <div key={i} className={`log-item ${r.error ? 'fail' : 'ok'}`} onClick={() => r.result?.columns && setView(i)}>
                  {r.error ? <CircleAlert /> : <CircleCheck />}
                  <div className="log-body">
                    <code className="log-sql ellipsis">{r.sql.replace(/\s+/g, ' ').slice(0, 300)}</code>
                    {r.error ? <pre className="log-error">{r.error}</pre> : (
                      <span className="muted small">
                        {r.result?.columns ? t('{n}행 가져옴', { n: fmtNum(r.result.rows.length) }) : r.result?.affected !== null && r.result?.affected !== undefined ? t('{n}행 바뀜', { n: fmtNum(r.result.affected) }) : t('완료')}
                        {' · '}{formatMs(r.ms)}
                      </span>
                    )}
                  </div>
                </div>
              ))}
              {running && <div className="log-item running"><LoaderCircle className="spin" /><span className="muted">{t('실행 중…')}</span></div>}
            </div>
          ) : (
            <ResultView key={view} result={runs[view].result!} name={conn.name} dialect={d} fetchAll={fetchAllFor(view)} exportAll={exportAllFor(view)}
              label={resultLabel(view)}
              onDash={addToDash(runs[view].sql, dashTitle(runs[view].sql))}
              onTask={(options) => sqlTask({ connId: tab.connId, db: tab.db, schema: tab.schema, sql: runs[view as number].sql, name: dashTitle(runs[view as number].sql), options })}
              editing={conn.readOnly !== true && features(d).editRows && runs[view].result!.place !== undefined ? edits.editingFor(view, runs[view].sql, runs[view].result!) : undefined}
              onPin={() => {
                const r = runs[view as number]
                const id = ++pinSeq.current
                setPinned((x) => [...x, { id, label: t('고정 {n}', { n: id }), sql: r.sql, result: r.result! }])
              }}
              compareWith={namedResults().filter((x) => x.result !== runs[view as number].result)} />
          )}
        </div>
      </div>
    </div>
  )
}
