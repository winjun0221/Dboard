// Data compare: match rows of two tables (even across connections or DB kinds) by key; find rows only in source (insert), differing (update), only in target (delete)
// Target is read first into a key to sha1 fingerprint map, then source is streamed against it (sort order differs per DB, so no merge)
// Values are normalized by column kind before comparing (1.50 = 1.5, '2024-01-01T10:00:00' = '2024-01-01 10:00:00.000'). No Electron dependency
import crypto from 'node:crypto'
import { beginSql, placeholder, qualify, quoteIdent } from '../shared/dialect'
import { kindOf } from '../shared/compare'
import { normalizer } from '../shared/normalize'
import { buildChange, buildInsertMany, changesAsSql, inlineParams } from '../shared/edit'
import { features } from '../shared/features'
import { t } from '../shared/i18n'
import { isBin, type Cell, type DataCompareResult, type DataDiffRow, type Dialect, type RowChange, type TableKey, type TableRef } from '../shared/types'
import type { DriverModule, Session } from './drivers/base'

export interface CompareSide {
  mod: DriverModule
  s: Session
  ref: TableRef
}

/** Max differences kept (beyond this, apply and SQL are unavailable and only counts are given) */
export const MAX_DIFF = 200_000
/** Max target rows (keys and fingerprints are held in memory) */
export const MAX_ROWS = 5_000_000

const SEP = '\u0001'

export interface Pair {
  from: string
  to: string
}

export interface DataDiff {
  src: { d: Dialect; ref: TableRef }
  dst: { d: Dialect; ref: TableRef }
  /** First keyCount entries are the key */
  pairs: Pair[]
  keyCount: number
  identity: boolean
  inserts: Cell[][]
  updates: Cell[][]
  /** Key values in the target */
  deletes: Cell[][]
  tooMany: boolean
}

export interface CompareOptions {
  /** Columns to match on (source names; empty = source primary key) */
  key: string[]
  /** Columns to compare (source names; empty = all same-named columns) */
  columns: string[]
  sample: number
}

/** Long text and binary are truncated for the UI */
const shrink = (v: Cell): Cell => {
  if (v === null) return v
  if (isBin(v)) return v.bin.length > 128 ? { bin: v.bin.slice(0, 128), size: v.size } : v
  if (typeof v === 'string' && v.length > 500) return v.slice(0, 500) + '…'
  return v
}

