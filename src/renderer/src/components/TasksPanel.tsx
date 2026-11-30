// 옆 칸 "작업" 탭: 저장한 작업(내보내기·덤프·데이터 옮기기·데이터 비교) 목록 — 실행·이름 바꾸기·지우기, 마지막 실행 결과.
// 작업은 각 대화 상자의 "작업으로 저장"으로 만든다 (saveTaskFlow)
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRightLeft, CircleAlert, CircleCheck, DatabaseBackup, Download, GitCompareArrows, ListChecks, LoaderCircle, PenLine, Play, Square, Trash2 } from 'lucide-react'
import { taskConns, type SavedTask, type TaskKind } from '../../../shared/types'
import { api, errorText } from '../api'
import { useWs } from '../ws'
import { useUi, type Ui } from '../ui'
import { RenameDialog } from '../dialogs/RenameDialog'
import { t, tk } from '../i18n'

const ICON = { export: Download, dump: DatabaseBackup, transfer: ArrowRightLeft, compare: GitCompareArrows }
const KIND: Record<TaskKind, string> = { export: tk('내보내기'), dump: tk('SQL 덤프'), transfer: tk('데이터 옮기기'), compare: tk('데이터 비교') }

/** 작업 이름을 묻고(파일을 쓰는 작업은 파일도 고르고) 저장 */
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
  const tasks = useQuery({ queryKey: ['tasks'], queryFn: () => api.listTasks() })
  const [running, setRunning] = useState<{ id: string; key: string } | null>(null)
  const refresh = () => void qc.invalidateQueries({ queryKey: ['tasks'] })

  const run = async (x: SavedTask) => {
    // 쓰는 접속을 먼저 연결 (저장하지 않은 비밀번호는 물어봄)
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
            {busy && <div className="task-run small with-icon"><LoaderCircle className="spin" />{t('실행하는 중…')}</div>}
            {!busy && x.lastRun && (
              <div className={`task-run small with-icon ${x.lastRun.ok ? 'ok' : 'fail'}`} title={x.lastRun.message}>
                {x.lastRun.ok ? <CircleCheck /> : <CircleAlert />}<span className="ellipsis">{when(x.lastRun.at)} · {x.lastRun.message}</span>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
