// Command text handling for non-SQL DBs (Redis, MongoDB): split, mask, read-only/dangerous checks
// Redis: one redis-cli style command per line; MongoDB: mongosh style db.collection.method(...), split by ; or newline
import type { Dialect } from './types'

export const isNosql = (d: Dialect): d is 'redis' | 'mongodb' => d === 'redis' || d === 'mongodb'

/** BSON types a column of a table file can become; json = nested documents and arrays */
export const IMPORT_KINDS = ['string', 'int', 'long', 'double', 'decimal', 'bool', 'date', 'objectId', 'uuid', 'json'] as const

export interface NosqlStmt {
  from: number
  to: number
  end: number
  text: string
}

/** How a collection is written in mongosh */
export const mongoCollection = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? `db.${name}` : `db.getCollection(${JSON.stringify(name)})`)

/** Same-length text with strings, comments (and MongoDB regexes) blanked */
export function maskNosql(src: string, d: Dialect): string {
  const out = src.split('')
  const blank = (a: number, b: number) => {
    // Blank newlines too, so multi-line comments/strings don't split commands
    for (let k = a; k < b && k < out.length; k++) out[k] = ' '
  }
  const n = src.length
  let i = 0
  if (d === 'redis') {
    // A leading # or // on a line is a comment; quotes don't span lines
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
    // Regex literal: a / where a value may start (after operator, bracket, comma or start)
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

/** Split commands: Redis per line; MongoDB by ; or newline outside brackets (continues if the next line starts with . or the line ends with an operator) */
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

/** redis-cli style tokenizing: whitespace, "..." (\n \t \" \\ \xHH), '...' (only \'); bytes per token */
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

export function redisTokens(line: string): string[] {
  const dec = new TextDecoder()
  return redisTokenBytes(line).map((b) => dec.decode(b))
}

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
/** Commands that need the subcommand checked: read-only subcommands */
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

const MONGO_READ = new Set([
  'find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'count', 'distinct', 'getIndexes', 'listIndexes', 'indexes', 'stats', 'dataSize', 'storageSize',
  'totalSize', 'totalIndexSize', 'explain', 'getCollectionNames', 'getCollectionInfos', 'listCollections', 'serverStatus', 'hostInfo', 'version', 'getName',
  'sort', 'limit', 'skip', 'project', 'projection', 'toArray', 'pretty', 'hint', 'maxTimeMS', 'collation', 'batchSize', 'comment', 'getCollection', 'getSiblingDB', 'aggregate', 'runCommand', 'adminCommand',
])
const MONGO_READ_COMMANDS = new Set(['ping', 'buildinfo', 'serverstatus', 'dbstats', 'collstats', 'listcollections', 'listindexes', 'count', 'distinct', 'find', 'aggregate', 'hello', 'ismaster', 'connectionstatus', 'listdatabases', 'getparameter', 'hostinfo', 'currentop', 'top', 'replsetgetstatus', 'getcmdlineopts', 'usersinfo', 'rolesinfo', 'explain', 'getlog', 'validate', 'dbhash', 'datasize'])

function mongoMethods(text: string): string[] {
  const m = maskNosql(text, 'mongodb')
  return [...m.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*\(/g)].map((x) => x[1])
}

/** Whether the command only reads; used to block writes on read-only connections */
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
  // aggregate with $out/$merge, and write commands via runCommand
  if (methods.includes('aggregate') && /["']?\$(out|merge)["']?\s*:/.test(text)) return false
  if (methods.includes('runCommand') || methods.includes('adminCommand')) {
    const k = /(?:runCommand|adminCommand)\s*\(\s*(?:\{\s*["']?([A-Za-z]+)|["']([A-Za-z]+)["'])/.exec(text)
    const name = (k?.[1] ?? k?.[2] ?? '').toLowerCase()
    if (!MONGO_READ_COMMANDS.has(name)) return false
    if ((name === 'aggregate' || name === 'explain') && /\$(out|merge)/.test(text)) return false
  }
  return true
}

/** Commands needing confirmation: clearing/modifying everything, dropping collections/DBs, FLUSHDB, etc. */
export function isDangerousCommand(text: string, d: Dialect): boolean {
  if (d === 'redis') {
    const [cmd, sub] = redisHead(text)
    return REDIS_DANGER.has(cmd) || (REDIS_DANGER_SUB[cmd]?.includes(sub) ?? false)
  }
  const methods = mongoMethods(text)
  if (methods.some((x) => x === 'drop' || x === 'dropDatabase' || x === 'dropIndexes')) return true
  const m = maskNosql(text, 'mongodb')
  return /\.\s*(deleteMany|updateMany|remove|replaceMany)\s*\(\s*(\{\s*\}\s*)?[,)]/.test(m)
}

/** First word, uppercased (Redis command name; first MongoDB method) */
export function firstCommand(text: string, d: Dialect): string {
  if (d === 'redis') return redisHead(text)[0]
  return (mongoMethods(text)[0] ?? '').toUpperCase()
}
