import { useEffect, useMemo, useRef, useState } from 'react'
import { FilePlus2, TriangleAlert } from 'lucide-react'
import { NEW_LABEL, newKinds, newObjectSql, triggerTimings, type NewKind, type TriggerEvent, type TriggerTiming } from '../../../shared/newobject'
import { dialectOf, type ConnectionInfo } from '../../../shared/types'
import { errorText, useColumns, useExtras, useObjects } from '../api'
import { Dialog, Field } from '../components/Dialog'
import { SqlEditor, type SqlEditorHandle } from '../components/SqlEditor'
import { t } from '../i18n'

export function NewObjectDialog({ conn, db, schema, kind: first, table: base, onClose, onOpen }: {
  conn: ConnectionInfo
  db: string
  schema: string
  kind?: NewKind
  table?: string
  onClose: () => void
  onOpen: (sql: string, title: string) => void
}) {
  const d = dialectOf(conn.driver)
  const kinds = newKinds(conn.driver)
  const [kind, setKind] = useState<NewKind>(first ?? kinds[0])
  const [name, setName] = useState('')
  const [table, setTable] = useState(base ?? '')
  const [timing, setTiming] = useState<TriggerTiming>(d === 'mssql' ? 'AFTER' : 'BEFORE')
  const [event, setEvent] = useState<TriggerEvent>('INSERT')
  const objects = useObjects(conn.id, db, schema, true)
  const extras = useExtras(conn.id, db, schema, true)
  const isView = kind === 'view' || kind === 'mview'
  const usesTable = isView || kind === 'trigger'
  const sources = (objects.data ?? []).filter((o) => isView || o.kind === 'table')
  const columns = useColumns(conn.id, { db, schema, table }, usesTable && !!table)

  const typed = name.trim()
  const same = (x: string) => x.toLowerCase() === typed.toLowerCase()
  const taken = !!typed && (isView ? (objects.data ?? []).some((o) => same(o.name)) : (extras.data ?? []).some((x) => x.kind === kind && same(x.name)))
  const ready = kind !== 'trigger' || !!table
  const sql = useMemo(
    () => (ready ? newObjectSql(d, { kind, name: typed || `new_${kind === 'mview' ? 'view' : kind}`, schema, table: usesTable ? table : '', columns: (columns.data ?? []).map((c) => c.name), timing, event }) : ''),
    [d, kind, typed, schema, table, usesTable, columns.data, timing, event, ready],
  )
  const editor = useRef<SqlEditorHandle>(null)
  useEffect(() => editor.current?.setText(sql), [sql])

  return (
    <Dialog
      title={t('새 개체 만들기')}
      icon={FilePlus2}
      width={720}
      className="new-object"
      submitLabel={t('편집기에서 열기')}
      disabled={!typed || !ready || !!(table && columns.isPending)}
      onClose={onClose}
      onSubmit={() => onOpen(sql, typed)}
    >
      <div className="fields">
        <Field label={t('종류')}>
          <select value={kind} aria-label={t('종류')} onChange={(e) => setKind(e.target.value as NewKind)}>
            {kinds.map((k) => <option key={k} value={k}>{t(NEW_LABEL[k])}</option>)}
          </select>
        </Field>
        <Field label={t('이름')}>
          <input data-autofocus value={name} spellCheck={false} aria-label={t('이름')} onChange={(e) => setName(e.target.value)} />
        </Field>
      </div>
      {usesTable && (
        <div className={`fields ${kind}`}>
          <Field label={isView ? t('바탕이 될 표 (골라도 되고 안 골라도 돼요)') : t('트리거를 걸 표')}>
            <select value={table} aria-label={t('표')} onChange={(e) => setTable(e.target.value)}>
              <option value="">{isView ? t('(고르지 않음)') : t('(표 고르기)')}</option>
              {table && !sources.some((o) => o.name === table) && <option value={table}>{table}</option>}
              {sources.map((o) => <option key={o.name} value={o.name}>{o.name}</option>)}
            </select>
          </Field>
          {kind === 'trigger' && (
            <>
              <Field label={t('언제')}>
                <select value={timing} aria-label={t('언제')} onChange={(e) => setTiming(e.target.value as TriggerTiming)}>
                  {triggerTimings(d).map((x) => <option key={x}>{x}</option>)}
                </select>
              </Field>
              <Field label={t('무엇을 할 때')}>
                <select value={event} aria-label={t('무엇을 할 때')} onChange={(e) => setEvent(e.target.value as TriggerEvent)}>
                  <option>INSERT</option><option>UPDATE</option><option>DELETE</option>
                </select>
              </Field>
            </>
          )}
        </div>
      )}
      {taken && <div className="banner warn inline"><TriangleAlert />{t('같은 이름이 이미 있어요. 그대로 실행하면 오류가 나요.')}</div>}
      {columns.error && <div className="banner error inline"><TriangleAlert />{errorText(columns.error)}</div>}
      <div className="section-label">{t('기본 틀')}</div>
      <div className="preview-sql"><SqlEditor initial={sql} driver={conn.driver} fontSize={12.5} readOnly handle={editor} /></div>
      <p className="muted small">{t('편집기에서 내용을 채운 다음 Alt+X로 전체를 실행하면 만들어져요.')}</p>
    </Dialog>
  )
}