export async function compareData(src: CompareSide, dst: CompareSide, o: CompareOptions, isCancelled: () => boolean): Promise<{ result: Omit<DataCompareResult, 'token'>; diff: DataDiff }> {
  const sd = src.mod.dialect
  const dd = dst.mod.dialect
  const [sdesign, ddesign] = await Promise.all([src.mod.design(src.s, src.ref), dst.mod.design(dst.s, dst.ref)])
  const dcols = new Map(ddesign.columns.map((c) => [c.name.toLowerCase(), c]))
  const scols = new Map(sdesign.columns.map((c) => [c.name, c]))
  const keyNames = o.key.length ? o.key : sdesign.primaryKey
  if (!keyNames.length) throw new Error(t('원본 표에 기본 키가 없어요. 행을 맞출 열을 골라 주세요.'))
  for (const k of keyNames) {
    if (!scols.has(k)) throw new Error(t('원본 표에 {col} 열이 없어요', { col: k }))
    if (!dcols.has(k.toLowerCase())) throw new Error(t('대상 표에 맞출 열 {col}이(가) 없어요', { col: k }))
  }
  const usable = sdesign.columns.filter((c) => !c.generated && dcols.has(c.name.toLowerCase()) && !dcols.get(c.name.toLowerCase())!.generated)
  const keyPairs = keyNames.map((k) => ({ from: k, to: dcols.get(k.toLowerCase())!.name }))
  const rest = usable.filter((c) => !keyNames.includes(c.name) && (!o.columns.length || o.columns.includes(c.name))).map((c) => ({ from: c.name, to: dcols.get(c.name.toLowerCase())!.name }))
  const pairs: Pair[] = [...keyPairs, ...rest]
  const kc = keyPairs.length
  const norms = pairs.map((p) => normalizer([kindOf(sd, scols.get(p.from)!.type).kind, kindOf(dd, dcols.get(p.to.toLowerCase())!.type).kind]))
  const keyStr = (r: Cell[]) => {
    let s = ''
    for (let i = 0; i < kc; i++) s += norms[i](r[i]) + SEP
    return s
  }
  const hashOf = (r: Cell[]) => {
    const h = crypto.createHash('sha1')
    for (let i = kc; i < r.length; i++) h.update(norms[i](r[i]) + SEP)
    return h.digest('base64')
  }
  const ignored = {
    source: sdesign.columns.filter((c) => !pairs.some((p) => p.from === c.name)).map((c) => c.name),
    target: ddesign.columns.filter((c) => !pairs.some((p) => p.to === c.name)).map((c) => c.name),
  }

  const target = new Map<string, { h: string; key: Cell[] }>()
  let targetRows = 0
  const dsel = `SELECT ${pairs.map((p) => quoteIdent(dd, p.to)).join(', ')} FROM ${qualify(dd, dst.ref)}`
  await dst.s.stream(dsel, () => undefined, (rows) => {
    if (isCancelled()) throw new Error(t('취소했어요'))
    for (const r of rows) {
      const k = keyStr(r)
      if (target.has(k)) throw new Error(t('대상 표에서 맞출 열의 값이 겹쳐요 ({key}). 겹치지 않는 열(기본 키 등)로 맞춰 주세요.', { key: r.slice(0, kc).map((v) => String(v)).join(', ') }))
      target.set(k, { h: hashOf(r), key: r.slice(0, kc) })
      if (++targetRows > MAX_ROWS) throw new Error(t('대상 표가 너무 커요 ({n}행 넘음). 조건을 걸 수 있는 데이터 옮기기를 써 주세요.', { n: MAX_ROWS }))
    }
  })

  const diff: DataDiff = { src: { d: sd, ref: src.ref }, dst: { d: dd, ref: dst.ref }, pairs, keyCount: kc, identity: ddesign.columns.some((c) => c.autoIncrement && pairs.some((p) => p.to === c.name)), inserts: [], updates: [], deletes: [], tooMany: false }
  const seen = new Set<string>()
  let sourceRows = 0
  let same = 0
  let inserts = 0
  let updates = 0
  const keep = (list: Cell[][], r: Cell[]) => {
    if (diff.inserts.length + diff.updates.length + diff.deletes.length >= MAX_DIFF) diff.tooMany = true
    else list.push(r)
  }
  const ssel = `SELECT ${pairs.map((p) => quoteIdent(sd, p.from)).join(', ')} FROM ${qualify(sd, src.ref)}`
  await src.s.stream(ssel, () => undefined, (rows) => {
    if (isCancelled()) throw new Error(t('취소했어요'))
    for (const r of rows) {
      sourceRows++
      const k = keyStr(r)
      if (seen.has(k)) throw new Error(t('원본 표에서 맞출 열의 값이 겹쳐요 ({key}). 겹치지 않는 열(기본 키 등)로 맞춰 주세요.', { key: r.slice(0, kc).map((v) => String(v)).join(', ') }))
      seen.add(k)
      const tg = target.get(k)
      if (!tg) {
        inserts++
        keep(diff.inserts, r)
      } else {
        target.delete(k)
        if (tg.h === hashOf(r)) same++
        else {
          updates++
          keep(diff.updates, r)
        }
      }
    }
  })
  const deletes = target.size
  for (const v of target.values()) keep(diff.deletes, v.key)

  const n = Math.max(0, Math.min(o.sample, 200))
  const fetchTarget = async (keys: Cell[][]): Promise<Map<string, Cell[]>> => {
    const out = new Map<string, Cell[]>()
    // Chunked to stay under the placeholder limit (SQL Server: 2100)
    const per = Math.max(1, Math.floor(1000 / kc))
    for (let at = 0; at < keys.length; at += per) {
      const params: Cell[] = []
      const cond = keys.slice(at, at + per).map((kv) => '(' + kv.map((v, i) => {
        if (v === null) return `${quoteIdent(dd, pairs[i].to)} IS NULL`
        params.push(v)
        return `${quoteIdent(dd, pairs[i].to)} = ${placeholder(dd, params.length)}`
      }).join(' AND ') + ')').join(' OR ')
      const r = await dst.s.query(`${dsel} WHERE ${cond}`, params, 1 << 20)
      for (const row of r.rows) out.set(keyStr(row), row)
    }
    return out
  }
  const upd = diff.updates.slice(0, n)
  const del = diff.deletes.slice(0, n)
  const tvals = await fetchTarget([...upd.map((r) => r.slice(0, kc)), ...del])
  const sample: DataDiffRow[] = [
    ...diff.inserts.slice(0, n).map((r): DataDiffRow => ({ kind: 'insert', source: r.map(shrink), target: null, changed: [] })),
    ...upd.map((r): DataDiffRow => {
      const tr = tvals.get(keyStr(r)) ?? null
      const changed = tr ? pairs.map((_, i) => i).filter((i) => i >= kc && norms[i](r[i]) !== norms[i](tr[i])) : []
      return { kind: 'update', source: r.map(shrink), target: tr ? tr.map(shrink) : null, changed }
    }),
    ...del.map((kv): DataDiffRow => {
      const tr = tvals.get(keyStr(kv)) ?? null
      return { kind: 'delete', source: null, target: tr ? tr.map(shrink) : [...kv.map(shrink), ...pairs.slice(kc).map(() => null)], changed: [] }
    }),
  ]
  return {
    diff,
    result: { columns: pairs.map((p) => p.from), targetColumns: pairs.map((p) => p.to), keyCount: kc, sourceRows, targetRows, same, inserts, updates, deletes, sample, ignored, tooMany: diff.tooMany, identity: diff.identity },
  }
}

