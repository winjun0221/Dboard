// Fake test data: pick a generator per column (name, email, number range, date, list, foreign key, ...), preview, then insert
// Generators are guessed from column type and name (shared/fakedata guessGen). Dialog, so no useWs: connections via props
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Dices, Eye, LoaderCircle, Square } from 'lucide-react'
import { GEN_KINDS, guessGen, type ColumnGen, type FakeSpec, type GenKind } from '../../../shared/fakedata'
import { dialectOf, isBin, type Cell, type ConnectionInfo, type TableRef } from '../../../shared/types'
import { api, errorText } from '../api'
import { Dialog, Field } from '../components/Dialog'
import { getLang } from '../../../shared/i18n'
import { fmtNum } from '../format'
import { useUi } from '../ui'
import { t, tk } from '../i18n'

const LABEL: Record<GenKind, string> = {
  skip: tk('건너뛰기 (기본값)'), null: tk('NULL'), sequence: tk('순번 (1, 2, 3…)'), int: tk('정수 범위'), decimal: tk('소수 범위'), bool: tk('참·거짓'),
  date: tk('날짜'), datetime: tk('날짜와 시각'), time: tk('시각'), uuid: 'UUID', json: 'JSON',
  name: tk('사람 이름'), firstName: tk('이름(성 빼고)'), email: tk('이메일'), phone: tk('전화번호'), city: tk('도시'), address: tk('주소'), company: tk('회사'),
  word: tk('낱말'), sentence: tk('문장'), list: tk('목록에서 고르기'), fixed: tk('고정 값'), fk: tk('참조 표의 값 (외래 키)'),
}

const show = (v: Cell) => (v === null ? 'NULL' : isBin(v) ? '0x' + v.bin : String(v))

