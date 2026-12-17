// 시험용 가짜 데이터 넣기: 외래 키 후보 값·순번 시작 값을 DB에서 읽고(FakeContext), shared/fakedata의 generateRows로 만든 행을 한 트랜잭션에 넣는다.
// Electron을 쓰지 않는다 (vitest에서 그대로 시험)
import { qualify, quoteIdent } from '../shared/dialect'
import { generateRows, type FakeContext, type FakeSpec } from '../shared/fakedata'
import { t } from '../shared/i18n'
import type { Cell, Dialect, TableRef } from '../shared/types'
import type { DriverModule, Session } from './drivers/base'

/** 외래 키마다 참조 값을 이만큼까지 (그중에서 고른다) */
const FK_LIMIT = 5000

const limit = (d: Dialect, sql: string, n: number) => (d === 'mssql' ? sql.replace(/^SELECT DISTINCT /, `SELECT DISTINCT TOP (${n}) `) : d === 'oracle' || d === 'firebird' ? `${sql} FETCH FIRST ${n} ROWS ONLY` : `${sql} LIMIT ${n}`)

export async function fakeContext(mod: DriverModule, s: Session, ref: TableRef, spec: FakeSpec): Promise<FakeContext> {
  const d = mod.dialect
  const ctx: FakeContext = { fkRows: {}, fkCol: {}, seqStart: {} }
  const fkCols = new Set(spec.columns.filter((c) => c.kind === 'fk').map((c) => c.column))
  if (fkCols.size) {
    const fks = await mod.foreignKeys(s, ref)
    for (const fk of fks) {
      if (!fk.columns.some((c) => fkCols.has(c))) continue
      const cols = fk.refColumns.map((c) => quoteIdent(d, c))
      const r = await s.query(limit(d, `SELECT DISTINCT ${cols.join(', ')} FROM ${qualify(d, fk.ref)} WHERE ${cols.map((c) => `${c} IS NOT NULL`).join(' AND ')}`, FK_LIMIT), [], 1 << 20)
      if (!r.rows.length) throw new Error(t('참조하는 표 {table}가 비어 있어서 외래 키 {col}에 넣을 값이 없어요. 그 표에 먼저 데이터를 넣어 주세요.', { table: fk.ref.table, col: fk.columns.join(', ') }))
      ctx.fkRows[fk.name] = r.rows
      fk.columns.forEach((c, i) => {
        if (fkCols.has(c)) ctx.fkCol[c] = [fk.name, i]
      })
    }
    for (const c of fkCols) if (!ctx.fkCol[c]) throw new Error(t('{col} 열에 외래 키가 없어요', { col: c }))
  }
  for (const c of spec.columns.filter((x) => x.kind === 'sequence')) {
    const r = await s.query(`SELECT MAX(${quoteIdent(d, c.column)}) FROM ${qualify(d, ref)}`)
    const max = r.rows[0]?.[0]
    const min = Number(c.min.trim() || 1)
    ctx.seqStart[c.column] = max === null || max === undefined || !Number.isFinite(Number(max)) ? min : Math.max(min, Math.floor(Number(max)) + 1)
  }
  return ctx
}

/** 미리 보기: 처음 몇 행 (넣지 않음) */
export async function previewFake(mod: DriverModule, s: Session, ref: TableRef, spec: FakeSpec, n = 10): Promise<{ columns: string[]; rows: Cell[][] }> {
  const ctx = await fakeContext(mod, s, ref, spec)
  return { columns: spec.columns.filter((c) => c.kind !== 'skip').map((c) => c.column), rows: generateRows(mod.dialect, { ...spec }, ctx, 0, Math.min(n, spec.rows)) }
}

/** 넣기 (한 트랜잭션). 넣은 행 수 */
export async function insertFake(mod: DriverModule, s: Session, ref: TableRef, spec: FakeSpec, isCancelled: () => boolean): Promise<number> {
  const d = mod.dialect
  const cols = spec.columns.filter((c) => c.kind !== 'skip').map((c) => c.column)
  if (!cols.length) throw new Error(t('넣을 열이 없어요 (모두 건너뛰기)'))
  const design = await mod.design(s, ref)
  const known = new Set(design.columns.map((c) => c.name))
  for (const c of cols) if (!known.has(c)) throw new Error(t('표에 {col} 열이 없어요', { col: c }))
  const identity = d === 'mssql' && design.columns.some((c) => c.autoIncrement && cols.includes(c.name))
  const ctx = await fakeContext(mod, s, ref, spec)
  const batch = d === 'mssql' ? Math.max(1, Math.floor(2000 / cols.length)) : 1000
  const tn = qualify(d, ref)
  return s.transaction(async (tx) => {
    if (identity) await tx.exec(`SET IDENTITY_INSERT ${tn} ON`)
    let n = 0
    for (let i = 0; i < spec.rows; i += batch) {
      if (isCancelled()) throw new Error(t('취소했어요'))
      n += await tx.insertMany(ref, cols, generateRows(d, spec, ctx, i, Math.min(batch, spec.rows - i)))
    }
    if (identity) await tx.exec(`SET IDENTITY_INSERT ${tn} OFF`)
    return n
  })
}
