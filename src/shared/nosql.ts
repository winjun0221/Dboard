// SQL이 아닌 DB(Redis·MongoDB)의 명령 글: 나누기·가리기·읽기 전용/위험 판단 (화면·메인이 같이 쓴다)
// Redis = redis-cli처럼 한 줄에 명령 하나, MongoDB = mongosh처럼 db.컬렉션.메서드(…) (; 또는 줄바꿈으로 나눔)
import type { Dialect } from './types'

export const isNosql = (d: Dialect): d is 'redis' | 'mongodb' => d === 'redis' || d === 'mongodb'

export interface NosqlStmt {
  from: number
  to: number
  end: number
  text: string
}

/** 같은 길이의 글: 문자열·주석(·MongoDB 정규식)은 공백으로 */
export function maskNosql(src: string, d: Dialect): string {
  const out = src.split('')
  const blank = (a: number, b: number) => {
    // 줄바꿈도 공백으로 (여러 줄 주석·문자열 안의 줄바꿈에서 명령을 나누지 않게)
    for (let k = a; k < b && k < out.length; k++) out[k] = ' '
  }
  const n = src.length
  let i = 0
  if (d === 'redis') {
    // 줄 처음의 # 또는 // = 주석, 따옴표는 줄을 넘지 않는다
    let lineStart = true
    while (i < n) {
      const c = src[i]
      if (c === '\n') {
        lineStart = true
        i++
        continue
      }
      if (lineStart && /\s/.test(c)) {
        i++
        continue
      }
      if (lineStart && (c === '#' || (c === '/' && src[i + 1] === '/'))) {
        let j = i
        while (j < n && src[j] !== '\n') j++
        blank(i, j)
        i = j
        continue
      }
      lineStart = false
      if (c === '"' || c === "'") {
        let j = i + 1
        while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1
        const e = Math.min(n, src[j] === c ? j + 1 : j)
        blank(i, e)
        i = e
        continue
      }
      i++
    }
    return out.join('')
  }
  // MongoDB (JS): 문자열 '…' "…" `…`, 주석 // /* */, 정규식 /…/
  let prev = ''
  while (i < n) {
    const c = src[i]
    const c2 = src[i + 1]
    if (c === '/' && c2 === '/') {
      let j = i
      while (j < n && src[j] !== '\n') j++
      blank(i, j)
      i = j
      continue
    }
    if (c === '/' && c2 === '*') {
      const e = src.indexOf('*/', i + 2)
      const j = e < 0 ? n : e + 2
      blank(i, j)
      i = j
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < n && src[j] !== c && (c === '`' || src[j] !== '\n')) j += src[j] === '\\' ? 2 : 1
      const e = Math.min(n, j + 1)
      blank(i, e)
      i = e
      prev = '"'
      continue
    }
    // 정규식: 값이 올 자리(앞이 연산자·괄호·쉼표·시작)의 /
    if (c === '/' && (prev === '' || /[(,:[!&|?{};=]/.test(prev))) {
      let j = i + 1
      let cls = false
      while (j < n && src[j] !== '\n' && (cls || src[j] !== '/')) {
        if (src[j] === '\\') j++
        else if (src[j] === '[') cls = true
        else if (src[j] === ']') cls = false
        j++
      }
      if (src[j] === '/') {
        j++
        while (j < n && /[a-z]/i.test(src[j])) j++
        blank(i, j)
        i = j
        prev = '"'
        continue
      }
    }
    if (!/\s/.test(c)) prev = c
    i++
  }
  return out.join('')
}

/** 명령 나누기: Redis는 줄마다, MongoDB는 ; 또는 괄호 밖 줄바꿈 (다음 줄이 .으로 시작하거나 줄이 연산자로 끝나면 이어짐) */
export function splitNosql(src: string, d: Dialect): NosqlStmt[] {
  const m = maskNosql(src, d)
  const out: NosqlStmt[] = []
  const push = (a: number, b: number, end: number) => {
    let x = a
    let y = b
    while (x < y && /\s/.test(src[x])) x++
    while (y > x && /\s/.test(src[y - 1])) y--
    if (m.slice(x, y).trim()) out.push({ from: x, to: y, end: Math.max(end, y), text: src.slice(x, y) })
  }
  const n = src.length
  if (d === 'redis') {
    let start = 0
    for (let i = 0; i <= n; i++) {
      if (i === n || src[i] === '\n') {
        push(start, i, i)
        start = i + 1
      }
    }
    return out
  }
  let start = 0
  let depth = 0
  for (let i = 0; i < n; i++) {
    const c = m[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1)
    else if (c === ';' && depth === 0) {
      push(start, i, i + 1)
      start = i + 1
    } else if (c === '\n' && depth === 0) {
      const before = m.slice(start, i).trimEnd()
      if (!before.trim()) continue
      if (/[.,([{+\-*/=:?&|!<>]$/.test(before)) continue
      const after = /\S/.exec(m.slice(i))
      if (after && /[.)\]}?:]/.test(after[0])) continue
      push(start, i, i)
      start = i + 1
    }
  }
  push(start, n, n)
  return out
}

// ───────── Redis ─────────

/** redis-cli처럼 낱말 나누기: 공백, "…"(\n \t \" \\ \xHH), '…'(\'만). 낱말마다 바이트 (\xHH는 그 바이트 그대로) */
export function redisTokenBytes(line: string): Uint8Array[] {
  const enc = new TextEncoder()
  const out: Uint8Array[] = []
  let i = 0
  const n = line.length
  while (i < n) {
    while (i < n && /\s/.test(line[i])) i++
    if (i >= n) break
    const tok: number[] = []
    const put = (ch: string) => {
      for (const b of enc.encode(ch)) tok.push(b)
    }
    let quoted = false
    while (i < n && !/\s/.test(line[i])) {
      const c = line[i]
      if (c === '"' || c === "'") {
        quoted = true
        i++
        while (i < n && line[i] !== c) {
          if (line[i] === '\\' && i + 1 < n) {
            const e = line[i + 1]
            if (c === "'") {
              if (e === "'") {
                put("'")
                i += 2
                continue
              }
            } else if (e === 'x' && /^[0-9a-fA-F]{2}$/.test(line.slice(i + 2, i + 4))) {
              tok.push(parseInt(line.slice(i + 2, i + 4), 16))
              i += 4
              continue
            } else {
              put(({ n: '\n', r: '\r', t: '\t', b: '\b', a: '\x07' } as Record<string, string>)[e] ?? e)
              i += 2
              continue
            }
          }
          const cp = line.codePointAt(i)!
          const ch = String.fromCodePoint(cp)
          put(ch)
          i += ch.length
        }
        if (line[i] !== c) throw new Error('Unbalanced quotes')
        i++
      } else {
        const ch = String.fromCodePoint(line.codePointAt(i)!)
        put(ch)
        i += ch.length
      }
    }
    if (tok.length || quoted) out.push(Uint8Array.from(tok))
  }
  return out
}

/** 낱말 나누기 (글자로) */
export function redisTokens(line: string): string[] {
  const dec = new TextDecoder()
  return redisTokenBytes(line).map((b) => dec.decode(b))
}

/** 값을 redis-cli 낱말로 (공백·따옴표·특수 글자가 있으면 "…") */
export function redisQuote(v: string): string {
  if (v !== '' && /^[^\s"'\\#]+$/.test(v) && !/[\x00-\x1f\x7f]/.test(v)) return v
  return '"' + v.replace(/[\\"]/g, (c) => '\\' + c).replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0')) + '"'
}

const REDIS_READ = new Set(
  (
    'GET MGET STRLEN GETRANGE SUBSTR EXISTS TYPE TTL PTTL EXPIRETIME PEXPIRETIME KEYS SCAN RANDOMKEY DBSIZE DUMP OBJECT TOUCH ' +
    'HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSCAN HSTRLEN HRANDFIELD HTTL HPTTL ' +
    'LRANGE LLEN LINDEX LPOS SMEMBERS SISMEMBER SMISMEMBER SCARD SSCAN SRANDMEMBER SINTER SUNION SDIFF SINTERCARD ' +
    'ZRANGE ZRANGEBYSCORE ZREVRANGE ZREVRANGEBYSCORE ZRANGEBYLEX ZREVRANGEBYLEX ZCARD ZSCORE ZMSCORE ZRANK ZREVRANK ZCOUNT ZLEXCOUNT ZSCAN ZRANDMEMBER ZINTER ZUNION ZDIFF ZINTERCARD ' +
    'XRANGE XREVRANGE XLEN XINFO XPENDING XREAD GETBIT BITCOUNT BITPOS BITFIELD_RO PFCOUNT GEOPOS GEODIST GEOHASH GEOSEARCH GEORADIUS_RO GEORADIUSBYMEMBER_RO LCS SORT_RO ' +
    'JSON.GET JSON.MGET JSON.TYPE JSON.OBJKEYS JSON.OBJLEN JSON.ARRLEN JSON.STRLEN JSON.RESP ' +
    'INFO PING ECHO TIME LASTSAVE ROLE COMMAND SELECT LOLWUT'
  ).split(' '),
)
/** 하위 명령까지 봐야 하는 명령: 읽기만 하는 하위 명령 */
const REDIS_READ_SUB: Record<string, string[]> = {
  CONFIG: ['GET'],
  CLIENT: ['LIST', 'INFO', 'GETNAME', 'ID'],
  MEMORY: ['USAGE', 'STATS', 'DOCTOR', 'MALLOC-STATS'],
  SLOWLOG: ['GET', 'LEN'],
  FUNCTION: ['LIST', 'STATS', 'DUMP'],
  SCRIPT: ['EXISTS'],
  CLUSTER: ['INFO', 'NODES', 'SLOTS', 'SHARDS', 'MYID', 'KEYSLOT', 'COUNTKEYSINSLOT'],
  LATENCY: ['LATEST', 'HISTORY', 'DOCTOR'],
  ACL: ['WHOAMI', 'LIST', 'USERS', 'CAT', 'GETUSER'],
  PUBSUB: ['CHANNELS', 'NUMSUB', 'NUMPAT', 'SHARDCHANNELS', 'SHARDNUMSUB'],
}
const REDIS_DANGER = new Set(['FLUSHDB', 'FLUSHALL', 'SHUTDOWN', 'SWAPDB', 'DEBUG', 'KEYS', 'REPLICAOF', 'SLAVEOF', 'FAILOVER', 'MIGRATE'])
const REDIS_DANGER_SUB: Record<string, string[]> = { CONFIG: ['SET', 'RESETSTAT', 'REWRITE'], SCRIPT: ['FLUSH'], FUNCTION: ['FLUSH', 'DELETE', 'RESTORE'], CLUSTER: ['RESET', 'FAILOVER', 'FORGET'], CLIENT: ['KILL'], ACL: ['DELUSER', 'SETUSER'] }

function redisHead(text: string): [string, string] {
  let t: string[]
  try {
    t = redisTokens(maskComments(text))
  } catch {
    return ['', '']
  }
  return [(t[0] ?? '').toUpperCase(), (t[1] ?? '').toUpperCase()]
}
const maskComments = (text: string) => text.replace(/^\s*(#|\/\/).*$/gm, '')

// ───────── MongoDB ─────────

const MONGO_READ = new Set([
  'find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'count', 'distinct', 'getIndexes', 'listIndexes', 'indexes', 'stats', 'dataSize', 'storageSize',
  'totalSize', 'totalIndexSize', 'explain', 'getCollectionNames', 'getCollectionInfos', 'listCollections', 'serverStatus', 'hostInfo', 'version', 'getName',
  'sort', 'limit', 'skip', 'project', 'projection', 'toArray', 'pretty', 'hint', 'maxTimeMS', 'collation', 'batchSize', 'comment', 'getCollection', 'getSiblingDB', 'aggregate', 'runCommand', 'adminCommand',
])
const MONGO_READ_COMMANDS = new Set(['ping', 'buildinfo', 'serverstatus', 'dbstats', 'collstats', 'listcollections', 'listindexes', 'count', 'distinct', 'find', 'aggregate', 'hello', 'ismaster', 'connectionstatus', 'listdatabases', 'getparameter', 'hostinfo', 'currentop', 'top', 'replsetgetstatus', 'getcmdlineopts', 'usersinfo', 'rolesinfo', 'explain', 'getlog', 'validate', 'dbhash', 'datasize'])

/** MongoDB 문장에서 부르는 메서드 이름들 (.이름( 또는 db.이름() */
function mongoMethods(text: string): string[] {
  const m = maskNosql(text, 'mongodb')
  return [...m.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*\(/g)].map((x) => x[1])
}

/** 바꾸지 않는(읽기만 하는) 명령인지 — 읽기 전용 접속에서 막을지 */
export function isReadOnlyCommand(text: string, d: Dialect): boolean {
  if (d === 'redis') {
    const [cmd, sub] = redisHead(text)
    if (!cmd) return true
    if (REDIS_READ.has(cmd)) return true
    return REDIS_READ_SUB[cmd]?.includes(sub) ?? false
  }
  const m = maskNosql(text, 'mongodb').trim()
  if (/^(show|use)\b/.test(m) || /^(db|rs|sh)\s*$/.test(m)) return true
  const methods = mongoMethods(text)
  if (methods.length === 0) return false
  if (!methods.every((x) => MONGO_READ.has(x))) return false
  // aggregate의 $out·$merge, runCommand의 쓰기 명령
  if (methods.includes('aggregate') && /["']?\$(out|merge)["']?\s*:/.test(text)) return false
  if (methods.includes('runCommand') || methods.includes('adminCommand')) {
    const k = /(?:runCommand|adminCommand)\s*\(\s*(?:\{\s*["']?([A-Za-z]+)|["']([A-Za-z]+)["'])/.exec(text)
    const name = (k?.[1] ?? k?.[2] ?? '').toLowerCase()
    if (!MONGO_READ_COMMANDS.has(name)) return false
    if ((name === 'aggregate' || name === 'explain') && /\$(out|merge)/.test(text)) return false
  }
  return true
}

/** 확인을 받아야 하는 명령: 전체 지우기·고치기, 컬렉션·DB 지우기, FLUSHDB 등 */
export function isDangerousCommand(text: string, d: Dialect): boolean {
  if (d === 'redis') {
    const [cmd, sub] = redisHead(text)
    return REDIS_DANGER.has(cmd) || (REDIS_DANGER_SUB[cmd]?.includes(sub) ?? false)
  }
  const methods = mongoMethods(text)
  if (methods.some((x) => x === 'drop' || x === 'dropDatabase' || x === 'dropIndexes')) return true
  // 조건이 빈 deleteMany·updateMany·remove
  const m = maskNosql(text, 'mongodb')
  return /\.\s*(deleteMany|updateMany|remove|replaceMany)\s*\(\s*(\{\s*\}\s*)?[,)]/.test(m)
}

/** 첫 낱말 (Redis 명령 이름 / MongoDB 마지막이 아닌 첫 메서드) — 대문자 */
export function firstCommand(text: string, d: Dialect): string {
  if (d === 'redis') return redisHead(text)[0]
  return (mongoMethods(text)[0] ?? '').toUpperCase()
}
