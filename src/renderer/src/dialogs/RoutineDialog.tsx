// Fill in the arguments of a procedure/function and run it in a new editor. Dialog, so no useWs: what it needs comes via props
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FileCode2, LoaderCircle, Play, TriangleAlert } from 'lucide-react'
import { argError, callSql, initialArg, takesValue, typeKind, type ArgValue, type RoutineInfo, type RoutineParam } from '../../../shared/routine'
import { isReadOnlyQuery, splitSql } from '../../../shared/sql'
import { dialectOf, type ConnectionInfo, type ExtraObject } from '../../../shared/types'
import { api, errorText } from '../api'
import { Check, Dialog, Field } from '../components/Dialog'
import { SqlEditor, type SqlEditorHandle } from '../components/SqlEditor'
import { t, tk } from '../i18n'

const ARGS_KEY = 'dboard.routineArgs'
const MAX_REMEMBERED = 100

type Remembered = [key: string, args: ArgValue[]][]

function remembered(): Remembered {
  try {
    const v = JSON.parse(localStorage.getItem(ARGS_KEY) ?? '[]') as unknown
    return Array.isArray(v) ? (v as Remembered) : []
  } catch {
    return []
  }
}

function remember(key: string, args: ArgValue[]) {
  try {
    localStorage.setItem(ARGS_KEY, JSON.stringify([[key, args], ...remembered().filter((x) => x[0] !== key)].slice(0, MAX_REMEMBERED)))
  } catch {
    // Not remembered; running still works
  }
}

const AS_LABEL: Record<ArgValue['as'], string> = { value: tk('값'), null: tk('NULL'), default: tk('기본값|parameter'), expr: tk('SQL 식') }
const MODE_LABEL = { in: 'IN', out: 'OUT', inout: 'IN/OUT' }

const signature = (r: RoutineInfo) => `${r.pkg ? r.pkg + '.' : ''}${r.name}(${r.params.map((p) => [p.name, p.type].filter(Boolean).join(' ')).join(', ')})`

