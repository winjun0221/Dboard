// Parses mongosh statements without eval: db.coll.method(args).sort(...).limit(...), db.getCollection('name'), db.runCommand({...}), show dbs, use name
// Values are JS object text (unquoted keys, single quotes, trailing commas, regex) plus shell functions like ObjectId(), ISODate(), NumberLong()
import { Binary, BSONRegExp, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID } from 'mongodb'
import { t } from '../../shared/i18n'

export type Step = { prop: string } | { call: unknown[] }
export type Statement = { kind: 'show'; what: string } | { kind: 'use'; db: string } | { kind: 'chain'; steps: Step[] }

type Tok = { k: 'id' | 'num' | 'str' | 're' | 'p'; v: string; flags?: string; at: number }

function lex(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  const n = src.length
  const valueSpot = () => {
    const p = out[out.length - 1]
    return !p || (p.k === 'p' && /[(,:[{!&|?=]/.test(p.v))
  }
  while (i < n) {
    const c = src[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2)
      i = e < 0 ? n : e + 2
      continue
    }
    const at = i
    if (c === '"' || c === "'" || c === '`') {
      let v = ''
      i++
      while (i < n && src[i] !== c) {
        if (src[i] === '\\') {
          const e = src[i + 1]
          if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
            v += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16))
            i += 6
            continue
          }
          if (e === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(i + 2, i + 4))) {
            v += String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16))
            i += 4
            continue
          }
          v += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' } as Record<string, string>)[e] ?? e
          i += 2
          continue
        }
        if (c === '`' && src[i] === '$' && src[i + 1] === '{') throw new Error(t('MongoDB 문장: 템플릿 글 안의 ${…}는 쓸 수 없어요'))
        v += src[i++]
      }
      if (src[i] !== c) throw new Error(t('MongoDB 문장: 따옴표가 닫히지 않았어요'))
      i++
      out.push({ k: 'str', v, at })
      continue
    }
    if (c === '/' && valueSpot()) {
      let j = i + 1
      let cls = false
      let body = ''
      while (j < n && src[j] !== '\n' && (cls || src[j] !== '/')) {
        if (src[j] === '\\') {
          body += src[j] + (src[j + 1] ?? '')
          j += 2
          continue
        }
        if (src[j] === '[') cls = true
        else if (src[j] === ']') cls = false
        body += src[j++]
      }
      if (src[j] !== '/') throw new Error(t('MongoDB 문장: 정규식이 닫히지 않았어요'))
      j++
      let flags = ''
      while (j < n && /[a-z]/i.test(src[j])) flags += src[j++]
      out.push({ k: 're', v: body, flags, at })
      i = j
      continue
    }
    const num = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 64))
    if (num && /[\d.]/.test(c)) {
      out.push({ k: 'num', v: num[0], at })
      i += num[0].length
      continue
    }
    const id = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 256))
    if (id) {
      out.push({ k: 'id', v: id[0], at })
      i += id[0].length
      continue
    }
    if ('.()[]{},:;-+'.includes(c)) {
      out.push({ k: 'p', v: c, at })
      i++
      continue
    }
    throw new Error(t('MongoDB 문장: 알 수 없는 글자 {c}', { c }))
  }
  return out
}

class Parser {
  i = 0
  constructor(readonly toks: Tok[]) {}
  peek(o = 0) {
    return this.toks[this.i + o]
  }
  is(v: string, o = 0) {
    const x = this.peek(o)
    return !!x && (x.k === 'p' || x.k === 'id') && x.v === v
  }
  take(v?: string): Tok {
    const x = this.toks[this.i]
    if (!x) throw new Error(t('MongoDB 문장이 중간에 끝났어요'))
    if (v !== undefined && x.v !== v) throw new Error(t('MongoDB 문장: {want}가 와야 하는데 {got}', { want: v, got: x.v }))
    this.i++
    return x
  }
  args(close: string): unknown[] {
    const out: unknown[] = []
    while (!this.is(close)) {
      out.push(this.value())
      if (!this.is(close)) this.take(',')
    }
    this.take(close)
    return out
  }
  value(): unknown {
    const x = this.take()
    if (x.k === 'str') return x.v
    if (x.k === 'num') return Number(x.v)
    if (x.k === 're') return new RegExp(x.v, x.flags)
    if (x.k === 'p') {
      if (x.v === '-' || x.v === '+') {
        const v = this.value()
        if (typeof v !== 'number') throw new Error(t('MongoDB 문장: 부호 뒤에는 숫자가 와야 해요'))
        return x.v === '-' ? -v : v
      }
      if (x.v === '[') return this.args(']')
      if (x.v === '{') {
        const o: Record<string, unknown> = {}
        while (!this.is('}')) {
          const k = this.take()
          if (k.k !== 'str' && k.k !== 'id' && k.k !== 'num') throw new Error(t('MongoDB 문장: 키 이름이 와야 해요'))
          this.take(':')
          // Plain assignment would set the prototype
          if (k.v === '__proto__') Object.defineProperty(o, k.v, { value: this.value(), enumerable: true, configurable: true, writable: true })
          else o[k.v] = this.value()
          if (!this.is('}')) this.take(',')
        }
        this.take('}')
        return o
      }
      throw new Error(t('MongoDB 문장: 알 수 없는 글자 {c}', { c: x.v }))
    }
    if (x.v === 'true') return true
    if (x.v === 'false') return false
    if (x.v === 'null' || x.v === 'undefined') return null
    if (x.v === 'Infinity') return Infinity
    if (x.v === 'NaN') return NaN
    let name = x.v
    if (name === 'new') name = this.take().v
    this.take('(')
    return construct(name, this.args(')'))
  }
}

