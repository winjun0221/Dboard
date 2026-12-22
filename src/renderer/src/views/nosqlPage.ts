import type { Cell, TableData } from '../../../shared/types'

/** Joins the next page on. MongoDB pages can have other fields, or the same ones in another order */
export function joinPages(a: TableData, b: TableData): TableData {
  const columns = [...a.columns]
  const at = new Map(columns.map((c, i) => [c.name, i]))
  const place = b.columns.map((c) => {
    const i = at.get(c.name)
    if (i === undefined) {
      at.set(c.name, columns.length)
      return columns.push(c) - 1
    }
    if (!columns[i].type) columns[i] = c
    return i
  })
  const wide = <T,>(row: T[], empty: T): T[] => [...row, ...Array<T>(columns.length - row.length).fill(empty)]
  const moved = <T,>(row: T[], empty: T): T[] => {
    const out = Array<T>(columns.length).fill(empty)
    row.forEach((v, i) => (out[place[i]] = v))
    return out
  }
  return {
    ...b,
    columns,
    rows: [...a.rows.map((r) => wide<Cell>(r, null)), ...b.rows.map((r) => moved<Cell>(r, null))],
    nosql: b.nosql && {
      ...b.nosql,
      ids: [...(a.nosql?.ids ?? []), ...b.nosql.ids],
      kinds: b.nosql.kinds && [...(a.nosql?.kinds ?? []).map((r) => wide(r, '')), ...b.nosql.kinds.map((r) => moved(r, ''))],
    },
  }
}
