// Tables run in the SQL editor, per connection/DB/schema, so autocomplete can list them first
const KEY = 'dboard.tableUse'
const HALF_LIFE = 14 * 86_400_000
const MAX_TABLES = 200
const MAX_SCOPES = 100

/** [times used, last used] */
type Entry = [number, number]
type Store = Record<string, Record<string, Entry>>

function read(): Store {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

const score = ([n, at]: Entry, now: number) => n * Math.pow(0.5, Math.max(0, now - at) / HALF_LIFE)

export function recordTableUse(scope: string, tables: string[], now = Date.now()) {
  if (!tables.length) return
  const all = read()
  const m = (all[scope] ??= {})
  for (const name of new Set(tables.map((x) => x.toLowerCase()))) m[name] = [(m[name]?.[0] ?? 0) + 1, now]
  const keep = Object.entries(m).sort((a, b) => score(b[1], now) - score(a[1], now)).slice(0, MAX_TABLES)
  all[scope] = Object.fromEntries(keep)
  // Drop the least recently used scopes
  const scopes = Object.entries(all).sort((a, b) => Math.max(0, ...Object.values(b[1]).map((e) => e[1])) - Math.max(0, ...Object.values(a[1]).map((e) => e[1])))
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(scopes.slice(0, MAX_SCOPES))))
  } catch {
    // Storage full: not worth an error
  }
}

/** Lower-case table name → completion boost (0.5–1.9, below the 2 given to columns of tables in the statement) */
export function tableBoosts(scope: string, now = Date.now()): Record<string, number> {
  const m = read()[scope]
  if (!m) return {}
  const list = Object.entries(m).map(([k, e]) => [k, score(e, now)] as const).filter(([, s]) => s > 0.05).sort((a, b) => b[1] - a[1]).slice(0, 30)
  const top = list[0]?.[1] ?? 1
  return Object.fromEntries(list.map(([k, s]) => [k, Math.round((0.5 + (1.4 * s) / top) * 100) / 100]))
}
