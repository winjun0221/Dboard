// Side panel "Tasks" tab: saved tasks with run, schedule, rename, delete, and last result.
// Created via "Save as task" in each dialog (saveTaskFlow, SQL: useSqlTask)
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlarmClock, ArrowRightLeft, CircleAlert, CircleCheck, DatabaseBackup, Download, GitCompareArrows, KeyRound, ListChecks, LoaderCircle, PenLine, Play, Plus, Power, Square, SquarePen, SquareTerminal, Trash2, TriangleAlert } from 'lucide-react'
import { describeSchedule, nextRun, NO_SCHEDULE, type TaskSchedule } from '../../../shared/schedule'
import { Dialog } from './Dialog'
import { dialectOf, taskConns, type SavedTask, type TaskKind } from '../../../shared/types'
import { isReadOnlyQuery, splitSql } from '../../../shared/sql'
import { api, errorText } from '../api'
import { useWs } from '../ws'
import { useUi, type Ui } from '../ui'
import { RenameDialog } from '../dialogs/RenameDialog'
import { ScheduleFields, scheduleOk } from '../dialogs/ScheduleFields'
import { useSqlTask } from '../dialogs/SqlTaskDialog'
import { t, tk } from '../i18n'

const ICON = { export: Download, dump: DatabaseBackup, transfer: ArrowRightLeft, compare: GitCompareArrows, sql: SquareTerminal, keys: KeyRound }
const KIND: Record<TaskKind, string> = { export: tk('내보내기'), dump: tk('SQL 덤프'), transfer: tk('데이터 옮기기'), compare: tk('데이터 비교'), sql: tk('SQL 실행'), keys: tk('키 내보내기') }

