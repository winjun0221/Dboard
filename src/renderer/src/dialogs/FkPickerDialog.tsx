// Foreign key value picker: search rows of the referenced table (key plus a few readable text columns) and pick one.
// Opened from the grid cell menu, Alt+Down, or the dropdown in the edit cell. Dialog, so no useWs: connections via props
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link2, LoaderCircle, Search, X } from 'lucide-react'
import { likeCond, literal, quoteIdent } from '../../../shared/dialect'
import { isBin, type Cell, type ColumnInfo, type Dialect, type ForeignKeyInfo } from '../../../shared/types'
import { api, errorText } from '../api'
import { Dialog } from '../components/Dialog'
import { t } from '../i18n'

const LIMIT = 200
const TEXTY = /char|text|string|clob|name|varchar|nvarchar/i

export function labelColumns(cols: ColumnInfo[], keys: string[]): string[] {
  const rest = cols.filter((c) => !keys.includes(c.name))
  return [...rest.filter((c) => TEXTY.test(c.type)), ...rest.filter((c) => !TEXTY.test(c.type))].slice(0, 3).map((c) => c.name)
}

const show = (v: Cell) => (v === null ? 'NULL' : isBin(v) ? '0x' + v.bin : String(v))

export function FkPickerDialog({ connId, d, fk, current, onPick, onClose }: { connId: string; d: Dialect; fk: ForeignKeyInfo; current: Cell[]; onPick: (values: Cell[]) => void; onClose: () => void }) {
  const [text, setText] = useState('')
  const [search, setSearch] = useState('')
  const [hi, setHi] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const cols = useQuery({ queryKey: ['columns', connId, fk.ref.db, fk.ref.schema, fk.ref.table], queryFn: () => api.columns(connId, fk.ref) })
  const shown = useMemo(() => (cols.data ? [...fk.refColumns, ...labelColumns(cols.data, fk.refColumns)] : []), [cols.data, fk.refColumns])

  // Search 0.3s after typing stops
  useEffect(() => {
    const id = window.setTimeout(() => setSearch(text.trim()), 300)
    return () => window.clearTimeout(id)
  }, [text])

  const filter = useMemo(() => {
    if (!search) return ''
    const pat = literal(d, '%' + search.replace(/[\\%_]/g, (c) => '\\' + c) + '%')
    return shown.map((c) => likeCond(d, quoteIdent(d, c), pat)).join(' OR ')
  }, [search, shown, d])

  const rows = useQuery({
    queryKey: ['fk-pick', connId, fk.ref.db, fk.ref.schema, fk.ref.table, filter],
    queryFn: () => api.tableData(connId, fk.ref, { filter, order: fk.refColumns.map((c) => ({ column: c, desc: false })), offset: 0, limit: LIMIT }),
    enabled: shown.length > 0,
  })
  const idx = useMemo(() => shown.map((n) => rows.data?.columns.findIndex((c) => c.name === n) ?? -1), [shown, rows.data])
  const data = rows.data?.rows ?? []

  useEffect(() => setHi(0), [filter])
  useEffect(() => {
    list.current?.querySelector('.hi')?.scrollIntoView({ block: 'nearest' })
  }, [hi])

  const pick = (r: number) => {
    const row = data[r]
    if (!row) return
    onPick(fk.refColumns.map((_, i) => row[idx[i]] ?? null))
  }
  const isCurrent = (row: Cell[]) => fk.refColumns.every((_, i) => current[i] !== null && show(row[idx[i]] ?? null) === show(current[i]))

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(data.length - 1, h + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)) }
    else if (e.key === 'Enter') { e.preventDefault(); pick(hi) }
  }

  const refName = [fk.ref.schema, fk.ref.table].filter(Boolean).join('.')
  return (
    <Dialog title={t('값 고르기 — {table}', { table: refName })} icon={Link2} width={680} submitLabel={t('고르기')} disabled={!data.length} onClose={onClose} onSubmit={() => pick(hi)} className="fk-picker">
      <p className="muted small" style={{ margin: '0 0 8px' }}>{t('{cols} → {table}({refs})', { cols: fk.columns.join(', '), table: refName, refs: fk.refColumns.join(', ') })}</p>
      <label className="filter-box">
        <Search />
        <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder={t('키·이름으로 찾기')} spellCheck={false} data-autofocus aria-label={t('찾기')} />
        {text && <button type="button" className="icon-btn small" onClick={() => setText('')} aria-label={t('지우기')}><X /></button>}
      </label>
      {(cols.error || rows.error) && <div className="banner error inline">{errorText(cols.error ?? rows.error)}</div>}
      <div className="fk-list" ref={list} role="listbox" aria-label={t('참조하는 표의 행')}>
        <table className="info-table">
          <thead><tr>{shown.map((c) => <th key={c} className={fk.refColumns.includes(c) ? 'key' : ''}>{c}</th>)}</tr></thead>
          <tbody>
            {data.map((row, r) => (
              <tr key={r} role="option" aria-selected={r === hi} className={`${r === hi ? 'hi' : ''} ${isCurrent(row) ? 'current' : ''}`} onClick={() => setHi(r)} onDoubleClick={() => pick(r)}>
                {idx.map((i, k) => <td key={k} className={k < fk.refColumns.length ? 'mono key' : ''}>{i < 0 ? '' : show(row[i] ?? null)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        {(cols.isLoading || rows.isLoading) && <div className="center-fill"><LoaderCircle className="spin" /></div>}
        {rows.data && !data.length && <p className="muted small">{search ? t('찾는 행이 없어요') : t('참조하는 표가 비어 있어요')}</p>}
      </div>
      <p className="muted small">{rows.data?.hasMore ? t('앞 {n}행만 보여요. 더 좁혀 찾아 주세요.', { n: LIMIT }) : t('{n}행', { n: data.length })} · {t('두 번 누르거나 Enter로 골라요')}</p>
    </Dialog>
  )
}
