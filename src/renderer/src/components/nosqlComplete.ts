// Redis/MongoDB editors: syntax highlighting and autocomplete (Redis command names; MongoDB db.collection, methods, $operators)
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { javascriptLanguage } from '@codemirror/lang-javascript'
import { javascript } from '@codemirror/lang-javascript'
import { StreamLanguage, type StringStream } from '@codemirror/language'
import type { Extension } from '@codemirror/state'

const REDIS_COMMANDS = (
  'GET SET MGET MSET SETNX SETEX PSETEX GETSET GETDEL GETEX APPEND STRLEN INCR INCRBY INCRBYFLOAT DECR DECRBY GETRANGE SETRANGE ' +
  'DEL UNLINK EXISTS TYPE TTL PTTL EXPIRE PEXPIRE EXPIREAT PERSIST RENAME RENAMENX KEYS SCAN RANDOMKEY DUMP RESTORE OBJECT TOUCH COPY MOVE ' +
  'HGET HSET HSETNX HMGET HGETALL HDEL HEXISTS HKEYS HVALS HLEN HINCRBY HINCRBYFLOAT HSCAN HSTRLEN HRANDFIELD ' +
  'LPUSH RPUSH LPOP RPOP LRANGE LLEN LINDEX LSET LREM LTRIM LINSERT LPOS LMOVE BLPOP BRPOP ' +
  'SADD SREM SMEMBERS SISMEMBER SCARD SPOP SRANDMEMBER SINTER SUNION SDIFF SINTERSTORE SUNIONSTORE SDIFFSTORE SMOVE SSCAN ' +
  'ZADD ZREM ZRANGE ZREVRANGE ZRANGEBYSCORE ZREVRANGEBYSCORE ZCARD ZSCORE ZINCRBY ZRANK ZREVRANK ZCOUNT ZPOPMIN ZPOPMAX ZSCAN ZREMRANGEBYRANK ZREMRANGEBYSCORE ' +
  'XADD XRANGE XREVRANGE XLEN XDEL XTRIM XREAD XINFO XGROUP XACK XPENDING ' +
  'PFADD PFCOUNT PFMERGE GEOADD GEOPOS GEODIST GEOSEARCH SETBIT GETBIT BITCOUNT BITPOS ' +
  'JSON.GET JSON.SET JSON.DEL JSON.TYPE ' +
  'SELECT DBSIZE INFO PING ECHO TIME CONFIG CLIENT MEMORY SLOWLOG COMMAND FLUSHDB FLUSHALL MULTI EXEC DISCARD WATCH UNWATCH EVAL EVALSHA SCRIPT FUNCTION FCALL PUBLISH'
).split(' ')

const redisLanguage = StreamLanguage.define<{ first: boolean }>({
  startState: () => ({ first: true }),
  token(stream: StringStream, state) {
    if (stream.sol()) state.first = true
    if (stream.eatSpace()) return null
    if (state.first && (stream.match('#') || stream.match('//'))) {
      stream.skipToEnd()
      return 'comment'
    }
    const ch = stream.peek()
    if (ch === '"' || ch === "'") {
      stream.next()
      let esc = false
      let c: string | void
      while ((c = stream.next()) !== undefined) {
        if (c === ch && !esc) break
        esc = !esc && c === '\\'
      }
      state.first = false
      return 'string'
    }
    stream.match(/^\S+/)
    const word = stream.current()
    if (state.first) {
      state.first = false
      return 'keyword'
    }
    return /^-?\d+(\.\d+)?$/.test(word) ? 'number' : null
  },
})

function redisComplete(ctx: CompletionContext): CompletionResult | null {
  const line = ctx.state.doc.lineAt(ctx.pos)
  const before = line.text.slice(0, ctx.pos - line.from)
  const m = /^\s*([A-Za-z.]*)$/.exec(before)
  if (!m || (!m[1] && !ctx.explicit)) return null
  return { from: ctx.pos - m[1].length, options: REDIS_COMMANDS.map((c): Completion => ({ label: c, type: 'keyword' })), validFor: /^[A-Za-z.]*$/ }
}

const DB_METHODS = ['getCollection', 'getSiblingDB', 'getCollectionNames', 'getCollectionInfos', 'runCommand', 'adminCommand', 'createCollection', 'createView', 'dropDatabase', 'stats', 'getName', 'version', 'serverStatus']
const COLL_METHODS = [
  'find', 'findOne', 'aggregate', 'countDocuments', 'estimatedDocumentCount', 'distinct', 'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
  'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite', 'createIndex', 'createIndexes', 'dropIndex', 'dropIndexes', 'getIndexes', 'drop', 'renameCollection', 'stats',
]
const CURSOR_METHODS = ['sort', 'limit', 'skip', 'project', 'count', 'explain', 'hint', 'collation', 'maxTimeMS', 'toArray']
const OPERATORS = (
  '$eq $ne $gt $gte $lt $lte $in $nin $and $or $nor $not $exists $type $regex $elemMatch $size $all $expr $text ' +
  '$set $unset $inc $mul $push $pull $addToSet $pop $rename $setOnInsert $currentDate $min $max ' +
  '$match $group $project $sort $limit $skip $lookup $unwind $count $addFields $facet $bucket $replaceRoot $sample $out $merge ' +
  '$sum $avg $first $last $push $max $min $concat $toString $dateToString $cond $ifNull'
).split(' ')

/** MongoDB: after db. = collections and DB methods, after db.collection. = methods, after ). = cursor methods, $ = operators */
function mongoComplete(collections: () => string[]) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const op = ctx.matchBefore(/\$\w*/)
    if (op) return { from: op.from, options: OPERATORS.map((o) => ({ label: o, type: 'keyword' })), validFor: /^\$\w*$/ }
    const word = ctx.matchBefore(/[\w$]*/)
    const from = word ? word.from : ctx.pos
    const before = ctx.state.sliceDoc(Math.max(0, from - 200), from)
    if (/\bdb\.$/.test(before)) {
      return {
        from,
        options: [...collections().map((c): Completion => ({ label: /^[A-Za-z_$][\w$]*$/.test(c) ? c : `getCollection(${JSON.stringify(c)})`, type: 'class' })), ...DB_METHODS.map((m): Completion => ({ label: m, type: 'method', apply: m + '(' }))],
        validFor: /^[\w$]*$/,
      }
    }
    if (/\)\s*\.$/.test(before)) return { from, options: [...CURSOR_METHODS, ...COLL_METHODS].map((m) => ({ label: m, type: 'method', apply: m + '(' })), validFor: /^[\w$]*$/ }
    if (/\bdb\.[\w$.]+\.$/.test(before)) return { from, options: COLL_METHODS.map((m) => ({ label: m, type: 'method', apply: m + '(' })), validFor: /^[\w$]*$/ }
    return null
  }
}

export function nosqlLanguage(driver: 'redis' | 'mongodb', schema?: Record<string, string[]>): Extension[] {
  if (driver === 'redis') return [redisLanguage, redisLanguage.data.of({ autocomplete: redisComplete })]
  return [javascript(), javascriptLanguage.data.of({ autocomplete: mongoComplete(() => Object.keys(schema ?? {}).sort()) })]
}
