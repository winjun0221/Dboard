// BSON values as grid cells and type names
import { BSON, Binary, BSONRegExp, Decimal128, Double, Int32, Long, ObjectId, Timestamp, UUID, type Document } from 'mongodb'
import type { Cell } from '../../shared/types'
import { toHex } from '../values'

/** BSON value to cell (nested objects and arrays become EJSON text) */
export function docCell(v: unknown, binLimit = 64): Cell {
  if (v === null || v === undefined) return null
  if (typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v)
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  if (v instanceof ObjectId) return v.toHexString()
  // Timestamp extends Long
  if (v instanceof Timestamp) return `Timestamp(${v.t}, ${v.i})`
  if (v instanceof Long) return v.lessThanOrEqual(Number.MAX_SAFE_INTEGER) && v.greaterThanOrEqual(Number.MIN_SAFE_INTEGER) ? v.toNumber() : v.toString()
  if (v instanceof Int32 || v instanceof Double) return docCell(v.valueOf())
  if (v instanceof Decimal128) return v.toString()
  if (v instanceof UUID) return v.toHexString(true)
  if (v instanceof Binary) return { bin: toHex(v.buffer, binLimit), size: v.length() }
  if (v instanceof RegExp) return String(v)
  if (v instanceof BSONRegExp) return `/${v.pattern}/${v.options}`
  try {
    return BSON.EJSON.stringify(v as Document, { relaxed: true })
  } catch {
    return String(v)
  }
}

export function bsonType(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return 'string'
  if (typeof v === 'boolean') return 'bool'
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'double'
  if (v instanceof Date) return 'date'
  if (v instanceof ObjectId) return 'objectId'
  if (v instanceof Timestamp) return 'timestamp'
  if (v instanceof Long) return 'long'
  if (v instanceof Int32) return 'int'
  if (v instanceof Double) return 'double'
  if (v instanceof Decimal128) return 'decimal'
  if (v instanceof UUID) return 'uuid'
  if (v instanceof Binary) return 'binData'
  if (v instanceof RegExp || v instanceof BSONRegExp) return 'regex'
  if (Array.isArray(v)) return 'array'
  return 'object'
}