export async function saveTaskFlow(ui: Ui, draft: Omit<SavedTask, 'id' | 'name'>, defaultName: string, file?: { ext: string; set: (path: string) => Omit<SavedTask, 'id' | 'name'> }): Promise<void> {
  const name = await new Promise<string | null>((resolve) => {
    ui.open((close) => <RenameDialog title={t('작업으로 저장')} label={t('작업 이름')} current={defaultName} allowSame submitLabel={file ? t('다음') : t('저장')} onClose={() => { resolve(null); close() }} onSubmit={(v) => { resolve(v); close() }} />)
  })
  if (!name) return
  let body = draft
  if (file) {
    const path = await api.pickTaskFile(defaultName.replace(/[\\/:*?"<>|]/g, '_') + '_{date}', file.ext)
    if (!path) return
    body = file.set(path)
  }
  try {
    await api.saveTask({ ...body, id: '', name } as SavedTask)
    ui.notify(t('작업으로 저장했어요: {name} — 옆 칸 "작업" 탭에서 다시 실행할 수 있어요', { name }), 'success')
  } catch (e) {
    ui.notify(errorText(e), 'error')
  }
}

const when = (at: number) => new Date(at).toLocaleString()

export function TasksPanel() {
  const ws = useWs()
  const ui = useUi()
  const qc = useQueryClient()
  const tasks = useQuery({ queryKey: ['tasks'], queryFn: () => api.listTasks(), refetchInterval: 15_000 })
  const background = useQuery({ queryKey: ['tasks', 'background'], queryFn: () => api.taskBackground(), refetchInterval: 15_000 })
  const [running, setRunning] = useState<{ id: string; key: string } | null>(null)
  const refresh = () => void qc.invalidateQueries({ queryKey: ['tasks'] })
  const sqlTask = useSqlTask()

  /** Connection whose data the task changes, undefined if it only reads */
  const changes = (x: SavedTask): string | undefined => {
    if (x.transfer) return x.transfer.dstConn
    if (x.compare) return x.compare.apply.insert || x.compare.apply.update || x.compare.apply.delete ? x.compare.dstConn : undefined
    const c = x.sql && ws.conn(x.sql.connId)
    if (!x.sql || !c) return undefined
    const d = dialectOf(c.driver)
    return splitSql(x.sql.sql, d).some((y) => !isReadOnlyQuery(y.text, d)) ? c.id : undefined
  }

  const run = async (x: SavedTask) => {
    // Connect the connections it uses first (asks for unsaved passwords)
    for (const id of taskConns(x)) {
      if (!ws.conn(id)) return ui.notify(t('작업이 쓰는 접속이 지워졌어요'), 'error')
      if (!(await ws.ensureConnected(id))) return
    }
    const target = changes(x)
    if (target !== undefined) {
      const dst = ws.conn(target)
      const ok = await ui.confirm({
        title: t('작업 실행'),
        message: `${dst?.production === true ? t('대상 "{name}"은(는) 운영 DB예요. ', { name: dst.name }) : ''}${t('"{task}"을(를) 실행하면 대상 데이터가 바뀌어요. 실행할까요?', { task: x.name })}`,
        confirm: t('실행'),
        danger: dst?.production === true,
      })
      if (!ok) return
    }
    const key = 'task-' + Date.now().toString(36)
    setRunning({ id: x.id, key })
    try {
      const r = await api.runTask(x.id, key)
      ui.notify(`${x.name}: ${r.message}`, r.ok ? 'success' : 'error')
      if (target !== undefined) void qc.invalidateQueries({ queryKey: ['table-data'] })
      // SQL can also create or drop things
      if (target !== undefined && x.kind === 'sql') void qc.invalidateQueries({ predicate: (q) => q.queryKey[1] === target })
    } catch (e) {
      ui.notify(errorText(e), 'error')
    } finally {
      setRunning(null)
      refresh()
    }
  }

  const rename = (x: SavedTask) => ui.open((close) => (
    <RenameDialog title={t('작업 이름 바꾸기')} current={x.name} onClose={close} onSubmit={(v) => {
      close()
      void api.saveTask({ ...x, name: v }).then(refresh, (e) => ui.notify(errorText(e), 'error'))
    }} />
  ))
  const schedule = (x: SavedTask) => ui.open((close) => (
    <ScheduleDialog task={x} onClose={close} onSave={(sc) => {
      close()
      // Saved even when registering with Windows failed
      void api.saveTask({ ...x, schedule: sc }).catch((e) => ui.notify(errorText(e), 'error')).then(refresh)
    }} />
  ))
  const remove = async (x: SavedTask) => {
    if (!(await ui.confirm({ title: t('작업 지우기'), message: t('"{name}" 작업을 지울까요? DB와 파일은 그대로예요.', { name: x.name }), confirm: t('지우기'), danger: true }))) return
    await api.deleteTask(x.id).catch((e) => ui.notify(errorText(e), 'error'))
    refresh()
  }

  const detail = (x: SavedTask) => {
    const c = (id: string) => ws.conn(id)?.name ?? '?'
    if (x.export) return `${c(x.export.connId)} · ${x.export.ref.table} → ${x.export.options.format.toUpperCase()}`
    if (x.dump) return `${c(x.dump.connId)} · ${t('{n}개', { n: x.dump.objects.length })} → SQL`
    if (x.transfer) return `${c(x.transfer.srcConn)} → ${c(x.transfer.dstConn)} · ${t('표 {n}개', { n: x.transfer.tables.length })}`
    if (x.compare) return `${c(x.compare.srcConn)}.${x.compare.src.table} ↔ ${c(x.compare.dstConn)}.${x.compare.dst.table}`
    if (x.sql) return `${c(x.sql.connId)} · ${x.sql.sql.replace(/\s+/g, ' ').slice(0, 80)}${x.sql.result ? ` → ${x.sql.result.options.format.toUpperCase()}` : ''}`
    if (x.keys) return `${c(x.keys.connId)} · ${x.keys.db} · ${x.keys.pattern || '*'} → JSON`
    return ''
  }

  return (
    <div className="tasks-panel">
      <button type="button" className="btn small" disabled={!ws.connections.length} onClick={() => {
        const c = ws.connections.find((x) => x.id === ws.lastConnId) ?? ws.connections[0]
        sqlTask({ connId: c.id, db: '', schema: '', sql: '' })
      }}><Plus />{t('새 SQL 작업…')}</button>
      {tasks.isLoading && <div className="center-fill"><LoaderCircle className="spin" /></div>}
      {tasks.data && !tasks.data.length && (
        <div className="empty-hint muted small">
          <ListChecks />
          <p>{t('저장한 작업이 없어요. 내보내기·SQL 덤프·데이터 옮기기·데이터 비교 창이나 SQL 편집기의 "작업으로 저장"으로 저장해 두면 여기서 한 번에 다시 실행하거나 예약할 수 있어요.')}</p>
        </div>
      )}
      {tasks.data?.map((x) => {
        const Icon = ICON[x.kind]
        const busy = running?.id === x.id
        return (
          <div key={x.id} className="task-item" onContextMenu={(e) => ui.menu(e, [
            { label: t('실행'), icon: Play, disabled: !!running, onClick: () => void run(x) },
            x.kind === 'sql' && { label: t('고치기…'), icon: SquarePen, onClick: () => sqlTask(x) },
            { label: t('예약…'), icon: AlarmClock, onClick: () => schedule(x) },
            { label: t('이름 바꾸기…'), icon: PenLine, onClick: () => rename(x) },
            'sep',
            { label: t('지우기…'), icon: Trash2, danger: true, onClick: () => void remove(x) },
          ])}>
            <div className="task-head">
              <Icon className="task-icon" />
              <b className="ellipsis" title={x.name}>{x.name}</b>
              <span className="spacer" />
              {busy
                ? <button type="button" className="icon-btn small" title={t('멈추기')} aria-label={t('멈추기')} onClick={() => void api.cancelSql(running!.key)}><Square /></button>
                : <button type="button" className="icon-btn small" title={t('실행')} aria-label={t('{name} 실행', { name: x.name })} disabled={!!running} onClick={() => void run(x)}><Play /></button>}
            </div>
            <div className="task-detail muted small ellipsis" title={detail(x)}>{t(KIND[x.kind])} · {detail(x)}</div>
            {x.schedule && x.schedule.kind !== 'off' && (() => {
              const next = nextRun(x.schedule, new Date(Math.max(x.lastRun?.at ?? 0, x.savedAt ?? 0, Date.now() - 1)))
              return <div className="task-sched small with-icon" title={!x.schedule.background ? t('앱이 켜져 있을 때 실행돼요') : background.data ?? t('DBoard가 꺼져 있어도 실행돼요')}><AlarmClock />{describeSchedule(x.schedule)}{x.schedule.background && (background.data ? <TriangleAlert className="warn" /> : <Power />)}{next && <span className="muted"> · {t('다음 {when}', { when: next.toLocaleString() })}</span>}</div>
            })()}
            {busy && <div className="task-run small with-icon"><LoaderCircle className="spin" />{t('실행하는 중…')}</div>}
            {!busy && x.lastRun && (
              <div className={`task-run small with-icon ${x.lastRun.ok ? 'ok' : 'fail'}`} title={x.lastRun.message}>
                {x.lastRun.ok ? <CircleCheck /> : <CircleAlert />}<span className="ellipsis">{when(x.lastRun.at)}{x.lastRun.auto ? ' ' + t('(예약)') : ''} · {x.lastRun.message}</span>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function ScheduleDialog({ task, onClose, onSave }: { task: SavedTask; onClose: () => void; onSave: (s: TaskSchedule) => void }) {
  const [s, setS] = useState<TaskSchedule>(task.schedule ?? NO_SCHEDULE)
  return (
    <Dialog title={t('작업 예약 — {name}', { name: task.name })} icon={AlarmClock} width={460} submitLabel={t('저장')} disabled={!scheduleOk(s)} onClose={onClose} onSubmit={() => onSave(s)}>
      <ScheduleFields value={s} onChange={setS} />
      <p className="muted small">{t('끝나면 Windows 알림으로 알려 줘요. 비밀번호를 저장한 접속만 예약으로 연결할 수 있어요.')}</p>
    </Dialog>
  )
}
