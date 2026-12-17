import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { PostgreSQL, sql } from '@codemirror/lang-sql'
import { EditorState } from '@codemirror/state'
import { Manager } from '../src/main/conn'
import { fromTables } from '../src/shared/sql'
import { aliasFor, ident, joinHints, onHints, plainName } from '../src/shared/sqlassist'
import type { SchemaForeignKey } from '../src/shared/types'
import { assistSources, type CompletionAssist } from '../src/renderer/src/components/sqlComplete'
import { recordTableUse, tableBoosts } from '../src/renderer/src/tableUse'
import { config, memoryKeys, resolved } from './exercise'

const ref = (table: string) => ({ db: 'd', schema: 's', table })
const LINKS: SchemaForeignKey[] = [
  { table: 'orders', name: 'fk1', columns: ['customer_id'], ref: ref('customers'), refColumns: ['id'] },
  { table: 'order_items', name: 'fk2', columns: ['order_id'], ref: ref('orders'), refColumns: ['id'] },
  { table: 'order_items', name: 'fk3', columns: ['product_code', 'product_ver'], ref: ref('products'), refColumns: ['code', 'ver'] },
  { table: 'employees', name: 'fk4', columns: ['manager_id'], ref: ref('employees'), refColumns: ['id'] },
]
const TABLES = new Map(['orders', 'customers', 'order_items', 'products', 'employees'].map((x) => [x, x]))

describe('FROM / JOIN tables', () => {
  it('reads names, qualifiers and aliases', () => {
    const r = fromTables('SELECT * FROM sales.orders AS o, "Customers" c JOIN items ON 1=1 LEFT JOIN x.y z WHERE a = 1', 'postgres')
    expect(r).toEqual([
      { name: 'orders', qualifier: 'sales', alias: 'o' },
      { name: 'Customers', qualifier: null, alias: 'c' },
      { name: 'items', qualifier: null, alias: null },
      { name: 'y', qualifier: 'x', alias: 'z' },
    ])
    // Strings and comments are ignored; a clause keyword is never an alias
    expect(fromTables("SELECT 'FROM fake f' FROM t -- JOIN u v\nWHERE 1", 'mysql')).toEqual([{ name: 't', qualifier: null, alias: null }])
    expect(fromTables('SELECT * FROM t1 JOIN', 'sqlite')).toEqual([{ name: 't1', qualifier: null, alias: null }])
  })
})

describe('JOIN hints', () => {
  it('aliases and quoting', () => {
    expect(aliasFor('order_items', new Set())).toBe('oi')
    expect(aliasFor('OrderItems', new Set(['oi']))).toBe('oi2')
    expect(aliasFor('orders', new Set(['o', 'o2']))).toBe('o3')
    expect(aliasFor('on_hand', new Set())).toBe('oh')
    expect(aliasFor('o_n', new Set())).toBe('on1')
    expect(aliasFor('2024', new Set())).toBe('t')
    expect(plainName('postgres', 'Orders')).toBe(false)
    expect(plainName('oracle', 'ORDERS')).toBe(true)
    expect(plainName('oracle', 'orders')).toBe(false)
    expect(ident('mysql', 'order items')).toBe('`order items`')
  })

  it('both directions, composite keys, self references', () => {
    const h = joinHints('SELECT * FROM orders o JOIN ', 'postgres', LINKS, TABLES).map((x) => x.text)
    expect(h).toContain('customers c ON c.id = o.customer_id')
    expect(h).toContain('order_items oi ON oi.order_id = o.id')
    expect(h).not.toContain(expect.stringContaining('products'))

    const h2 = joinHints('SELECT * FROM orders o JOIN order_items oi ON oi.order_id = o.id JOIN ', 'postgres', LINKS, TABLES).map((x) => x.text)
    expect(h2).toContain('products p ON p.code = oi.product_code AND p.ver = oi.product_ver')
    // A second orders table gets a fresh alias
    expect(h2).toContain('orders o2 ON o2.id = oi.order_id')

    // No alias in FROM: the table name is used
    expect(joinHints('SELECT * FROM customers JOIN ', 'postgres', LINKS, TABLES).map((x) => x.text)).toEqual(['orders o ON o.customer_id = customers.id'])

    const self = joinHints('SELECT * FROM employees e JOIN ', 'postgres', LINKS, TABLES).map((x) => x.text)
    expect(self).toEqual(['employees e2 ON e2.manager_id = e.id', 'employees e2 ON e2.id = e.manager_id'])

    expect(onHints('SELECT * FROM orders o JOIN customers c ON ', 'postgres', LINKS, TABLES)).toEqual(['c.id = o.customer_id'])
    expect(onHints('SELECT * FROM orders o JOIN customers ON ', 'postgres', LINKS, TABLES)).toEqual(['customers.id = o.customer_id'])
    expect(joinHints('SELECT * FROM unknown u JOIN ', 'postgres', LINKS, TABLES)).toEqual([])
  })

  it('quotes names that need it', () => {
    const links: SchemaForeignKey[] = [{ table: 'Orders', name: 'f', columns: ['CustomerId'], ref: ref('Customers'), refColumns: ['Id'] }]
    const tables = new Map([['orders', 'Orders'], ['customers', 'Customers']])
    expect(joinHints('SELECT * FROM "Orders" o JOIN ', 'postgres', links, tables).map((x) => x.text)).toEqual(['"Customers" c ON c."Id" = o."CustomerId"'])
  })
})

