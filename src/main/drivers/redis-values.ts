// Redis replies as grid cells and redis-cli text
import { redisQuote } from '../../shared/nosql'
import type { Cell } from '../../shared/types'
import { toHex } from '../values'

const utf8 = new TextDecoder('utf-8', { fatal: true })
export function cell(v: unknown, binLimit = 64): Cell {
  if (v === null || v === undefined) return null
  if (Buffer.isBuffer(v)) {
    try {
      return utf8.decode(v)
    } catch {
      return { bin: toHex(v, binLimit), size: v.length }
    }
  }
  if (typeof v === 'number') return v
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
  if (v instanceof Error) return v.message
  if (Array.isArray(v)) return JSON.stringify(v.map((x) => plain(x)))
  return String(v)
}

export function plain(v: unknown): unknown {
  if (Buffer.isBuffer(v)) {
    try {
      return utf8.decode(v)
    } catch {
      return '0x' + toHex(v)
    }
  }
  if (Array.isArray(v)) return v.map(plain)
  if (v instanceof Error) return v.message
  return v ?? null
}

export const text = (v: unknown) => {
  const c = plain(v)
  return typeof c === 'string' ? c : String(c ?? '')
}

export function quoteValue(v: unknown): string {
  if (Buffer.isBuffer(v)) {
    try {
      return redisQuote(utf8.decode(v))
    } catch {
      return '"' + [...v].map((b) => '\\x' + b.toString(16).padStart(2, '0')).join('') + '"'
    }
  }
  return redisQuote(String(v))
}