function construct(name: string, a: unknown[]): unknown {
  const s = (i: number) => String(a[i] ?? '')
  switch (name) {
    case 'ObjectId':
      return a.length ? new ObjectId(s(0)) : new ObjectId()
    case 'ISODate':
    case 'Date': {
      const d = a.length === 0 ? new Date() : a.length === 1 ? new Date(a[0] as string | number) : new Date(Date.UTC(...(a as [number, number])))
      if (Number.isNaN(d.getTime())) throw new Error(t('MongoDB 문장: 날짜를 읽지 못했어요: {v}', { v: s(0) }))
      return d
    }
    case 'NumberLong':
    case 'Long':
      return Long.fromString(s(0))
    case 'NumberInt':
    case 'Int32':
      return new Int32(Number(a[0]))
    case 'Double':
      return new Double(Number(a[0]))
    case 'NumberDecimal':
    case 'Decimal128':
      return Decimal128.fromString(s(0))
    case 'UUID':
      return a.length ? new UUID(s(0)) : new UUID()
    case 'BinData':
      return new Binary(Buffer.from(s(1), 'base64'), Number(a[0]))
    case 'HexData':
      return new Binary(Buffer.from(s(1), 'hex'), Number(a[0]))
    case 'Timestamp':
      return a.length === 1 && typeof a[0] === 'object' ? new Timestamp(a[0] as { t: number; i: number }) : new Timestamp({ t: Number(a[0] ?? 0), i: Number(a[1] ?? 0) })
    case 'MinKey':
      return new MinKey()
    case 'MaxKey':
      return new MaxKey()
    case 'RegExp':
    case 'BSONRegExp':
      return new BSONRegExp(s(0), s(1))
    default:
      throw new Error(t('MongoDB 문장: 모르는 함수 {name}()', { name }))
  }
}

/** Single value (e.g. the data view's filter); empty text = {} */
export function parseValue(src: string): unknown {
  const toks = lex(src)
  if (!toks.length) return {}
  const p = new Parser(toks)
  const v = p.value()
  if (p.peek()) throw new Error(t('MongoDB 문장: 값 뒤에 남은 글이 있어요'))
  return v
}

export function parseStatement(src: string): Statement {
  const toks = lex(src)
  while (toks.length && toks[toks.length - 1].v === ';') toks.pop()
  if (!toks.length) throw new Error(t('MongoDB 문장이 비었어요'))
  const head = toks[0]
  if (head.k === 'id' && (head.v === 'show' || head.v === 'use') && toks.length === 2) {
    return head.v === 'show' ? { kind: 'show', what: toks[1].v } : { kind: 'use', db: toks[1].v }
  }
  if (head.k !== 'id' || head.v !== 'db') throw new Error(t('MongoDB 문장은 db. 로 시작해요 (예: db.users.find())'))
  const p = new Parser(toks)
  p.take('db')
  const steps: Step[] = []
  while (p.peek()) {
    if (p.is('.')) {
      p.take('.')
      const x = p.take()
      if (x.k !== 'id') throw new Error(t('MongoDB 문장: . 뒤에 이름이 와야 해요'))
      steps.push({ prop: x.v })
    } else if (p.is('[')) {
      p.take('[')
      const x = p.take()
      if (x.k !== 'str') throw new Error(t('MongoDB 문장: [ ] 안에는 이름 글이 와야 해요'))
      p.take(']')
      steps.push({ prop: x.v })
    } else if (p.is('(')) {
      p.take('(')
      steps.push({ call: p.args(')') })
    } else throw new Error(t('MongoDB 문장: 알 수 없는 글자 {c}', { c: p.peek()!.v }))
  }
  return { kind: 'chain', steps }
}
