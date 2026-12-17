// SQLite worker thread: handles { id, op, args } requests from main with SqliteEngine and replies { id, ok, data | error }
// To cancel a long query, main terminates this thread entirely
import { parentPort, workerData } from 'node:worker_threads'
import { setLang, type Lang } from '../shared/i18n'
import { dispatch, SqliteEngine, type EngineOpenOptions } from './drivers/sqlite-engine'

setLang((workerData as { lang?: Lang } | undefined)?.lang ?? 'ko')

let engine: SqliteEngine | null = null

parentPort?.on('message', (m: { id: number; op: string; args: unknown[] }) => {
  try {
    let data: unknown = null
    if (m.op === 'open') engine = new SqliteEngine(m.args[0] as EngineOpenOptions)
    else if (!engine) throw new Error('SQLite not open')
    else data = dispatch(engine, m.op, m.args)
    parentPort!.postMessage({ id: m.id, ok: true, data })
  } catch (e) {
    parentPort!.postMessage({ id: m.id, ok: false, error: e instanceof Error ? e.message : String(e) })
  }
})
