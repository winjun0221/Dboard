// Fake test data: pick a generator from column type/name (guessGen); seeded (mulberry32) so the same seed gives the same values
// Shared by renderer (settings) and main (execution); main reads FK values and sequence starts from the DB
import { kindOf } from './compare'
import type { Cell, DesignColumn, Dialect } from './types'

export type GenKind =
  | 'skip' | 'null' | 'sequence' | 'int' | 'decimal' | 'bool' | 'date' | 'datetime' | 'time' | 'uuid' | 'json'
  | 'name' | 'firstName' | 'email' | 'phone' | 'city' | 'address' | 'company' | 'word' | 'sentence' | 'list' | 'fixed' | 'fk'

export const GEN_KINDS: readonly GenKind[] = ['skip', 'null', 'sequence', 'int', 'decimal', 'bool', 'date', 'datetime', 'time', 'uuid', 'json', 'name', 'firstName', 'email', 'phone', 'city', 'address', 'company', 'word', 'sentence', 'list', 'fixed', 'fk']

export interface ColumnGen {
  column: string
  kind: GenKind
  /** int/decimal: range; date/datetime: 'YYYY-MM-DD' range */
  min: string
  max: string
  scale: number
  /** list: comma-separated values; fixed: that value */
  text: string
  /** Percentage of NULLs (0-100) */
  nullPct: number
  /** Keep values distinct (primary key/UNIQUE); text values get a number suffix */
  unique: boolean
  /** Max text length (VARCHAR(n); 0 = none) */
  maxLen: number
}

export interface FakeSpec {
  rows: number
  seed: number
  locale: 'ko' | 'en'
  columns: ColumnGen[]
}

/** Supplied by main from the DB: per-FK rows of referenced key values (multi-column FKs pick from the same row) and sequence start values */
export interface FakeContext {
  /** FK name → rows of the referenced columns' values */
  fkRows: Record<string, Cell[][]>
  /** Column → [FK name, column index within that FK] */
  fkCol: Record<string, [string, number]>
  seqStart: Record<string, number>
}

/** Same seed → same sequence in [0, 1) */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const KO_LAST = '김 이 박 최 정 강 조 윤 장 임 한 오 서 신 권 황 안 송 류 전 홍 고 문 양 손'.split(' ') // i18n-ignore
const KO_FIRST = '민준 서연 도윤 서윤 시우 지우 하준 하은 주원 지호 지유 수아 예준 윤서 건우 채원 현우 지민 우진 다은 선우 서현 연우 예린 유준 수빈 정우 지아 승현 소율'.split(' ') // i18n-ignore
const EN_FIRST = 'James Mary John Patricia Robert Jennifer Michael Linda William Elizabeth David Barbara Richard Susan Joseph Jessica Thomas Sarah Daniel Karen Olivia Liam Emma Noah Ava'.split(' ')
const EN_LAST = 'Smith Johnson Williams Brown Jones Garcia Miller Davis Rodriguez Martinez Hernandez Lopez Gonzalez Wilson Anderson Thomas Taylor Moore Jackson Martin Lee Clark Lewis Walker Young'.split(' ')
const KO_CITY = '서울 부산 대구 인천 광주 대전 울산 세종 수원 창원 고양 용인 성남 청주 전주 천안 제주 포항 김해 원주'.split(' ') // i18n-ignore
const EN_CITY = ['New York', 'London', 'Tokyo', 'Paris', 'Berlin', 'Sydney', 'Toronto', 'Seoul', 'Singapore', 'Madrid', 'Chicago', 'Boston', 'Seattle', 'Dublin', 'Vienna', 'Austin', 'Denver', 'Oslo', 'Lisbon', 'Prague']
const KO_STREET = '테헤란로 세종대로 강남대로 해운대로 중앙로 동성로 금남로 대학로 을지로 종로 올림픽로 판교로 원미로 수성로 둔산로'.split(' ') // i18n-ignore
const EN_STREET = ['Main St', 'Oak Ave', 'Pine St', 'Maple Ave', 'Cedar Rd', 'Elm St', 'Park Ave', 'Lake Dr', 'Hill Rd', 'River Rd', 'Sunset Blvd', 'Broadway']
const KO_CO_A = '한빛 새솔 다온 푸른 미래 가온 하늘 누리 빛나 온새 한결 다솜 늘봄 해솔 아라'.split(' ') // i18n-ignore
const KO_CO_B = '전자 상사 물산 소프트 테크 식품 건설 유통 제약 에너지 미디어 로직스'.split(' ') // i18n-ignore
const EN_CO_A = 'Acme Globex Initech Umbrella Stark Wayne Hooli Vandelay Soylent Cyberdyne Massive Pied Aperture Tyrell Wonka'.split(' ')
const EN_CO_B = 'Inc. Ltd. Corp. Group Labs Systems Holdings Partners'.split(' ')
const KO_WORD = '사과 바다 하늘 구름 나무 바람 시간 노래 책 길 별 강 산 꽃 마음 소리 빛 물 숲 봄 여름 가을 겨울 친구 학교 도시 시장 커피 우유 빵 고양이 강아지 기차 자전거'.split(' ') // i18n-ignore
const EN_WORD = 'apple ocean sky cloud tree wind time song book road star river mountain flower heart sound light water forest spring summer autumn winter friend school city market coffee milk bread cat dog train bicycle'.split(' ')