describe('editor completion sources', () => {
  const schema = { orders: ['id', 'customer_id'], customers: ['id', 'name'], order_items: ['order_id'], products: ['code', 'ver'], employees: ['id', 'manager_id'] }
  const loaded: string[] = []
  const assist: CompletionAssist = {
    boost: {},
    spaces: ['sales', 'hr'],
    spaceKind: 'schema',
    loadSpace: async (name) => {
      loaded.push(name)
      return name === 'sales' ? { invoices: ['id', 'total'], 'Big Deals': ['id'] } : null
    },
    links: LINKS,
    routines: [{ name: 'calc_total', kind: 'function' }, { name: 'MakeReport', kind: 'procedure' }],
  }
  const [joins, routines, spaces] = assistSources(() => ({ d: 'postgres', schema, assist }))
  const at = (doc: string, explicit = false) => new CompletionContext(EditorState.create({ doc, extensions: [sql({ dialect: PostgreSQL })] }), doc.length, explicit)
  const labels = async (r: CompletionResult | null | Promise<CompletionResult | null>) => (await r)?.options.map((o) => o.label) ?? null

  it('JOIN and ON', async () => {
    expect(await labels(joins(at('SELECT * FROM orders o JOIN ')))).toEqual(['customers c ON c.id = o.customer_id', 'order_items oi ON oi.order_id = o.id'])
    // Typed part of the name: same list, from the word start (the editor filters)
    const r = (await joins(at('SELECT * FROM orders o LEFT JOIN cu'))) as CompletionResult
    expect(r.from).toBe('SELECT * FROM orders o LEFT JOIN '.length)
    expect(await labels(joins(at('SELECT * FROM orders o JOIN customers c ON ')))).toEqual(['c.id = o.customer_id'])
    expect(await labels(joins(at('SELECT * FROM orders o WHERE ')))).toBeNull()
    expect(await labels(joins(at("SELECT 'x JOIN ")))).toBeNull()
  })

  it('functions and procedures', async () => {
    const r = (await routines(at('SELECT cal'))) as CompletionResult
    expect(r.options.map((o) => [o.label, o.apply ?? null])).toEqual([['calc_total', null], ['MakeReport', '"MakeReport"']])
    expect(await labels(routines(at('SELECT x.cal')))).toBeNull()
  })

  it('other schemas load on first use', async () => {
    expect(await labels(spaces(at('SELECT * FROM sales.')))).toEqual(['invoices', 'Big Deals'])
    const r = (await spaces(at('SELECT * FROM sales.'))) as CompletionResult
    expect(r.options[1].apply).toBe('"Big Deals"')
    expect(await labels(spaces(at('SELECT sales.invoices.')))).toEqual(['id', 'total'])
    expect(await labels(spaces(at('SELECT i.')))).toBeNull()
    expect(await labels(spaces(at('SELECT * FROM sales.invoices i WHERE i.')))).toEqual(['id', 'total'])
    expect(await labels(spaces(at('SELECT * FROM hr.')))).toBeNull()
    // A table of the current schema is not another schema
    expect(await labels(spaces(at('SELECT orders.')))).toBeNull()
    expect(loaded).toContain('sales')
  })
})

describe('recently used tables', () => {
  beforeEach(() => {
    const m = new Map<string, string>()
    ;(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }
  })

  it('boosts by use, fading with time', () => {
    const now = Date.UTC(2026, 0, 30)
    recordTableUse('c|d|s', ['Orders', 'orders', 'customers'], now - 60 * 86_400_000)
    recordTableUse('c|d|s', ['orders'], now)
    recordTableUse('c|d|s', ['orders'], now)
    const b = tableBoosts('c|d|s', now)
    expect(b.orders).toBe(1.9)
    expect(b.customers).toBeLessThan(b.orders)
    expect(Object.keys(tableBoosts('other', now))).toEqual([])
    expect(Math.max(...Object.values(b))).toBeLessThan(2)
  })
})

describe('schema-wide foreign keys', () => {
  it('SQLite: one query, REFERENCES without columns uses the primary key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-fk-'))
    const m = new Manager(memoryKeys())
    try {
      fs.writeFileSync(path.join(dir, 'a.db'), '')
      const live = await m.connect('s', resolved(config('sqlite', { id: 's', file: path.join(dir, 'a.db') })))
      const s = await m.editorSession('s', 'x', 'main', '')
      for (const q of [
        'CREATE TABLE customers (id INTEGER PRIMARY KEY)',
        'CREATE TABLE products (code TEXT, ver INT, PRIMARY KEY (code, ver))',
        'CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INT REFERENCES customers)',
        'CREATE TABLE items (order_id INT REFERENCES orders(id), pc TEXT, pv INT, FOREIGN KEY (pc, pv) REFERENCES products)',
      ]) await s.exec(q)
      const fks = await live.mod.schemaForeignKeys!(await live.metaSession('main'), 'main', '')
      const flat = fks.map((f) => `${f.table}(${f.columns}) → ${f.ref.table}(${f.refColumns})`).sort()
      expect(flat).toEqual(['items(order_id) → orders(id)', 'items(pc,pv) → products(code,ver)', 'orders(customer_id) → customers(id)'])
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('DuckDB', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-fk-'))
    const m = new Manager(memoryKeys())
    try {
      const live = await m.connect('k', resolved(config('duckdb', { id: 'k', file: path.join(dir, 'shop.duckdb') })))
      const s = await m.editorSession('k', 'x', 'shop', 'main')
      for (const q of [
        'CREATE TABLE customers (id INT PRIMARY KEY)',
        'CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT REFERENCES customers(id))',
      ]) await s.exec(q)
      const fks = await live.mod.schemaForeignKeys!(await live.metaSession('shop'), 'shop', 'main')
      expect(fks.map((f) => [f.table, f.columns, f.ref.table, f.refColumns])).toEqual([['orders', ['customer_id'], 'customers', ['id']]])
    } finally {
      await m.disconnectAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
