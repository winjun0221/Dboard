// SQL as a saved task: what to run and where, an optional result file, and the schedule
import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { FolderOpen, ListChecks, ShieldAlert, TriangleAlert } from 'lucide-react'
import { features } from '../../../shared/features'
import { NO_SCHEDULE, type TaskSchedule } from '../../../shared/schedule'
import { findParams, isDangerous, isReadOnlyQuery, splitSql } from '../../../shared/sql'
import { dialectOf, type AppSettings, type ConnectionInfo, type CsvWriteOptions, type SavedTask, type SqlTask } from '../../../shared/types'
import { api, errorText, useCompletion } from '../api'
import { Check, Dialog, Field, Tabs } from '../components/Dialog'
import { SqlEditor } from '../components/SqlEditor'
import { t } from '../i18n'
import { useUi } from '../ui'
import { useWs } from '../ws'
import { FormatField, FormatOptions, loadExportOptions } from './ExportDialog'
import { ScheduleFields, scheduleOk } from './ScheduleFields'
import { TargetPicker, type Target } from './TargetPicker'

export interface SqlTaskStart extends Target {
  sql: string
  name?: string
  /** Save the result to a file with these options */
  options?: CsvWriteOptions
}

const fileName = (s: string) => s.replace(/[\\/:*?"<>|]/g, '_').trim() || 'result'

function SqlTaskDialog({ task, start, connections, settings, ensureConnected, onClose, onSaved }: {
  task?: SavedTask & { sql: SqlTask }
  start: SqlTaskStart
  connections: ConnectionInfo[]
  settings: AppSettings
  ensureConnected: (id: string) => Promise<boolean>
  onClose: () => void
  onSaved: (x: SavedTask, isNew: boolean) => void
}) {
  const ui = useUi()
  const [name, setName] = useState(task?.name ?? start.name ?? '')
  const [target, setTarget] = useState<Target>({ connId: start.connId, db: start.db, schema: start.schema })
  const [sql, setSql] = useState(start.sql)
  const conn = connections.find((c) => c.id === target.connId)
  const driver = conn?.driver ?? 'sqlite'
  const d = dialectOf(driver)
  const [mode, setMode] = useState<'run' | 'file'>(task ? (task.sql.result ? 'file' : 'run') : start.options ? 'file' : 'run')
  const [options, setOptions] = useState<CsvWriteOptions>(() => task?.sql.result?.options ?? start.options ?? loadExportOptions(d, ''))
  const [file, setFile] = useState(task?.sql.result?.file ?? '')
  const [atomic, setAtomic] = useState(task?.sql.atomic ?? true)
  const [schedule, setSchedule] = useState<TaskSchedule>(task?.schedule ?? NO_SCHEDULE)
  const completion = useCompletion(target.connId, target.db, target.schema, !!conn && !!target.db)

  const list = splitSql(sql, d).map((x) => x.text)
  const writes = list.some((x) => !isReadOnlyQuery(x, d))
  const title = name.trim() || sql.replace(/\s+/g, ' ').trim().slice(0, 40)
  const refused = conn?.readOnly === true && writes
  const withExt = (f: string, ext: string) => f.replace(/\.[^.\\/]*$/, '') + '.' + ext

  const pick = async () => {
    const f = await api.pickTaskFile(`${fileName(title)}_{date}`, options.format)
    if (f) setFile(f)
  }
  const submit = async () => {
    let saved: SavedTask
    try {
      const body: SqlTask = { ...target, sql, atomic, result: mode === 'file' ? { options: { ...options, dialect: d }, file } : null }
      saved = await api.saveTask({ ...(task ?? { id: '', kind: 'sql' }), name: title, sql: body } as SavedTask)
    } catch (e) {
      return ui.notify(errorText(e), 'error')
    }
    // Saved by itself: registering with Windows can fail after the schedule is stored
    if (JSON.stringify(schedule) !== JSON.stringify(task?.schedule ?? NO_SCHEDULE)) saved = await api.saveTask({ ...saved, schedule }).catch((e) => { ui.notify(errorText(e), 'error'); return saved })
    onSaved(saved, !task)
    onClose()
  }

  return (
    <Dialog title={task ? t('SQL 작업 고치기') : t('SQL을 작업으로 저장')} icon={ListChecks} width={760} submitLabel={t('저장')} onClose={onClose} onSubmit={submit} className="sql-task"
      disabled={!conn || !sql.trim() || refused || (mode === 'file' && (!file || (options.format === 'sql' && !options.table.trim()))) || !scheduleOk(schedule)}>
      <Field label={t('작업 이름')}><input value={name} maxLength={200} placeholder={t('비워 두면 SQL 앞부분')} onChange={(e) => setName(e.target.value)} /></Field>
      <TargetPicker connections={connections} value={target} onChange={setTarget} ensureConnected={ensureConnected} />
      <div className="tile-sql"><SqlEditor initial={sql} driver={driver} schema={completion.data} templates={settings.templates} fontSize={12.5} placeholder={t('실행할 SQL — 여러 문장이면 차례로 실행해요')} onChange={setSql} onRun={() => undefined} /></div>
      {refused && <div className="banner error inline"><TriangleAlert />{t('읽기 전용 접속이라 데이터나 구조를 바꾸는 문장은 실행할 수 없어요')}</div>}
      {!refused && writes && conn?.production === true && <div className="banner warn inline"><ShieldAlert />{t('운영 DB예요. 예약으로 실행할 때는 묻지 않고 바로 바꿔요.')}</div>}
      {!refused && list.some((x) => isDangerous(x, d)) && <div className="banner warn inline"><TriangleAlert />{features(d).sql ? t('WHERE 없는 UPDATE·DELETE가 있어요. 표의 모든 행이 바뀌거나 지워질 수 있어요.') : t('키·문서·컬렉션이 한꺼번에 지워지거나 바뀔 수 있는 명령이 있어요.')}</div>}
      {settings.queryParams !== false && list.some((x) => findParams(x, d).length > 0) && <div className="banner warn inline"><TriangleAlert />{t('쿼리 변수가 남아 있어요. 작업을 실행할 때는 값을 묻지 않으니 직접 써 주세요.')}</div>}
      <Tabs value={mode} onChange={setMode} tabs={[{ value: 'run', label: t('실행만 하기') }, { value: 'file', label: t('마지막 결과를 파일로 저장') }]} />
      {mode === 'file' && (
        <>
          <FormatField value={options} onChange={(p) => { setOptions({ ...options, ...p }); if (p.format && file) setFile(withExt(file, p.format)) }} />
          <FormatOptions value={options} onChange={(p) => setOptions({ ...options, ...p })} />
          <div className="row-input">
            <input readOnly value={file} title={file} aria-label={t('저장할 파일')} placeholder={t('저장할 파일을 골라 주세요')} className="mono" />
            <button type="button" className="btn" onClick={() => void pick()}><FolderOpen />{t('저장할 곳 고르기…')}</button>
          </div>
          <p className="muted small">{t('파일 이름의 {date}는 실행한 날짜와 시각으로 바뀌어요. 없으면 실행할 때마다 같은 파일을 덮어써요.', { date: '{date}' })}</p>
        </>
      )}
      {features(d).transactions && writes && (
        <div>
          <Check checked={atomic} onChange={setAtomic}>{t('모두 성공했을 때만 커밋하기 (하나라도 실패하면 되돌리기)')}</Check>
          {atomic && !features(d).transactionalDdl && <p className="muted small">{t('이 DB는 CREATE·ALTER 같은 구조 바꾸기를 되돌릴 수 없어요.')}</p>}
        </div>
      )}
      <ScheduleFields value={schedule} onChange={setSchedule} />
      {schedule.kind !== 'off' && <p className="muted small">{t('끝나면 Windows 알림으로 알려 줘요. 비밀번호를 저장한 접속만 예약으로 연결할 수 있어요.')}</p>}
    </Dialog>
  )
}

/** Opens the dialog for a new task or a saved one */
export function useSqlTask() {
  const ws = useWs()
  const ui = useUi()
  const qc = useQueryClient()
  return (x: SqlTaskStart | SavedTask) => {
    const task = 'id' in x ? (x as SavedTask & { sql: SqlTask }) : undefined
    ui.open((close) => (
      <SqlTaskDialog
        task={task}
        start={task ? task.sql : (x as SqlTaskStart)}
        connections={ws.connections}
        settings={ws.settings}
        ensureConnected={ws.ensureConnected}
        onClose={close}
        onSaved={(saved, isNew) => {
          void qc.invalidateQueries({ queryKey: ['tasks'] })
          if (isNew) ui.notify(t('작업으로 저장했어요: {name} — 옆 칸 "작업" 탭에서 다시 실행할 수 있어요', { name: saved.name }), 'success')
        }}
      />
    ))
  }
}