export function FakeDataDialog({ conn, target, onClose, onDone }: { conn: ConnectionInfo; target: TableRef; onClose: () => void; onDone: () => void }) {
  const ui = useUi()
  const d = dialectOf(conn.driver)
  const [rows, setRows] = useState(100)
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 1_000_000))
  const [locale, setLocale] = useState<'ko' | 'en'>(getLang())
  const [cols, setCols] = useState<ColumnGen[] | null>(null)
  const [preview, setPreview] = useState<{ columns: string[]; rows: Cell[][] } | null>(null)
  const [busy, setBusy] = useState<'' | 'preview' | 'insert'>('')
  const [error, setError] = useState('')
  const [tabKey] = useState(() => `fake-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`)
  const design = useQuery({ queryKey: ['design', conn.id, target.db, target.schema, target.table], queryFn: () => api.tableDesign(conn.id, target) })
  const fks = useQuery({ queryKey: ['fks', conn.id, target.db, target.schema, target.table], queryFn: () => api.foreignKeys(conn.id, target) })
  const name = [target.schema, target.table].filter(Boolean).join('.')

  // Once design and foreign keys load, guess a generator per column
  useEffect(() => {
    if (!design.data || !fks.data || cols) return
    const dd = design.data
    const fkCols = new Set(fks.data.flatMap((f) => f.columns))
    const unique = new Set(dd.indexes.filter((ix) => ix.unique && ix.columns.length === 1).map((ix) => ix.columns[0]))
    setCols(dd.columns.map((c) => guessGen(d, c, { fk: fkCols.has(c.name), unique: unique.has(c.name), pk: dd.primaryKey.length === 1 && dd.primaryKey[0] === c.name })))
  }, [design.data, fks.data, cols, d])

  const set = (i: number, patch: Partial<ColumnGen>) => {
    setCols((x) => x && x.map((c, k) => (k === i ? { ...c, ...patch } : c)))
    setPreview(null)
  }
  const spec = (): FakeSpec => ({ rows, seed, locale, columns: cols ?? [] })
  const colInfo = (n: string) => design.data?.columns.find((c) => c.name === n)

  const runPreview = async () => {
    setBusy('preview')
    setError('')
    try {
      setPreview(await api.fakeData(conn.id, target, spec(), true, tabKey))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const insert = async () => {
    if (conn.production === true && !(await ui.confirm({ title: t('시험 데이터 만들기'), message: t('운영 DB예요. {name}에 시험 데이터 {n}행을 넣을까요?', { name, n: fmtNum(rows) }), confirm: t('넣기'), danger: true }))) return
    setBusy('insert')
    setError('')
    try {
      const r = await api.fakeData(conn.id, target, spec(), false, tabKey)
      ui.notify(t('시험 데이터 {n}행을 넣었어요: {name}', { n: fmtNum(r.inserted), name }), 'success')
      onDone()
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  return (
    <Dialog
      title={t('시험 데이터 만들기 — {name}', { name })}
      icon={Dices}
      width={920}
      className="fake-dialog"
      submitLabel={t('{n}행 넣기', { n: fmtNum(rows) })}
      disabled={!!busy || !cols || conn.readOnly === true}
      onClose={() => { if (!busy) onClose() }}
      onSubmit={insert}
      footer={
        <div className="fake-foot">
          <button type="button" className="btn" disabled={!!busy || !cols} onClick={() => void runPreview()}>{busy === 'preview' ? <LoaderCircle className="spin" /> : <Eye />}{t('미리 보기')}</button>
          {busy === 'insert' && <button type="button" className="btn" onClick={() => void api.cancelSql(tabKey)}><Square />{t('멈추기')}</button>}
        </div>
      }
    >
      <div className="fake-top">
        <Field label={t('행 수')}>
          <input type="number" min={1} max={1_000_000} value={rows} onChange={(e) => setRows(Math.max(1, Math.min(1_000_000, Number(e.target.value) || 1)))} style={{ width: 120 }} />
        </Field>
        <Field label={t('씨앗')} hint={t('같은 씨앗이면 같은 값이 나와요')}>
          <input type="number" value={seed} onChange={(e) => { setSeed(Math.max(0, Number(e.target.value) || 0)); setPreview(null) }} style={{ width: 120 }} />
        </Field>
        <Field label={t('글 언어')}>
          <select value={locale} onChange={(e) => { setLocale(e.target.value as 'ko' | 'en'); setPreview(null) }}>
            <option value="ko">{t('한국어')}</option>
            <option value="en">{t('영어')}</option>
          </select>
        </Field>
      </div>
      {conn.readOnly === true && <div className="banner warn inline">{t('읽기 전용 접속이라 넣을 수 없어요. 미리 보기만 돼요.')}</div>}
      {(design.error || fks.error) && <div className="banner error inline">{errorText(design.error ?? fks.error)}</div>}
      {!cols && !design.error && <p className="with-icon muted"><LoaderCircle className="spin" />{t('표 구조를 읽는 중…')}</p>}
      {cols && (
        <div className="fake-cols">
          <table className="info-table">
            <thead><tr><th>{t('열|column')}</th><th>{t('타입')}</th><th>{t('만들 값')}</th><th>{t('설정')}</th><th>{t('NULL %')}</th></tr></thead>
            <tbody>
              {cols.map((c, i) => {
                const info = colInfo(c.column)
                const locked = !!info && (info.generated || info.autoIncrement)
                return (
                  <tr key={c.column} className={c.kind === 'skip' ? 'skip' : ''}>
                    <td className="mono">{c.column}{c.unique && <span className="tag" title={t('겹치지 않게 번호를 붙여요')}>{t('고유')}</span>}</td>
                    <td className="mono muted">{info?.type}{info && !info.nullable ? ' !' : ''}</td>
                    <td>
                      <select value={c.kind} disabled={locked || !!busy} aria-label={t('{col} 만들 값', { col: c.column })} onChange={(e) => set(i, { kind: e.target.value as GenKind })}>
                        {GEN_KINDS.filter((k) => k !== 'fk' || fks.data?.some((f) => f.columns.includes(c.column))).map((k) => <option key={k} value={k}>{t(LABEL[k])}</option>)}
                      </select>
                    </td>
                    <td className="fake-opts">
                      {(c.kind === 'int' || c.kind === 'decimal' || c.kind === 'sequence') && (
                        <>
                          <input value={c.min} onChange={(e) => set(i, { min: e.target.value })} placeholder={c.kind === 'sequence' ? t('시작') : t('최소')} aria-label={t('최소')} />
                          {c.kind !== 'sequence' && <input value={c.max} onChange={(e) => set(i, { max: e.target.value })} placeholder={t('최대')} aria-label={t('최대')} />}
                          {c.kind === 'decimal' && <input type="number" min={0} max={10} value={c.scale} onChange={(e) => set(i, { scale: Number(e.target.value) || 0 })} title={t('소수 자리')} aria-label={t('소수 자리')} style={{ width: 52 }} />}
                        </>
                      )}
                      {(c.kind === 'date' || c.kind === 'datetime') && (
                        <>
                          <input type="date" value={c.min} onChange={(e) => set(i, { min: e.target.value })} aria-label={t('부터')} />
                          <input type="date" value={c.max} onChange={(e) => set(i, { max: e.target.value })} aria-label={t('까지')} />
                        </>
                      )}
                      {(c.kind === 'list' || c.kind === 'fixed') && <input className="wide" value={c.text} onChange={(e) => set(i, { text: e.target.value })} placeholder={c.kind === 'list' ? t('쉼표로 나눠 적기: a, b, c') : t('넣을 값')} aria-label={t('값')} />}
                      {c.kind === 'sequence' && <span className="muted small">{t('표의 가장 큰 값 다음부터')}</span>}
                    </td>
                    <td>
                      {info?.nullable && !c.unique && c.kind !== 'skip' && c.kind !== 'null' && c.kind !== 'sequence' ? (
                        <input type="number" min={0} max={100} value={c.nullPct} onChange={(e) => set(i, { nullPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })} aria-label={t('{col} NULL 비율', { col: c.column })} style={{ width: 60 }} />
                      ) : <span className="muted">—</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {error && <div className="banner error inline">{error}</div>}
      {preview && (
        <div className="fake-preview">
          <div className="section-label">{t('미리 보기 (처음 {n}행)', { n: preview.rows.length })}</div>
          <table className="info-table small">
            <thead><tr>{preview.columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>{preview.rows.map((r, k) => <tr key={k}>{r.map((v, j) => <td key={j} className="mono">{show(v)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
    </Dialog>
  )
}
