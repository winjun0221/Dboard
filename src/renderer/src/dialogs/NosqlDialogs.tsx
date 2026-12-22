// Redis/MongoDB dialogs: one value, a whole document, a new key, expiry. Dialogs, so no useWs: pass what is needed via props
import { useEffect, useRef, useState } from 'react'
import { ClipboardCopy, FileBraces, KeyRound, LoaderCircle, Pencil, Timer, TriangleAlert } from 'lucide-react'
import { REDIS_NEW_TYPES, type NosqlAction, type NosqlValue, type RedisNewType, type TableRef } from '../../../shared/types'
import { Check, Dialog, Field, Tabs } from '../components/Dialog'
import { SqlEditor, type SqlEditorHandle } from '../components/SqlEditor'
import { api, errorText } from '../api'
import { useUi } from '../ui'
import { t, tk } from '../i18n'

const Loading = () => <div className="center-fill small"><LoaderCircle className="spin small-icon" /></div>
const Production = () => <div className="banner error inline"><TriangleAlert />{t('운영 DB예요. 실행하기 전에 한 번 더 확인해 주세요.')}</div>

/** One field of a MongoDB document: plain text keeps the BSON type, a mongosh value can change it */
export function FieldDialog({ connId, target, id, field, kind, shown, textOk, pending, readOnly, onClose, onSubmit }: {
  connId: string
  target: TableRef
  id: string
  field: string
  kind: string
  shown: string
  /** The type can be typed as plain text */
  textOk: boolean
  pending?: NosqlValue
  readOnly: boolean
  onClose: () => void
  onSubmit: (v: NosqlValue) => void
}) {
  const [mode, setMode] = useState<'text' | 'literal'>(textOk && pending?.as !== 'literal' ? 'text' : 'literal')
  const [text, setText] = useState(pending?.as === 'text' ? pending.text : pending ? '' : shown)
  const [isNull, setIsNull] = useState(pending ? pending.as === 'null' : kind === 'null')
  const [literal, setLiteral] = useState<string | null>(pending?.as === 'literal' ? pending.text : null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (literal === null) api.nosqlValue(connId, target, id, field).then((v) => setLiteral(v.text), (e) => setError(errorText(e)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const ready = mode === 'text' || (literal !== null && literal.trim() !== '')
  return (
    <Dialog
      title={<>{field} <span className="muted small mono">{kind}</span></>}
      icon={Pencil}
      width={680}
      submitLabel={t('바꾸기')}
      disabled={!ready}
      onClose={onClose}
      onSubmit={readOnly ? undefined : () => onSubmit(isNull ? { as: 'null', text: '' } : mode === 'text' ? { as: 'text', text } : { as: 'literal', text: literal! })}
      footer={<button type="button" className="btn" disabled={isNull || !ready} onClick={() => void api.copyText(mode === 'text' ? text : literal!)}><ClipboardCopy />{t('복사')}</button>}
    >
      {textOk && <Tabs value={mode} onChange={setMode} tabs={[{ value: 'text', label: t('글') }, { value: 'literal', label: t('mongosh 값') }]} />}
      {mode === 'text' ? (
        <textarea className="value-text mono" value={isNull ? '' : text} disabled={isNull || readOnly} onChange={(e) => setText(e.target.value)} rows={12} spellCheck={false} />
      ) : error ? <div className="banner error inline">{error}</div> : literal === null ? <Loading /> : (
        <textarea className="value-text mono" value={isNull ? '' : literal} disabled={isNull || readOnly} onChange={(e) => setLiteral(e.target.value)} rows={12} spellCheck={false} />
      )}
      {!readOnly && <p className="muted small">{mode === 'text' ? (kind && kind !== 'null' ? t('값의 종류({kind})는 그대로 두고 저장해요.', { kind }) : t('다른 문서가 이 필드에 쓰는 종류로 저장해요.')) : t('쓴 그대로 저장해요. 예: Double(5), NumberLong("7"), ISODate("2026-01-02"), [1, 2], { a: 1 }')}</p>}
      {!readOnly && <Check checked={isNull} onChange={setIsNull}>NULL</Check>}
    </Dialog>
  )
}

/** A whole MongoDB document as mongosh text. id null = add; copyOf = start from another document */
export function DocDialog({ connId, target, id, copyOf, production, readOnly, onClose, onSaved }: {
  connId: string
  target: TableRef
  id: string | null
  copyOf?: string
  production: boolean
  readOnly: boolean
  onClose: () => void
  onSaved: (n: number) => void
}) {
  const ui = useUi()
  const editor = useRef<SqlEditorHandle>(null)
  const from = id ?? copyOf
  const [start, setStart] = useState<{ text: string; problem: string | null } | null>(from === undefined ? { text: '{\n  \n}', problem: null } : null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (from !== undefined) api.nosqlDoc(connId, target, from).then((d) => setStart({ text: id === null ? d.copy : d.text, problem: d.problem }), (e) => setError(errorText(e)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => { if (start) editor.current?.focus() }, [start])
  const locked = readOnly || !!start?.problem
  const close = async () => {
    const changed = !locked && start && editor.current && editor.current.text() !== start.text
    if (!changed || (await ui.confirm({ title: t('저장하지 않은 변경'), message: t('고친 내용을 버리고 닫을까요?'), confirm: t('버리기'), danger: true }))) onClose()
  }
  return (
    <Dialog
      title={id !== null ? (readOnly ? t('문서 보기') : t('문서 고치기')) : copyOf !== undefined ? t('문서 복제') : t('문서 추가')}
      icon={FileBraces}
      width={760}
      submitLabel={id !== null ? t('저장') : t('추가')}
      disabled={!start}
      onClose={() => void close()}
      onSubmit={locked ? undefined : async () => {
        try {
          onSaved(await api.nosqlSaveDoc(connId, target, id, editor.current!.text(), id !== null ? start!.text : ''))
        } catch (e) {
          ui.notify(errorText(e), 'error')
        }
      }}
      footer={<button type="button" className="btn" disabled={!start} onClick={() => void api.copyText(editor.current?.text() ?? '')}><ClipboardCopy />{t('복사')}</button>}
    >
      {!locked && <p className="muted small">{id !== null ? t('값의 종류까지 그대로 보여요. 저장하면 문서 전체를 바꿔요.') : t('_id를 쓰지 않으면 저절로 만들어요. [ { … }, { … } ]로 여러 개를 한꺼번에 넣을 수 있어요.')}</p>}
      {production && !locked && <Production />}
      {start?.problem && <div className="banner warn inline"><TriangleAlert />{start.problem}</div>}
      {error ? <div className="banner error inline">{error}</div> : !start ? <Loading /> : (
        <div className="preview-sql"><SqlEditor initial={start.text} driver="mongodb" fontSize={12.5} readOnly={locked} handle={editor} /></div>
      )}
    </Dialog>
  )
}

const UNITS = [['1', tk('초')], ['60', tk('분')], ['3600', tk('시간|unit')], ['86400', tk('일|unit')]] as const

/** onChange: null = never expires, NaN = not usable */
function Expiry({ onChange }: { onChange: (seconds: number | null) => void }) {
  const [amount, setAmount] = useState('')
  const [unit, setUnit] = useState('60')
  const set = (a: string, u: string) => {
    setAmount(a)
    setUnit(u)
    onChange(!a.trim() ? null : /^\d{1,9}$/.test(a.trim()) && Number(a) > 0 ? Number(a) * Number(u) : NaN)
  }
  return (
    <Field label={t('만료까지')} hint={t('비워 두면 만료되지 않아요.')}>
      <span className="expiry-row">
        <input value={amount} inputMode="numeric" onChange={(e) => set(e.target.value, unit)} />
        <select value={unit} onChange={(e) => set(amount, e.target.value)}>{UNITS.map(([v, label]) => <option key={v} value={v}>{t(label)}</option>)}</select>
      </span>
    </Field>
  )
}

export function ExpiryDialog({ name, onClose, onSubmit }: { name: string; onClose: () => void; onSubmit: (seconds: number | null) => void }) {
  const [seconds, setSeconds] = useState<number | null>(null)
  return (
    <Dialog title={t('만료 시간: {name}', { name })} icon={Timer} width={420} submitLabel={t('다음')} disabled={Number.isNaN(seconds)} onClose={onClose} onSubmit={() => onSubmit(seconds)}>
      <Expiry onChange={setSeconds} />
    </Dialog>
  )
}

const TYPE_LABEL: Record<RedisNewType, string> = { string: tk('문자열 (string)'), hash: tk('해시 (hash)'), list: tk('리스트 (list)'), set: tk('집합 (set)'), zset: tk('정렬 집합 (zset)'), stream: tk('스트림 (stream)'), 'ReJSON-RL': 'JSON' }

export function NewKeyDialog({ production, onClose, onSubmit }: {
  production: boolean
  onClose: () => void
  onSubmit: (name: string, action: Extract<NosqlAction, { kind: 'create' }>) => Promise<void>
}) {
  const [name, setName] = useState('')
  const [type, setType] = useState<RedisNewType>('string')
  const [field, setField] = useState('')
  const [value, setValue] = useState('')
  const [seconds, setSeconds] = useState<number | null>(null)
  const fieldLabel = type === 'hash' || type === 'stream' ? t('필드') : type === 'zset' ? t('원소') : null
  return (
    <Dialog title={t('새 키')} icon={KeyRound} width={520} submitLabel={t('만들기')} disabled={!name || (fieldLabel !== null && !field) || Number.isNaN(seconds)} onClose={onClose} onSubmit={() => onSubmit(name, { kind: 'create', type, field, value, seconds })}>
      {production && <Production />}
      <Field label={t('이름')}><input value={name} spellCheck={false} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label={t('종류')} hint={type === 'string' || type === 'ReJSON-RL' ? undefined : t('Redis는 빈 키를 둘 수 없어서 첫 값을 같이 넣어요.')}>
        <select value={type} onChange={(e) => setType(e.target.value as RedisNewType)}>{REDIS_NEW_TYPES.map((x) => <option key={x} value={x}>{t(TYPE_LABEL[x])}</option>)}</select>
      </Field>
      {fieldLabel && <Field label={fieldLabel}><input value={field} spellCheck={false} onChange={(e) => setField(e.target.value)} /></Field>}
      <Field label={type === 'zset' ? t('점수') : t('값')}>
        {type === 'zset' ? <input value={value} spellCheck={false} onChange={(e) => setValue(e.target.value)} /> : <textarea className="mono" rows={4} value={value} spellCheck={false} onChange={(e) => setValue(e.target.value)} />}
      </Field>
      <Expiry onChange={setSeconds} />
    </Dialog>
  )
}