export interface ApplyOptions {
  insert: boolean
  update: boolean
  delete: boolean
}

function changesOf(diff: DataDiff, o: ApplyOptions): { key: TableKey; deletes: RowChange[]; updates: RowChange[] } {
  const kc = diff.keyCount
  const key: TableKey = { kind: 'pk', columns: diff.pairs.slice(0, kc).map((p) => p.to) }
  const deletes: RowChange[] = o.delete ? diff.deletes.map((k) => ({ op: 'delete', key: k })) : []
  const updates: RowChange[] = o.update
    ? diff.updates.map((r) => ({ op: 'update', key: r.slice(0, kc), values: Object.fromEntries(diff.pairs.slice(kc).map((p, i) => [p.to, r[kc + i]])) }))
    : []
  return { key, deletes, updates }
}

/** Applies in one transaction (delete, update, insert); returns changed row counts */
export async function applyDiff(diff: DataDiff, dst: Session, o: ApplyOptions, isCancelled: () => boolean): Promise<{ inserted: number; updated: number; deleted: number }> {
  if (diff.tooMany) throw new Error(t('차이가 너무 많아서({n}건 넘음) 적용할 수 없어요. 데이터 옮기기를 써 주세요.', { n: MAX_DIFF }))
  const d = diff.dst.d
  if (!features(d).editRows) throw new Error(t('{db}은(는) 행을 하나씩 고칠 수 없어서 적용할 수 없어요. SQL로 만들어 직접 실행해 주세요.', { db: d }))
  const { key, deletes, updates } = changesOf(diff, o)
  const ref = diff.dst.ref
  const tn = qualify(d, ref)
  return dst.transaction(async (tx) => {
    const one = async (c: RowChange) => {
      if (isCancelled()) throw new Error(t('취소했어요'))
      const b = buildChange(d, ref, key, c)
      const n = await tx.exec(b.sql, b.params)
      if (n !== null && n !== 1) throw new Error(t('행 하나만 바뀌어야 하는데 {n}행이 바뀌어서 모두 되돌렸어요: {sql}', { n, sql: inlineParams(d, b) }))
    }
    for (const c of deletes) await one(c)
    for (const c of updates) await one(c)
    let inserted = 0
    if (o.insert && diff.inserts.length) {
      const identity = d === 'mssql' && diff.identity
      if (identity) await tx.exec(`SET IDENTITY_INSERT ${tn} ON`)
      const cols = diff.pairs.map((p) => p.to)
      const batch = d === 'mssql' ? Math.max(1, Math.floor(2000 / cols.length)) : 1000
      for (let i = 0; i < diff.inserts.length; i += batch) {
        if (isCancelled()) throw new Error(t('취소했어요'))
        inserted += await tx.insertMany(ref, cols, diff.inserts.slice(i, i + batch))
      }
      if (identity) await tx.exec(`SET IDENTITY_INSERT ${tn} OFF`)
    }
    return { inserted, updated: updates.length, deleted: deletes.length }
  })
}

export function diffSql(diff: DataDiff, o: ApplyOptions): string {
  if (diff.tooMany) throw new Error(t('차이가 너무 많아서({n}건 넘음) SQL로 만들 수 없어요. 데이터 옮기기를 써 주세요.', { n: MAX_DIFF }))
  const d = diff.dst.d
  const { key, deletes, updates } = changesOf(diff, o)
  const ref = diff.dst.ref
  const name = (r: TableRef) => [r.db, r.schema, r.table].filter(Boolean).join('.')
  const out: string[] = [`-- ${t('데이터 비교: {src} → {dst}', { src: name(diff.src.ref), dst: name(ref) })}`, `-- ${t('지우기 {d} · 고치기 {u} · 넣기 {i}', { d: deletes.length, u: updates.length, i: o.insert ? diff.inserts.length : 0 })}`]
  const tx = features(d).transactions
  if (tx && beginSql(d)) out.push(beginSql(d) + ';')
  out.push(...changesAsSql(d, ref, key, deletes).map((x) => x + ';'))
  out.push(...changesAsSql(d, ref, key, updates).map((x) => x + ';'))
  if (o.insert && diff.inserts.length) {
    const identity = d === 'mssql' && diff.identity
    if (identity) out.push(`SET IDENTITY_INSERT ${qualify(d, ref)} ON;`)
    for (const b of buildInsertMany(d, ref, diff.pairs.map((p) => p.to), diff.inserts)) out.push(inlineParams(d, b) + ';')
    if (identity) out.push(`SET IDENTITY_INSERT ${qualify(d, ref)} OFF;`)
  }
  if (tx) out.push('COMMIT;')
  return out.join('\n') + '\n'
}