const pick = <T>(rng: () => number, list: readonly T[]): T => list[Math.floor(rng() * list.length)]
const pad2 = (n: number) => String(n).padStart(2, '0')
const dayMs = 86_400_000

function parseDay(s: string, fallback: number): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s.trim())
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : fallback
}
const fmtDay = (ms: number) => {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

export function guessGen(d: Dialect, col: DesignColumn, o: { fk: boolean; unique: boolean; pk: boolean }): ColumnGen {
  const base: ColumnGen = { column: col.name, kind: 'word', min: '', max: '', scale: 0, text: '', nullPct: 0, unique: o.unique || o.pk, maxLen: 0 }
  // Auto-numbered (IDENTITY/AUTO_INCREMENT/SERIAL/sequence default) and computed columns are filled by the DB
  if (col.generated || col.autoIncrement || /nextval\s*\(|next value for|\.nextval\b/i.test(col.default)) return { ...base, kind: 'skip' }
  if (o.fk) return { ...base, kind: 'fk' }
  const { kind, args } = kindOf(d, col.type)
  const n = col.name.toLowerCase()
  const len = Number(/^\s*(\d+)/.exec(args)?.[1] ?? 0)
  if (['tinyint', 'smallint', 'int', 'bigint'].includes(kind)) {
    // MySQL TINYINT(1) is used as a boolean
    if (kind === 'tinyint' && args.trim() === '1') return { ...base, kind: 'bool' }
    if (o.pk || (o.unique && /(^|_)id$/.test(n))) return { ...base, kind: 'sequence', min: '1' }
    return { ...base, kind: 'int', min: kind === 'tinyint' ? '0' : '1', max: kind === 'tinyint' ? '100' : '1000' }
  }
  if (kind === 'decimal' || kind === 'real' || kind === 'double') {
    const scale = Number(/,\s*(\d+)/.exec(args)?.[1] ?? (kind === 'decimal' ? 0 : 2))
    return { ...base, kind: 'decimal', min: '0', max: '1000', scale }
  }
  if (kind === 'bool') return { ...base, kind: 'bool' }
  if (kind === 'date') return { ...base, kind: 'date', min: '2020-01-01', max: '2025-12-31' }
  if (kind === 'datetime' || kind === 'tz') return { ...base, kind: 'datetime', min: '2020-01-01', max: '2025-12-31' }
  if (kind === 'time') return { ...base, kind: 'time' }
  if (kind === 'uuid') return { ...base, kind: 'uuid' }
  if (kind === 'json') return { ...base, kind: 'json' }
  if (kind === 'binary') return { ...base, kind: col.nullable ? 'null' : 'skip' }
  const g = { ...base, maxLen: len }
  if (/e-?mail|메일/.test(n)) return { ...g, kind: 'email' } // i18n-ignore
  if (/phone|tel|mobile|fax|전화|휴대/.test(n)) return { ...g, kind: 'phone' } // i18n-ignore
  if (/city|도시/.test(n)) return { ...g, kind: 'city' } // i18n-ignore
  if (/addr|주소/.test(n)) return { ...g, kind: 'address' } // i18n-ignore
  if (/company|corp|org|회사|기업/.test(n)) return { ...g, kind: 'company' } // i18n-ignore
  if (/^(first_?name|given_?name|fname)$/.test(n)) return { ...g, kind: 'firstName' }
  if (/name|이름|성명/.test(n)) return { ...g, kind: 'name' } // i18n-ignore
  if (/desc|memo|note|comment|content|body|text|title|subject|설명|내용|제목|메모/.test(n)) return { ...g, kind: 'sentence' } // i18n-ignore
  if (/status|state|type|kind|category|level|grade|상태|종류|분류/.test(n)) return { ...g, kind: 'list', text: 'new, active, done' } // i18n-ignore
  if (/uuid|guid/.test(n)) return { ...g, kind: 'uuid' }
  return { ...g, kind: 'word' }
}

/** DBs with a real boolean type (others use 1/0) */
const BOOL_TYPE = new Set<Dialect>(['postgres', 'duckdb', 'mssql', 'clickhouse'])

function uuid(rng: () => number): string {
  const h = Array.from({ length: 32 }, () => Math.floor(rng() * 16).toString(16))
  h[12] = '4'
  h[16] = '89ab'[Math.floor(rng() * 4)]
  const s = h.join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`
}

/** Rows start..start+count-1 (same seed and start → same values); column order = spec.columns that are not 'skip' */
export function generateRows(d: Dialect, spec: FakeSpec, ctx: FakeContext, start: number, count: number): Cell[][] {
  const cols = spec.columns.filter((c) => c.kind !== 'skip')
  const out: Cell[][] = []
  const ko = spec.locale === 'ko'
  for (let i = start; i < start + count; i++) {
    // Seed per row, so a row has the same values whichever batch generates it
    const rng = makeRng((spec.seed * 2654435761 + i * 40503) >>> 0)
    // Referenced row picked per FK for this row (all columns of one FK share the row)
    const fkPick = new Map<string, Cell[] | null>()
    for (const [group, rows] of Object.entries(ctx.fkRows)) fkPick.set(group, rows.length ? rows[Math.floor(rng() * rows.length)] : null)
    const row: Cell[] = []
    for (const c of cols) {
      if (c.nullPct > 0 && c.kind !== 'sequence' && !c.unique && rng() * 100 < c.nullPct) {
        row.push(null)
        continue
      }
      let v: Cell
      if (c.kind === 'fk') {
        const g = ctx.fkCol[c.column]
        v = g ? (fkPick.get(g[0])?.[g[1]] ?? null) : null
      } else v = value(d, c, rng, i, ctx, ko)
      if (typeof v === 'string' && c.unique && ['name', 'firstName', 'city', 'address', 'company', 'word', 'sentence', 'phone', 'list'].includes(c.kind)) v = `${v} ${i + 1}`
      if (typeof v === 'string' && c.maxLen > 0 && v.length > c.maxLen) v = c.unique ? v.slice(0, Math.max(0, c.maxLen - String(i + 1).length)) + String(i + 1) : v.slice(0, c.maxLen)
      row.push(v)
    }
    out.push(row)
  }
  return out
}

function value(d: Dialect, c: ColumnGen, rng: () => number, i: number, ctx: FakeContext, ko: boolean): Cell {
  const num = (s: string, f: number) => (s.trim() !== '' && Number.isFinite(Number(s)) ? Number(s) : f)
  switch (c.kind) {
    case 'null': return null
    case 'sequence': return (ctx.seqStart[c.column] ?? num(c.min, 1)) + i
    case 'int': {
      const lo = Math.ceil(num(c.min, 1))
      const hi = Math.floor(num(c.max, 1000))
      return lo + Math.floor(rng() * (Math.max(lo, hi) - lo + 1))
    }
    case 'decimal': {
      const lo = num(c.min, 0)
      const hi = num(c.max, 1000)
      return (lo + rng() * (Math.max(lo, hi) - lo)).toFixed(Math.max(0, Math.min(10, c.scale)))
    }
    case 'bool': {
      const b = rng() < 0.5
      return BOOL_TYPE.has(d) ? b : b ? 1 : 0
    }
    case 'date':
    case 'datetime': {
      const lo = parseDay(c.min, Date.UTC(2020, 0, 1))
      const hi = parseDay(c.max, Date.UTC(2025, 11, 31))
      const day = lo + Math.floor(rng() * (Math.floor((Math.max(lo, hi) - lo) / dayMs) + 1)) * dayMs
      if (c.kind === 'date') return fmtDay(day)
      return `${fmtDay(day)} ${pad2(Math.floor(rng() * 24))}:${pad2(Math.floor(rng() * 60))}:${pad2(Math.floor(rng() * 60))}`
    }
    case 'time': return `${pad2(Math.floor(rng() * 24))}:${pad2(Math.floor(rng() * 60))}:${pad2(Math.floor(rng() * 60))}`
    case 'uuid': return uuid(rng)
    case 'json': return JSON.stringify({ n: i + 1, tag: pick(rng, EN_WORD) })
    case 'name': return ko ? pick(rng, KO_LAST) + pick(rng, KO_FIRST) : `${pick(rng, EN_FIRST)} ${pick(rng, EN_LAST)}`
    case 'firstName': return ko ? pick(rng, KO_FIRST) : pick(rng, EN_FIRST)
    case 'email': {
      const local = `${pick(rng, EN_FIRST)}.${pick(rng, EN_LAST)}`.toLowerCase()
      return `${local}${c.unique ? i + 1 : Math.floor(rng() * 1000)}@example.com`
    }
    case 'phone': {
      const n4 = () => String(Math.floor(rng() * 10000)).padStart(4, '0')
      return ko ? `010-${n4()}-${n4()}` : `555-${String(Math.floor(rng() * 1000)).padStart(3, '0')}-${n4()}`
    }
    case 'city': return ko ? pick(rng, KO_CITY) : pick(rng, EN_CITY)
    case 'address': return ko ? `${pick(rng, KO_CITY)} ${pick(rng, KO_STREET)} ${1 + Math.floor(rng() * 300)}` : `${1 + Math.floor(rng() * 9000)} ${pick(rng, EN_STREET)}, ${pick(rng, EN_CITY)}`
    case 'company': return ko ? `(주)${pick(rng, KO_CO_A)}${pick(rng, KO_CO_B)}` : `${pick(rng, EN_CO_A)} ${pick(rng, EN_CO_B)}` // i18n-ignore
    case 'word': return ko ? pick(rng, KO_WORD) : pick(rng, EN_WORD)
    case 'sentence': {
      const words = ko ? KO_WORD : EN_WORD
      const n = 3 + Math.floor(rng() * 6)
      const s = Array.from({ length: n }, () => pick(rng, words)).join(' ')
      return ko ? s + '.' : s[0].toUpperCase() + s.slice(1) + '.'
    }
    case 'list': {
      const items = c.text.split(',').map((x) => x.trim()).filter(Boolean)
      return items.length ? pick(rng, items) : null
    }
    case 'fixed': return c.text
    default: return null
  }
}
