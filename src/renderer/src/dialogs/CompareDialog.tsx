// Schema compare: source (here) vs chosen target. Differences per object and SQL to make the target match; selected parts run on the target. Dialog, so no useWs
import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowRight, CircleAlert, CircleCheck, CircleMinus, CirclePlus, GitCompareArrows, LoaderCircle, Play, SquareTerminal, TriangleAlert } from 'lucide-react'
import { dialectOf, type CompareItem, type CompareResult, type ConnectionInfo } from '../../../shared/types'
import { asScript, kindRank } from '../../../shared/comparecode'
import { diffLines } from '../../../shared/linediff'
import { api, errorText } from '../api'
import { useUi } from '../ui'
import { t, tk } from '../i18n'
import { Check, Dialog } from '../components/Dialog'
import { SqlEditor } from '../components/SqlEditor'
import { KIND_ICON, KIND_LABEL } from '../components/objectKinds'
import { DdlDialog } from './DdlDialog'
import { TargetPicker, type Target } from './TargetPicker'

/** Tables, then views, routines, triggers (the result itself is in running order) */
const byKind = (items: CompareItem[]) => [...items].sort((a, b) => kindRank(a.kind) - kindRank(b.kind))

const STATUS = {
  same: { icon: CircleCheck, label: tk('같음') },
  changed: { icon: CircleAlert, label: tk('다름') },
  source: { icon: CirclePlus, label: tk('원본에만') },
  target: { icon: CircleMinus, label: tk('대상에만') },
} as const

function CodeDiff({ source, target }: { source: string; target: string }) {
  const lines = useMemo(() => diffLines(target, source), [source, target])
  return (
    <div className="code-diff">
      <div className="code-diff-head"><span className="del">− {t('대상')}</span><span className="add">+ {t('원본')}</span></div>
      <pre>{lines.map((l, i) => <div key={i} className={l.op === '-' ? 'del' : l.op === '+' ? 'add' : ''}><i>{l.op}</i>{l.text || ' '}</div>)}</pre>
    </div>
  )
}

