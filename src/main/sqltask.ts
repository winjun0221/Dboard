// SQL of a saved task: runs the statements in order and can write the last result to a file
import fs from 'node:fs'
import { features } from '../shared/features'
import { t } from '../shared/i18n'
import { isNosql } from '../shared/nosql'
import { isReadOnlyQuery, mask, splitSql } from '../shared/sql'
import { isBin, type CsvWriteOptions } from '../shared/types'
import type { Session } from './drivers/base'
import { errorMessage } from './errors'
import { exportSql, saveRowsCsv } from './ops'

/** Rows read where the driver can't stream; more is an error, not a silently shortened file */
const MAX_ROWS = 1_000_000

/** Writes next to the target and swaps at the end, so a failed run leaves the last good file alone */
export async function replaceFile<T>(file: string, write: (tmp: string) => Promise<T>): Promise<T> {
  const tmp = `${file}.part`
  try {
    const r = await write(tmp)
    try {
      fs.renameSync(tmp, file)
    } catch (e) {
      throw new Error(t('파일을 바꿔 쓰지 못했어요. 엑셀 같은 다른 프로그램에서 열려 있으면 닫아 주세요: {file}', { file }) + `\n${errorMessage(e)}`)
    }
    return r
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

async function writeResult(s: Session, sql: string, file: string, o: CsvWriteOptions): Promise<number> {
  const d = s.dialect
  // A SQL Server batch can hold several statements, and streaming would take the first result
  const batch = d === 'mssql' && /;\s*\S/.test(mask(sql, d))
  if (isReadOnlyQuery(sql, d) && !isNosql(d) && !batch) return exportSql(s, sql, file, o)
  const r = (await s.runManaged(sql, MAX_ROWS)).filter((x) => x.columns).pop()
  if (!r?.columns) throw new Error(t('마지막 문장에 결과가 없어서 파일로 저장할 것이 없어요'))
  if (r.truncated) throw new Error(t('결과가 {n}행을 넘어서 저장하지 않았어요. 마지막 문장을 SELECT로 써 주세요.', { n: MAX_ROWS.toLocaleString() }))
  // Only streaming reads whole binary values
  if (r.rows.some((row) => row.some((v) => v !== null && isBin(v) && v.bin.length < v.size * 2))) throw new Error(t('이런 문장의 바이너리 결과는 저장할 수 없어요. 마지막 문장을 SELECT로 써 주세요.'))
  return saveRowsCsv(file, r.columns.map((c) => c.name), r.rows, { ...o, dialect: d })
}

export interface SqlTaskDone {
  statements: number
  /** Rows changed by the statements that say so */
  changed: number
  /** Rows written to the file, null without one */
  rows: number | null
}

export async function runSqlTask(s: Session, x: { sql: string; atomic: boolean; options: CsvWriteOptions | null }, file: string, cancelled: () => boolean = () => false): Promise<SqlTaskDone> {
  const d = s.dialect
  const list = splitSql(x.sql, d)
  if (!list.length) throw new Error(t('실행할 SQL이 없어요'))
  const tx = features(d).transactions
  const atomic = x.atomic && tx
  if (atomic) await s.setManualCommit(true)
  const out: SqlTaskDone = { statements: list.length, changed: 0, rows: null }
  let i = 0
  try {
    for (; i < list.length; i++) {
      if (cancelled()) throw new Error(t('취소했어요'))
      const text = list[i].text
      if (x.options && i === list.length - 1) out.rows = await replaceFile(file, (tmp) => writeResult(s, text, tmp, x.options!))
      else for (const r of await s.runManaged(text, MAX_ROWS)) out.changed += r.affected ?? 0
    }
    if (atomic) await s.endTransaction(true)
    // The connection closes after this, which would drop the work without a word
    if (tx && (await s.hasOpenTransaction())) throw new Error(t('열어 둔 트랜잭션이 남아 있어서 되돌렸어요. SQL 끝에 COMMIT을 넣어 주세요.'))
    return out
  } catch (e) {
    if (atomic) await s.endTransaction(false).catch(() => undefined)
    else if (tx) await s.run(d === 'mssql' ? 'IF @@TRANCOUNT > 0 ROLLBACK' : 'ROLLBACK', 1).catch(() => undefined)
    if (list.length === 1 || i >= list.length) throw e
    const line = x.sql.slice(0, list[i].from).split('\n').length
    const before = atomic ? t('커밋하지 않고 되돌렸어요.') : i ? t('앞의 {done}개는 실행됐어요(트랜잭션 안이면 되돌렸어요).', { done: i }) : ''
    throw new Error(`${t('{n}번째 문장({line}번째 줄)에서 멈췄어요.', { n: i + 1, line })} ${before}`.trim() + `\n${errorMessage(e)}`)
  }
}
