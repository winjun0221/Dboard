// Result compare: match this result against another (other result of the same editor, or a pinned one) by key columns and show differences
import { useMemo, useState } from 'react'
import { GitCompareArrows } from 'lucide-react'
import { diffResults, guessKey, type RowDiff } from '../../../shared/rowdiff'
import { isBin, type Cell, type StatementResult } from '../../../shared/types'
import { Check, Dialog, Field, Tabs } from '../components/Dialog'
import { fmtNum } from '../format'
import { t } from '../i18n'

export interface NamedResult {
  label: string
  result: StatementResult
}

const show = (v: Cell | undefined) => (v === undefined ? '' : v === null ? 'NULL' : isBin(v) ? '0x' + v.bin.toUpperCase() : String(v))
const LIMIT = 1000

export function ResultDiffDialog({ left, others, onClose }: { left: NamedResult; others: NamedResult[]; onClose: () => void }) {
  const [pick, setPick] = useState(0)
  const right = others[pick]
  const a = { columns: left.result.columns ?? [], rows: left.result.rows }
  const b = { columns: right.result.columns ?? [], rows: right.result.rows }
  const [key, setKey] = useState<string[] | null>(null)
  const keys = key ?? guessKey(a, b)
  const keySig = keys.join('\u0001')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const diff = useMemo(() => diffResults(a, b, keys), [left.result, right.result, keySig])
  const [view, setView] = useState<RowDiff['kind'] | 'all'>('all')
  const rows = diff.rows.filter((r) => (view === 'all' ? r.kind !== 'same' : r.kind === view))
  const common = (a.columns.length ? a.columns : []).filter((c) => b.columns.some((x) => x.name.toLowerCase() === c.name.toLowerCase()))

  return (
    <Dialog title={t('결과 비교')} icon={GitCompareArrows} width={1000} onClose={onClose} className="rdiff-dialog">
      <div className="rdiff-head">
        <Field label={t('왼쪽')}><span className="mono">{left.label} · {t('{n}행', { n: fmtNum(left.result.rows.length) })}</span></Field>
        <Field label={t('오른쪽')}>
          <select value={pick} onChange={(e) => { setPick(Number(e.target.value)); setKey(null) }} aria-label={t('비교할 결과')}>
            {others.map((o, i) => <option key={i} value={i}>{o.label} · {t('{n}행', { n: fmtNum(o.result.rows.length) })}</option>)}
          </select>
        </Field>
      </div>
      <Field label={t('행을 맞출 열')} hint={keys.length ? t('고른 열의 값이 같으면 같은 행으로 봐요.') : t('고르지 않으면 행 순서대로 맞대요.')}>
        <div className="rdiff-keys">
          {common.map((c) => (
            <Check key={c.name} checked={keys.some((k) => k.toLowerCase() === c.name.toLowerCase())} onChange={(v) => setKey(v ? [...keys, c.name] : keys.filter((k) => k.toLowerCase() !== c.name.toLowerCase()))}>
              <span className="mono">{c.name}</span>
            </Check>
          ))}
        </div>
      </Field>
      <div className="rdiff-summary" aria-label={t('비교 결과')}>
        <span className="chip same">{t('같음 {n}', { n: fmtNum(diff.counts.same) })}</span>
        <span className="chip upd">{t('다름 {n}', { n: fmtNum(diff.counts.changed) })}</span>
        <span className="chip ins">{t('왼쪽에만 {n}', { n: fmtNum(diff.counts.left) })}</span>
        <span className="chip del">{t('오른쪽에만 {n}', { n: fmtNum(diff.counts.right) })}</span>
        {(diff.onlyLeft.length > 0 || diff.onlyRight.length > 0) && <span className="muted small">{t('비교하지 않은 열: {cols}', { cols: [...diff.onlyLeft, ...diff.onlyRight].join(', ') })}</span>}
      </div>
      <Tabs value={view} onChange={setView} tabs={[
        { value: 'all', label: t('차이 전부') },
        { value: 'changed', label: t('다름') },
        { value: 'left', label: t('왼쪽에만') },
        { value: 'right', label: t('오른쪽에만') },
      ]} />
      <div className="rdiff-rows">
        <table className="info-table">
          <thead><tr><th />{diff.columns.map((c, i) => <th key={c} className={i < diff.keyCount ? 'key' : ''}>{c}</th>)}</tr></thead>
          <tbody>
            {rows.slice(0, LIMIT).map((r, k) => {
              const vals = r.a ?? r.b!
              return (
                <tr key={k} className={r.kind}>
                  <td className="muted small nowrap">{r.kind === 'left' ? t('왼쪽') : r.kind === 'right' ? t('오른쪽') : t('다름')}</td>
                  {vals.map((v, i) => (
                    <td key={i} className={`mono ${i < diff.keyCount ? 'key' : ''} ${r.changed.includes(i) ? 'changed' : ''}`}>
                      {show(v)}
                      {r.changed.includes(i) && <div className="was">{show(r.b?.[i])}</div>}
                    </td>
                  ))}
                </tr>
              )
            })}
            {rows.length === 0 && <tr><td colSpan={diff.columns.length + 1} className="muted">{t('차이가 없어요')}</td></tr>}
          </tbody>
        </table>
      </div>
      {rows.length > LIMIT && <p className="muted small">{t('앞 {n}행만 보여요 (전체 {total}행)', { n: LIMIT, total: fmtNum(rows.length) })}</p>}
    </Dialog>
  )
}