export function CompareDialog({ conn, db, schema, connections, ensureConnected, openEditor, onClose }: {
  conn: ConnectionInfo
  db: string
  schema: string
  connections: ConnectionInfo[]
  ensureConnected: (id: string) => Promise<boolean>
  openEditor: (connId: string, db: string, schema: string, text: string) => void
  onClose: () => void
}) {
  const ui = useUi()
  const qc = useQueryClient()
  const d = dialectOf(conn.driver)
  const [target, setTarget] = useState<Target>({ connId: '', db: '', schema: '' })
  const [result, setResult] = useState<CompareResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [sel, setSel] = useState<string | null>(null)
  const [hideSame, setHideSame] = useState(true)
  const dst = connections.find((c) => c.id === target.connId)

  const compare = async () => {
    if (!target.connId) return
    setBusy(true)
    try {
      if (!(await ensureConnected(conn.id)) || !(await ensureConnected(target.connId))) return
      const r = await api.compareSchemas(conn.id, db, schema, target.connId, target.db, target.schema)
      setResult(r)
      setPicked(new Set(r.items.filter((x) => (x.status === 'source' || x.status === 'changed') && x.statements.length && !x.error).map((x) => x.key)))
      setSel(byKind(r.items).find((x) => x.status !== 'same')?.key ?? null)
    } catch (e) {
      ui.notify(errorText(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const chosen = (result?.items ?? []).filter((x) => picked.has(x.key) && x.statements.length)
  const statements = chosen.flatMap((x) => x.statements)
  const warnings = [...new Set(chosen.flatMap((x) => x.warnings))]
  const items = byKind(result?.items ?? []).filter((x) => !hideSame || x.status !== 'same')
  const cur = result?.items.find((x) => x.key === sel) ?? null
  const counts = (s: CompareItem['status']) => result?.items.filter((x) => x.status === s).length ?? 0

  const apply = () => {
    if (!dst || !statements.length) return
    ui.open((close) => (
      <DdlDialog title={t('대상에 실행: {name}', { name: dst.name })} driver={dst.driver} statements={statements} warnings={warnings} production={dst.production === true} onClose={close}
        onSubmit={async () => {
          try {
            await api.runDdl(dst.id, target.db, target.schema, statements)
          } catch (e) {
            ui.notify(errorText(e), 'error')
            return
          }
          close()
          ui.notify(t('대상을 원본처럼 바꿨어요 (문장 {n}개)', { n: statements.length }), 'success')
          void qc.invalidateQueries({ predicate: (q) => q.queryKey[1] === dst.id && q.queryKey[0] !== 'connections' })
          void compare()
        }} />
    ))
  }

  const toggle = (key: string, on: boolean) => setPicked((s) => {
    const n = new Set(s)
    if (on) n.add(key)
    else n.delete(key)
    return n
  })

  return (
    <Dialog title={t('스키마 비교')} icon={GitCompareArrows} width={1180} onClose={onClose} className="compare-dialog"
      footer={result && (
        <>
          <button type="button" className="btn" disabled={!statements.length || !dst} onClick={() => dst && openEditor(dst.id, target.db, target.schema, asScript(d, statements))}>
            <SquareTerminal />{t('SQL 편집기로 열기')}
          </button>
          <button type="button" className="btn primary" disabled={!statements.length || dst?.readOnly === true} onClick={apply}><Play />{t('대상에 실행… ({n}개)', { n: chosen.length })}</button>
        </>
      )}>
      <div className="compare-head">
        <div className="compare-side">
          <span className="muted small">{t('원본')}</span>
          <b>{conn.name}</b>
          <span className="muted">{[db, schema].filter(Boolean).join(' · ')}</span>
        </div>
        <ArrowRight className="compare-arrow" />
        <div className="compare-side grow">
          <span className="muted small">{t('대상 (원본처럼 바꿀 쪽)')}</span>
          <TargetPicker connections={connections} value={target} onChange={setTarget} ensureConnected={ensureConnected}
            allow={(c) => (dialectOf(c.driver) !== d ? t('다른 종류') : null)} />
        </div>
        <button type="button" className="btn primary" disabled={!target.connId || busy} onClick={() => void compare()}>{busy ? <LoaderCircle className="spin" /> : <GitCompareArrows />}{t('비교')}</button>
      </div>
      {result && (
        <>
          <div className="compare-summary">
            <span>{t('다름 {n}', { n: counts('changed') })}</span>
            <span>{t('원본에만 {n}', { n: counts('source') })}</span>
            <span>{t('대상에만 {n}', { n: counts('target') })}</span>
            <span className="muted">{t('같음 {n}', { n: counts('same') })}</span>
            <span className="spacer" />
            <Check checked={hideSame} onChange={setHideSame}>{t('같은 것 숨기기')}</Check>
          </div>
          <div className="compare-body">
            <div className="compare-list">
              {items.length === 0 && <p className="pad muted">{t('다른 점이 없어요')}</p>}
              {items.map((x) => {
                const S = STATUS[x.status]
                const Icon = KIND_ICON[x.kind]
                const can = x.statements.length > 0 && !x.error
                return (
                  <div key={x.key} className={`compare-row ${sel === x.key ? 'sel' : ''} st-${x.status} kind-${x.kind}`} title={t(KIND_LABEL[x.kind])} onClick={() => setSel(x.key)}>
                    <input type="checkbox" aria-label={t('고르기')} checked={picked.has(x.key)} disabled={!can} onClick={(e) => e.stopPropagation()} onChange={(e) => toggle(x.key, e.target.checked)} />
                    <S.icon className="st-icon" />
                    <Icon className="kind-icon" />
                    <span className="ellipsis name">{x.name}{x.detail && <span className="muted"> {x.kind === 'trigger' ? x.detail : `(${x.detail})`}</span>}</span>
                    <span className="muted small ellipsis">{x.error ? t('SQL을 만들지 못했어요') : can || x.status === 'same' ? t(S.label) : `${t(S.label)} · ${t('SQL 없음')}`}</span>
                  </div>
                )
              })}
            </div>
            <div className="compare-detail">
              {!cur && <p className="pad muted">{t('왼쪽에서 하나를 골라 주세요')}</p>}
              {cur && (
                <>
                  <h3>{cur.name} <span className="muted small">{t(KIND_LABEL[cur.kind])}</span></h3>
                  {cur.error && <div className="banner error inline"><TriangleAlert />{cur.error}</div>}
                  {cur.warnings.map((w) => <div key={w} className="banner warn inline"><TriangleAlert />{w}</div>)}
                  {cur.changes.length > 0 && <ul className="compare-changes">{cur.changes.map((c, i) => <li key={i}>{c}</li>)}</ul>}
                  {cur.status === 'target' && <p className="muted small">{t('대상에만 있어요. 고르면 대상에서 지워요.')}</p>}
                  {cur.code && cur.status !== 'source' && <CodeDiff {...cur.code} />}
                  {cur.statements.length > 0 && (
                    <div className="compare-sql">
                      <SqlEditor key={cur.key} initial={asScript(d, cur.statements)} driver={dst?.driver ?? conn.driver} fontSize={12.5} readOnly />
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </>
      )}
    </Dialog>
  )
}