export function RoutineDialog({ conn, db, schema, x, onClose, onOpen }: {
  conn: ConnectionInfo
  db: string
  schema: string
  x: ExtraObject
  onClose: () => void
  onOpen: (sql: string, title: string, run: boolean) => void
}) {
  const d = dialectOf(conn.driver)
  const info = useQuery({ queryKey: ['routine', conn.id, db, schema, x.kind, x.id], queryFn: () => api.routineInfo(conn.id, db, schema, x.kind, x.id), staleTime: 0, gcTime: 0, retry: false })
  const [pick, setPick] = useState(0)
  const [args, setArgs] = useState<ArgValue[]>([])
  const [block, setBlock] = useState(false)
  const editor = useRef<SqlEditorHandle>(null)
  const r = info.data?.[pick]
  const key = r ? [conn.id, db, schema, r.kind, signature(r)].join('|') : ''

  useEffect(() => {
    if (!r) return
    const last = remembered().find((m) => m[0] === key)?.[1]
    setArgs(r.params.map((p, i) => {
      const v = last?.[i]
      return v && typeof v.text === 'string' && v.as in AS_LABEL && (v.as !== 'default' || p.optional) ? { as: v.as, text: v.text } : initialArg(d, p)
    }))
  }, [key, r, d])

  const ready = !!r && args.length === r.params.length
  const errors = ready ? r.params.map((p, i) => argError(d, p, args[i])) : []
  const canBlock = d === 'oracle' && r?.kind === 'function' && !r.rows
  const built = useMemo((): { sql: string; error: string } => {
    if (!ready || errors.some(Boolean)) return { sql: '', error: '' }
    try {
      return { sql: callSql(d, { db, schema }, r, args, { block: canBlock && block }), error: '' }
    } catch (e) {
      return { sql: '', error: errorText(e) }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, d, db, schema, r, args, block, canBlock, errors.join('\n')])
  const { sql } = built
  useEffect(() => editor.current?.setText(sql), [sql])

  const blocked = conn.readOnly === true && !!sql && !splitSql(sql, d).every((s) => isReadOnlyQuery(s.text, d))
  const set = (i: number, patch: Partial<ArgValue>) => setArgs((list) => list.map((v, k) => (k === i ? { ...v, ...patch } : v)))
  const open = (run: boolean) => {
    if (!sql || !r) return
    remember(key, args)
    onOpen(sql, r.name, run)
  }

  const input = (p: RoutineParam, i: number) => {
    const v = args[i]
    const label = t('{name} 값', { name: p.name || String(i + 1) })
    if (v.as === 'null') return <span className="muted">NULL</span>
    if (v.as === 'default') return <span className="mono muted">{p.default || t('(이 DB는 기본값을 알려 주지 않아요)')}</span>
    if (v.as === 'value' && typeKind(d, p.type) === 'bool') {
      return (
        <select value={v.text} aria-label={label} onChange={(e) => set(i, { text: e.target.value })}>
          <option value="">{t('고르기')}</option>
          <option value="true">{t('참')}</option>
          <option value="false">{t('거짓')}</option>
        </select>
      )
    }
    const kind = typeKind(d, p.type)
    const hint = v.as === 'expr' ? (p.tableType ? "SELECT 1, 'a'" : p.variadic ? 'ARRAY[1, 2]' : '1 + 2') : kind === 'date' ? '2026-01-31' : kind === 'datetime' || kind === 'tz' ? '2026-01-31 09:00:00' : kind === 'time' ? '09:00:00' : ''
    return <input className={v.as === 'expr' ? 'mono' : ''} value={v.text} spellCheck={false} placeholder={hint} aria-label={label} onChange={(e) => set(i, { text: e.target.value })} />
  }

  return (
    <Dialog
      title={t('실행: {name}', { name: r ? (r.pkg ? r.pkg + '.' : '') + r.name : x.name })}
      icon={Play}
      width={820}
      className="routine-dialog"
      submitLabel={t('실행')}
      disabled={!sql || blocked}
      onClose={onClose}
      onSubmit={() => open(true)}
      footer={<button type="button" className="btn" disabled={!sql} onClick={() => open(false)}><FileCode2 />{t('편집기에서 열기')}</button>}
    >
      {info.isPending && <p className="with-icon muted"><LoaderCircle className="spin" />{t('인자를 읽는 중…')}</p>}
      {info.error && <div className="banner error inline"><TriangleAlert />{errorText(info.error)}</div>}
      {info.data && info.data.length > 1 && (
        <Field label={x.kind === 'package' ? t('실행할 프로시저·함수') : t('모양')}>
          <select value={pick} onChange={(e) => { setPick(Number(e.target.value)); setArgs([]) }}>
            {info.data.map((m, i) => <option key={i} value={i}>{signature(m)}</option>)}
          </select>
        </Field>
      )}
      {ready && (
        <>
          {r.params.length === 0 ? <p className="muted">{t('넣을 인자가 없어요. 바로 실행하면 돼요.')}</p> : (
            <div className="routine-args">
              <table className="info-table">
                <thead><tr><th>{t('인자')}</th><th>{t('타입')}</th><th /><th>{t('넣을 것')}</th><th>{t('값')}</th></tr></thead>
                <tbody>
                  {r.params.map((p, i) => (
                    <tr key={i}>
                      <td className="mono">{p.name || `$${i + 1}`}</td>
                      <td className="mono muted">{p.type || '—'}</td>
                      <td><span className={`arg-mode ${p.mode}`}>{MODE_LABEL[p.mode]}</span></td>
                      {takesValue(p) ? (
                        <>
                          <td>
                            <select value={args[i].as} aria-label={t('{name} 넣을 것', { name: p.name || String(i + 1) })} onChange={(e) => set(i, { as: e.target.value as ArgValue['as'] })}>
                              {!p.tableType && !p.opaque && <option value="value">{t(AS_LABEL.value)}</option>}
                              {!p.tableType && <option value="null">{t(AS_LABEL.null)}</option>}
                              {p.optional && <option value="default">{t(AS_LABEL.default)}</option>}
                              <option value="expr">{p.tableType ? t('넣을 행 (SELECT 문)') : t(AS_LABEL.expr)}</option>
                            </select>
                          </td>
                          <td className="arg-value">{input(p, i)}{errors[i] && <span className={`small ${args[i].text ? 'error-text' : 'muted'}`}>{errors[i]}</span>}</td>
                        </>
                      ) : <td colSpan={2} className="muted small">{p.opaque ? t('결과로 보여 줄 수 없는 타입이에요') : t('실행한 뒤 결과로 보여요')}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {r.returns && <p className="muted small">{t('돌려주는 값: {type}', { type: r.returns })}</p>}
          {canBlock && <Check checked={block} onChange={setBlock}>{t('PL/SQL 블록으로 실행 (데이터를 바꾸는 함수는 SELECT로 부를 수 없어요)')}</Check>}
          {built.error && <div className="banner error inline"><TriangleAlert />{built.error}</div>}
          {blocked && <div className="banner warn inline"><TriangleAlert />{t('읽기 전용 접속이라 실행할 수 없어요')}</div>}
          <div className="section-label">{t('실행할 SQL')}</div>
          <div className="preview-sql"><SqlEditor initial={sql} driver={conn.driver} fontSize={12.5} readOnly handle={editor} /></div>
        </>
      )}
    </Dialog>
  )
}
