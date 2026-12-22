// Redis keys and MongoDB collections as a whole: make, rename, empty, delete, expire, files
import { dialectOf, type ConnectionInfo, type NosqlAction, type SortKey, type TableRef } from '../../shared/types'
import { api, errorText, useRefreshConn } from './api'
import { saveTaskFlow } from './components/TasksPanel'
import { DdlDialog } from './dialogs/DdlDialog'
import { ExportDialog } from './dialogs/ExportDialog'
import { ExpiryDialog, NewKeyDialog } from './dialogs/NosqlDialogs'
import { KeysExportDialog, NosqlImportDialog } from './dialogs/NosqlFileDialogs'
import { RenameDialog } from './dialogs/RenameDialog'
import { useWs } from './ws'
import { useUi } from './ui'
import { fmtNum } from './format'
import { t } from './i18n'

export function useNosqlActions() {
  const ws = useWs()
  const ui = useUi()
  const refresh = useRefreshConn()

  const after = (c: ConnectionInfo, ref: TableRef, a: NosqlAction) => {
    refresh(c.id)
    for (const tb of ws.tabs) {
      if (tb.kind !== 'table' || tb.connId !== c.id || tb.ref.db !== ref.db || tb.ref.table !== ref.table) continue
      if (a.kind === 'drop') void ws.closeTab(tb.id)
      else ws.updateTab(tb.id, a.kind === 'rename' ? { ref: { ...ref, table: a.name } } : { filterSeq: Date.now() })
    }
  }

  /** Shows the command, then runs it */
  const ask = async (c: ConnectionInfo, ref: TableRef, a: NosqlAction, o: { title: string; submit: string; done: string; warning?: string }) => {
    let commands: string[]
    try {
      commands = await api.nosqlAction(c.id, ref, a, true)
    } catch (e) {
      ui.notify(errorText(e), 'error')
      return
    }
    ui.open((close) => (
      <DdlDialog title={o.title} driver={c.driver} statements={commands} warnings={o.warning ? [o.warning] : []} production={c.production === true} danger={!!o.warning} submitLabel={o.submit} onClose={close}
        onSubmit={async () => {
          try {
            await api.nosqlAction(c.id, ref, a, false)
          } catch (e) {
            ui.notify(errorText(e), 'error')
            return
          }
          close()
          ui.notify(o.done, 'success')
          after(c, ref, a)
        }}
      />
    ))
  }

  const make = async (c: ConnectionInfo, ref: TableRef, a: NosqlAction, close: () => void) => {
    try {
      await api.nosqlAction(c.id, ref, a, false)
    } catch (e) {
      ui.notify(errorText(e), 'error')
      return
    }
    close()
    ui.notify(t('만들었어요: {name}', { name: ref.table }), 'success')
    refresh(c.id)
    ws.openTable(c.id, ref, 'table', 'data')
  }

  const exportData = async (c: ConnectionInfo, ref: TableRef, q: { filter: string; order: SortKey[] } = { filter: '', order: [] }) => {
    if (!(await ws.ensureConnected(c.id))) return
    const name = t('{name} 내보내기', { name: ref.table })
    ui.open((close) => (
      <ExportDialog title={name} rows={null} table={ref.table} dialect={dialectOf(c.driver)} onClose={close}
        onSubmit={async (o) => {
          try {
            const r = await api.exportTableCsv(c.id, ref, q.filter, q.order, o)
            if (r) ui.notify(t('{n}행을 저장했어요: {path}', { n: fmtNum(r.rows), path: r.path }), 'success')
            close()
          } catch (e) {
            ui.notify(errorText(e), 'error')
          }
        }}
        onSaveTask={(options) => {
          close()
          const draft = { kind: 'export' as const, export: { connId: c.id, ref, ...q, options, file: '' } }
          void saveTaskFlow(ui, draft, name, { ext: options.format, set: (file) => ({ ...draft, export: { ...draft.export, file } }) })
        }}
      />
    ))
  }

  const exportKeys = async (c: ConnectionInfo, db: string) => {
    if (!(await ws.ensureConnected(c.id))) return
    ui.open((close) => (
      <KeysExportDialog db={db} onClose={close}
        onSubmit={async (pattern) => {
          try {
            const r = await api.exportKeys(c.id, db, pattern)
            if (r) ui.notify(t('키 {n}개를 썼어요: {file}', { n: fmtNum(r.rows), file: r.path }) + (r.skipped ? ' · ' + t('글로 옮길 수 없는 종류 {n}개는 뺐어요', { n: fmtNum(r.skipped) }) : ''), 'success')
            close()
          } catch (e) {
            ui.notify(errorText(e), 'error')
          }
        }}
        onSaveTask={(pattern) => {
          close()
          const draft = { kind: 'keys' as const, keys: { connId: c.id, db, pattern, file: '' } }
          void saveTaskFlow(ui, draft, t('{name} 내보내기', { name: `${c.name} ${db}` }), { ext: 'json', set: (file) => ({ ...draft, keys: { ...draft.keys, file } }) })
        }}
      />
    ))
  }

  /** table '' = a new MongoDB collection; Redis loads into the whole DB */
  const importFile = async (c: ConnectionInfo, db: string, table = '') => {
    if (!(await ws.ensureConnected(c.id))) return
    ui.open((close) => (
      <NosqlImportDialog conn={c} target={{ db, schema: '', table }} onClose={close} onDone={(ref, ok) => {
        refresh(c.id)
        for (const tb of ws.tabs) if (tb.kind === 'table' && tb.connId === c.id && tb.ref.db === db && (c.driver === 'redis' || tb.ref.table === ref.table)) ws.updateTab(tb.id, { filterSeq: Date.now() })
        if (ok && c.driver === 'mongodb') ws.openTable(c.id, ref, 'table', 'data')
      }} />
    ))
  }

  return {
    exportData,
    exportKeys,
    importFile,
    create: (c: ConnectionInfo, db: string) => ui.open((close) => c.driver === 'redis'
      ? <NewKeyDialog production={c.production === true} onClose={close} onSubmit={(name, a) => make(c, { db, schema: '', table: name }, a, close)} />
      : <RenameDialog title={t('새 컬렉션')} current="" label={t('이름')} submitLabel={t('만들기')} onClose={close} onSubmit={(name) => void make(c, { db, schema: '', table: name }, { kind: 'create' }, close)} />),
    rename: (c: ConnectionInfo, ref: TableRef) => ui.open((close) => (
      <RenameDialog title={t('이름 바꾸기')} current={ref.table} onClose={close} onSubmit={(name) => {
        close()
        void ask(c, ref, { kind: 'rename', name }, { title: t('이름 바꾸기'), submit: t('이름 바꾸기'), done: t('이름을 바꿨어요: {name}', { name }) })
      }} />
    )),
    clear: (c: ConnectionInfo, ref: TableRef) => ask(c, ref, { kind: 'clear' }, { title: t('컬렉션 비우기'), submit: t('비우기'), done: t('비웠어요: {name}', { name: ref.table }), warning: t('"{name}"의 모든 문서를 지워요. 되돌릴 수 없어요.', { name: ref.table }) }),
    drop: (c: ConnectionInfo, ref: TableRef) => ask(c, ref, { kind: 'drop' }, { title: t('지우기: {name}', { name: ref.table }), submit: t('지우기'), done: t('지웠어요: {name}', { name: ref.table }), warning: t('"{name}"을(를) 지워요. 되돌릴 수 없어요.', { name: ref.table }) }),
    expire: (c: ConnectionInfo, ref: TableRef) => ui.open((close) => (
      <ExpiryDialog name={ref.table} onClose={close} onSubmit={(seconds) => {
        close()
        void ask(c, ref, { kind: 'expire', seconds }, { title: t('만료 시간: {name}', { name: ref.table }), submit: t('바꾸기'), done: seconds === null ? t('이제 만료되지 않아요: {name}', { name: ref.table }) : t('만료 시간을 정했어요: {name}', { name: ref.table }) })
      }} />
    )),
  }
}
