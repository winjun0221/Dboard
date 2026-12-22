// Files for Redis and MongoDB: load documents, rows or keys, and save many Redis keys. Dialogs, so no useWs
import { useEffect, useState } from 'react'
import { Download, FileUp, FolderOpen, ListChecks, LoaderCircle, ShieldAlert } from 'lucide-react'
import { IMPORT_KINDS } from '../../../shared/nosql'
import type { ConnectionInfo, CsvReadOptions, NosqlFields, NosqlFile, NosqlImport, SameKey, TableRef } from '../../../shared/types'
import { api, errorText } from '../api'
import { Check, Dialog, Field, Tabs } from '../components/Dialog'
import { fmtNum } from '../format'
import { t, tk } from '../i18n'
import { useUi } from '../ui'
import { ReadOptions } from './ImportDialog'

const KIND_LABEL: Record<string, string> = { json: tk('json (안쪽 문서·배열)') }

/** Redis: into a DB; MongoDB: into a collection, a new one when target.table is empty */
export function NosqlImportDialog({ conn, target, onClose, onDone }: { conn: ConnectionInfo; target: TableRef; onClose: () => void; onDone: (ref: TableRef, ok: boolean) => void }) {
  const ui = useUi()
  const mongo = conn.driver === 'mongodb'
  const [path, setPath] = useState<string | null>(null)
  const [read, setRead] = useState<CsvReadOptions>({ delimiter: 'auto', header: true, encoding: 'auto', sheet: 0 })
  const [pv, setPv] = useState<NosqlFile | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState(target.table)
  const [fields, setFields] = useState<NosqlFields>([])
  const [same, setSame] = useState<SameKey>(mongo ? 'stop' : 'skip')
  const [skipEmpty, setSkipEmpty] = useState(true)
  const [keys, setKeys] = useState<NosqlImport['keys']>({ as: 'hash', key: 0, value: 1, prefix: '' })

  const pick = async () => {
    const f = await api.pickCsv()
    if (!f) return
    setPath(f)
    if (mongo && !target.table) setName((n) => n || f.replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, ''))
  }
  useEffect(() => {
    void pick()
    // Pick a file as soon as the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!path) return
    let stop = false
    setBusy(true)
    setError(null)
    api.nosqlFile(conn.id, target, path, read).then((p) => {
      if (stop) return
      setPv(p)
      setFields(p.headers.map((h, i) => ({ name: h, kind: p.kinds[i] ?? 'string' })))
      const id = p.headers.findIndex((h) => /^(key|id|_id)$/i.test(h.trim()))
      setKeys((k) => ({ ...k, key: Math.max(0, id), value: id === 1 ? 0 : 1 }))
    }).catch((e) => {
      if (stop) return
      setPv(null)
      setError(errorText(e))
    }).finally(() => !stop && setBusy(false))
    return () => {
      stop = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, read])

  const rows = pv?.shape === 'rows'
  const setField = (i: number, p: { name?: string; kind?: string } | null) => setFields(fields.map((f, k) => (k !== i ? f : p === null ? null : { name: f?.name ?? pv?.headers[k] ?? '', kind: f?.kind ?? 'string', ...p })))
  const used = !rows || (!mongo && keys.as === 'string') || fields.some((f) => f?.name.trim())
  const submit = async () => {
    if (!path || !pv) return
    const ref = { ...target, table: name.trim() }
    try {
      const r = await api.nosqlImport(conn.id, ref, path, { read: { ...read, delimiter: pv.format === 'csv' ? pv.delimiter : ',', encoding: pv.encoding }, same, skipEmpty, keys, fields })
      ui.notify((mongo ? t('문서 {n}개를 넣었어요', { n: fmtNum(r.done) }) : t('키 {n}개를 넣었어요', { n: fmtNum(r.done) })) + (r.skipped ? ' · ' + t('{n}개는 건너뛰었어요', { n: fmtNum(r.skipped) }) : ''), 'success')
    } catch (e) {
      ui.notify(errorText(e), 'error')
      // Some may have been written before it stopped
      return onDone(ref, false)
    }
    onClose()
    onDone(ref, true)
  }

  const headerName = (i: number) => pv?.headers[i] || t('열 {n}', { n: i + 1 })
  const columnPick = (value: number, set: (n: number) => void) => (
    <select value={value} onChange={(e) => set(Number(e.target.value))}>{pv?.headers.map((_, i) => <option key={i} value={i}>{headerName(i)}</option>)}</select>
  )
  return (
    <Dialog title={mongo ? (target.table ? t('{name}에 가져오기 (JSON·CSV·엑셀)', { name: target.table }) : t('파일에서 새 컬렉션 만들기')) : t('{name}에 키 가져오기', { name: target.db })} icon={FileUp} width={780}
      submitLabel={pv ? (mongo ? t('문서 {n}개 넣기', { n: fmtNum(pv.total) }) : t('키 {n}개 넣기', { n: fmtNum(pv.total) })) : t('넣기')}
      disabled={!pv || busy || !pv.total || !used || (mongo && !name.trim())} onClose={onClose} onSubmit={submit}>
      {conn.production === true && <div className="banner error inline"><ShieldAlert />{t('운영 DB예요. 실행하기 전에 한 번 더 확인해 주세요.')}</div>}
      <div className="row-input">
        <input readOnly value={path ?? ''} placeholder={t('JSON·CSV·엑셀(xlsx) 파일을 고르세요')} className="mono" />
        <button type="button" className="btn" onClick={() => void pick()}><FolderOpen />{t('파일 고르기')}</button>
      </div>
      {error && <div className="banner error inline">{error}</div>}
      {mongo && !target.table && <Field label={t('컬렉션 이름')}><input value={name} maxLength={255} onChange={(e) => setName(e.target.value)} /></Field>}
      {rows && <ReadOptions value={read} onChange={setRead} pv={pv}><Check checked={skipEmpty} onChange={setSkipEmpty}>{t('빈칸이면 필드를 만들지 않기')}</Check></ReadOptions>}
      {!mongo && rows && (
        <>
          <Tabs value={keys.as} onChange={(as) => setKeys({ ...keys, as })} tabs={[{ value: 'hash', label: t('한 행을 해시 하나로') }, { value: 'string', label: t('한 행을 문자열 하나로') }]} />
          <div className="three top">
            <Field label={t('키 앞에 붙일 글')}><input value={keys.prefix} className="mono" placeholder="user:" onChange={(e) => setKeys({ ...keys, prefix: e.target.value })} /></Field>
            <Field label={t('키로 쓸 열')}>{columnPick(keys.key, (key) => setKeys({ ...keys, key }))}</Field>
            {keys.as === 'string' && <Field label={t('값으로 쓸 열')}>{columnPick(keys.value, (value) => setKeys({ ...keys, value }))}</Field>}
          </div>
          {!!pv?.rows.length && <p className="muted small mono ellipsis">{keys.prefix + (pv.rows[0][keys.key] ?? '')}</p>}
        </>
      )}
      {busy && <div className="center-fill small"><LoaderCircle className="spin" /></div>}
      {pv && !busy && !rows && (
        <div className="import-map">
          <ul className="nosql-sample mono">{pv.sample.map((s, i) => <li key={i} className="ellipsis">{s}</li>)}</ul>
          <p className="muted small">{t('모두 {n}개', { n: fmtNum(pv.total) })}</p>
        </div>
      )}
      {pv && !busy && rows && (mongo || keys.as === 'hash') && (
        <div className="import-map">
          <table>
            <thead>
              <tr>
                <th>{t('파일 열')}</th>
                <th>{t('필드 이름')}</th>
                {mongo && <th>{t('종류')}</th>}
                <th>{t('처음 값들')}</th>
              </tr>
            </thead>
            <tbody>
              {pv.headers.map((_, i) => (
                <tr key={i} className={fields[i]?.name.trim() ? '' : 'skip'}>
                  <td><Check checked={!!fields[i]} onChange={(v) => setField(i, v ? {} : null)}><span className="mono">{headerName(i)}</span></Check></td>
                  <td><input value={fields[i]?.name ?? ''} disabled={!fields[i]} aria-label={t('{name} 필드 이름', { name: headerName(i) })} className="mono" onChange={(e) => setField(i, { name: e.target.value })} /></td>
                  {mongo && <td><select value={fields[i]?.kind ?? 'string'} disabled={!fields[i]} aria-label={t('{name} 종류', { name: headerName(i) })} onChange={(e) => setField(i, { kind: e.target.value })}>{IMPORT_KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k] ? t(KIND_LABEL[k]) : k}</option>)}</select></td>}
                  <td className="mono muted ellipsis">{pv.rows.slice(0, 3).map((r) => r[i] ?? '').join(' | ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {mongo && <p className="muted small">{t('필드 이름에 점을 쓰면 안쪽 문서에 넣어요 (예: address.city).')}</p>}
        </div>
      )}
      {pv && (
        <Field label={mongo ? t('_id가 같은 문서가 이미 있으면') : t('같은 키가 이미 있으면')} hint={t('되돌리기가 없는 DB라, 중간에 멈추면 그 앞까지 넣은 것은 남아요.')}>
          <select value={same} onChange={(e) => setSame(e.target.value as SameKey)}>
            <option value="stop">{t('거기서 멈추기')}</option>
            <option value="skip">{t('건너뛰기')}</option>
            <option value="replace">{t('파일의 것으로 바꾸기')}</option>
          </select>
        </Field>
      )}
    </Dialog>
  )
}

/** Redis: keys matching a pattern to a file that can be loaded again */
export function KeysExportDialog({ db, onClose, onSubmit, onSaveTask }: { db: string; onClose: () => void; onSubmit: (pattern: string) => Promise<void>; onSaveTask: (pattern: string) => void }) {
  const [pattern, setPattern] = useState('')
  return (
    <Dialog title={t('{name}의 키 내보내기 (JSON)', { name: db })} icon={Download} width={520} submitLabel={t('저장할 곳 고르기…')} onClose={onClose} onSubmit={() => onSubmit(pattern.trim())}
      footer={<button type="button" className="btn" onClick={() => onSaveTask(pattern.trim())}><ListChecks />{t('작업으로 저장')}</button>}>
      <Field label={t('키 이름 모양')} hint={t('*는 아무 글자나 여러 개, ?는 한 글자예요. 비워 두면 모든 키를 내보내요.')}><input value={pattern} className="mono" spellCheck={false} placeholder="user:*" onChange={(e) => setPattern(e.target.value)} /></Field>
      <p className="muted small">{t('종류·값·남은 만료 시간까지 적어서, "키 가져오기"로 다른 서버에 그대로 넣을 수 있어요. 스트림의 소비자 그룹은 빠져요.')}</p>
    </Dialog>
  )
}
