// Side panel "Tasks" tab: saved tasks (export, dump, data transfer, data compare) with run, rename, delete, and last result.
// Tasks are created via "Save as task" in each dialog (saveTaskFlow)
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlarmClock, ArrowRightLeft, CircleAlert, CircleCheck, DatabaseBackup, Download, GitCompareArrows, ListChecks, LoaderCircle, PenLine, Play, Power, Square, Trash2, TriangleAlert } from 'lucide-react'
import { describeSchedule, nextRun, NO_SCHEDULE, type TaskSchedule } from '../../../shared/schedule'
import { Check, Dialog, Field } from './Dialog'
import { taskConns, type SavedTask, type TaskKind } from '../../../shared/types'
import { api, errorText } from '../api'
import { useWs } from '../ws'
import { useUi, type Ui } from '../ui'
import { RenameDialog } from '../dialogs/RenameDialog'
import { t, tk } from '../i18n'

const ICON = { export: Download, dump: DatabaseBackup, transfer: ArrowRightLeft, compare: GitCompareArrows }
const KIND: Record<TaskKind, string> = { export: tk('내보내기'), dump: tk('SQL 덤프'), transfer: tk('데이터 옮기기'), compare: tk('데이터 비교') }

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

  const run = async (x: SavedTask) => {
    // Connect the connections it uses first (asks for unsaved passwords)
    for (const id of taskConns(x)) {
      if (!ws.conn(id)) return ui.notify(t('작업이 쓰는 접속이 지워졌어요'), 'error')
      if (!(await ws.ensureConnected(id))) return
    }
    if (x.kind === 'transfer' || (x.kind === 'compare' && x.compare && (x.compare.apply.insert || x.compare.apply.update || x.compare.apply.delete))) {
      const dst = ws.conn(x.transfer?.dstConn ?? x.compare!.dstConn)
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
      if (x.kind === 'transfer' || x.kind === 'compare') void qc.invalidateQueries({ queryKey: ['table-data'] })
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
    return ''
  }

  return (
    <div className="tasks-panel">
      {tasks.isLoading && <div className="center-fill"><LoaderCircle className="spin" /></div>}
      {tasks.data && !tasks.data.length && (
        <div className="empty-hint muted small">
          <ListChecks />
          <p>{t('저장한 작업이 없어요. 내보내기·SQL 덤프·데이터 옮기기·데이터 비교 창의 "작업으로 저장"으로 설정을 저장해 두면 여기서 한 번에 다시 실행할 수 있어요.')}</p>
        </div>
      )}
      {tasks.data?.map((x) => {
        const Icon = ICON[x.kind]
        const busy = running?.id === x.id
        return (
          <div key={x.id} className="task-item" onContextMenu={(e) => ui.menu(e, [
            { label: t('실행'), icon: Play, disabled: !!running, onClick: () => void run(x) },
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

const DAYS = [tk('일'), tk('월'), tk('화'), tk('수'), tk('목'), tk('금'), tk('토')]

function ScheduleDialog({ task, onClose, onSave }: { task: SavedTask; onClose: () => void; onSave: (s: TaskSchedule) => void }) {
  const [s, setS] = useState<TaskSchedule>(task.schedule ?? NO_SCHEDULE)
  const set = (p: Partial<TaskSchedule>) => setS((x) => ({ ...x, ...p }))
  const next = nextRun(s, new Date())
  const lock = useQuery({ queryKey: ['lock-state'], queryFn: () => api.lockState() })
  return (
    <Dialog title={t('작업 예약 — {name}', { name: task.name })} icon={AlarmClock} width={460} submitLabel={t('저장')} disabled={s.kind === 'weekly' && !s.days.length} onClose={onClose} onSubmit={() => onSave(s)}>
      <Field label={t('언제')}>
        <select value={s.kind} onChange={(e) => set({ kind: e.target.value as TaskSchedule['kind'] })} aria-label={t('예약 종류')}>
          <option value="off">{t('예약 안 함 (직접 실행만)')}</option>
          <option value="daily">{t('매일')}</option>
          <option value="weekly">{t('매주')}</option>
          <option value="interval">{t('몇 분마다')}</option>
        </select>
      </Field>
      {(s.kind === 'daily' || s.kind === 'weekly') && (
        <Field label={t('시각')}>
          <input type="time" value={s.time} onChange={(e) => set({ time: e.target.value })} aria-label={t('시각')} />
        </Field>
      )}
      {s.kind === 'weekly' && (
        <Field label={t('요일')}>
          <div className="sched-days">
            {DAYS.map((d, i) => (
              <Check key={i} checked={s.days.includes(i)} onChange={(v) => set({ days: v ? [...s.days, i] : s.days.filter((x) => x !== i) })}>{t(d)}</Check>
            ))}
          </div>
        </Field>
      )}
      {s.kind === 'interval' && (
        <Field label={t('간격 (분)')} hint={t('5분 ~ 1440분(하루)')}>
          <input type="number" min={5} max={1440} value={s.minutes} onChange={(e) => set({ minutes: Math.max(5, Math.min(1440, Number(e.target.value) || 60)) })} style={{ width: 120 }} />
        </Field>
      )}
      {s.kind !== 'off' && (
        <Check checked={s.background === true} onChange={(v) => set({ background: v })}>{t('DBoard가 꺼져 있어도 실행하기')}</Check>
      )}
      {s.kind !== 'off' && s.background && (lock.data?.enabled
        ? <div className="banner warn inline"><TriangleAlert />{t('마스터 비밀번호를 켜 두면 저장된 비밀번호를 읽을 수 없어서 DBoard가 켜져 있을 때만 실행해요')}</div>
        : <p className="muted small">{t('Windows 작업 스케줄러에 등록해요. PC가 켜져 있고 Windows에 로그인한 상태여야 해요.')}</p>)}
      {s.kind !== 'off' && <Check checked={s.catchUp} onChange={(v) => set({ catchUp: v })}>{s.background ? t('PC가 꺼져 있어서 놓친 실행은 나중에 한 번 하기') : t('앱이 꺼져 있던 동안 놓친 실행은 켤 때 한 번 하기')}</Check>}
      {s.kind !== 'off' && next && <p className="muted small">{t('다음 실행: {when}', { when: next.toLocaleString() })}</p>}
      <p className="muted small">{t('끝나면 Windows 알림으로 알려 줘요. 비밀번호를 저장한 접속만 예약으로 연결할 수 있어요.')}</p>
    </Dialog>
  )
}
