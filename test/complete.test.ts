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
import { checkTemplates } from '../src/main/guard'
import { derivedTables, editableSelect, mapColumns } from '../src/shared/select'
import type { Dialect, SchemaForeignKey } from '../src/shared/types'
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
const HERE = { db: 'd', schema: 's' }
const TABLES = new Map(['orders', 'customers', 'order_items', 'products', 'employees'].map((x) => [x, x]))

describe('FROM / JOIN tables', () => {
  it('reads names, qualifiers and aliases', () => {
    const r = fromTables('SELECT * FROM sales.orders AS o, "Customers" c JOIN items ON 1=1 LEFT JOIN x.y z WHERE a = 1', 'postgres')
    expect(r).toEqual([
      { name: 'orders', path: ['sales'], alias: 'o' },
      { name: 'Customers', path: [], alias: 'c' },
      { name: 'items', path: [], alias: null },
      { name: 'y', path: ['x'], alias: 'z' },
    ])
    // Strings and comments are ignored; a clause keyword is never an alias
    expect(fromTables("SELECT 'FROM fake f' FROM t -- JOIN u v\nWHERE 1", 'mysql')).toEqual([{ name: 't', path: [], alias: null }])
    expect(fromTables('SELECT * FROM t1 JOIN', 'sqlite')).toEqual([{ name: 't1', path: [], alias: null }])
    expect(fromTables('SELECT * FROM db1..t1 x', 'mssql')).toEqual([{ name: 't1', path: ['db1', ''], alias: 'x' }])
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
    const h = joinHints('SELECT * FROM orders o JOIN ', 'postgres', LINKS, TABLES, HERE).map((x) => x.text)
    expect(h).toContain('customers c ON c.id = o.customer_id')
    expect(h).toContain('order_items oi ON oi.order_id = o.id')
    expect(h).not.toContain(expect.stringContaining('products'))

    const h2 = joinHints('SELECT * FROM orders o JOIN order_items oi ON oi.order_id = o.id JOIN ', 'postgres', LINKS, TABLES, HERE).map((x) => x.text)
    expect(h2).toContain('products p ON p.code = oi.product_code AND p.ver = oi.product_ver')
    // A second orders table gets a fresh alias
    expect(h2).toContain('orders o2 ON o2.id = oi.order_id')

    // No alias in FROM: the table name is used
    expect(joinHints('SELECT * FROM customers JOIN ', 'postgres', LINKS, TABLES, HERE).map((x) => x.text)).toEqual(['orders o ON o.customer_id = customers.id'])

    const self = joinHints('SELECT * FROM employees e JOIN ', 'postgres', LINKS, TABLES, HERE).map((x) => x.text)
    expect(self).toEqual(['employees e2 ON e2.manager_id = e.id', 'employees e2 ON e2.id = e.manager_id'])

    expect(onHints('SELECT * FROM orders o JOIN customers c ON ', 'postgres', LINKS, TABLES, HERE)).toEqual(['c.id = o.customer_id'])
    expect(onHints('SELECT * FROM orders o JOIN customers ON ', 'postgres', LINKS, TABLES, HERE)).toEqual(['customers.id = o.customer_id'])
    expect(joinHints('SELECT * FROM unknown u JOIN ', 'postgres', LINKS, TABLES, HERE)).toEqual([])
  })

  it('tells same-named tables of different schemas apart', () => {
    const hints = (sql: string, d: Dialect, here = HERE) => joinHints(sql, d, LINKS, TABLES, here).map((x) => x.text)
    // sales.orders is not s.orders, whose foreign keys we know
    expect(hints('SELECT * FROM sales.orders o JOIN ', 'postgres')).toEqual([])
    expect(onHints('SELECT * FROM sales.orders o JOIN customers c ON ', 'postgres', LINKS, TABLES, HERE)).toEqual([])
    expect(hints('SELECT * FROM S.orders o JOIN ', 'postgres')).toContain('customers c ON c.id = o.customer_id')
    // Three-part names, MySQL's db.table
    expect(hints('SELECT * FROM other.s.orders o JOIN ', 'mssql')).toEqual([])
    expect(hints('SELECT * FROM d.s.orders o JOIN ', 'mssql')).toContain('customers c ON c.id = o.customer_id')
    expect(hints('SELECT * FROM shop.orders o JOIN ', 'mysql', { db: 'd', schema: '' })).toEqual([])
    expect(hints('SELECT * FROM d.orders JOIN ', 'mysql', { db: 'd', schema: '' })).toContain('customers c ON c.id = d.orders.customer_id')

    // A key pointing to another schema's customers must not suggest our own customers
    const far: SchemaForeignKey[] = [{ table: 'orders', name: 'x', columns: ['customer_id'], ref: { db: 'd', schema: 'crm', table: 'customers' }, refColumns: ['id'] }]
    expect(joinHints('SELECT * FROM orders o JOIN ', 'postgres', far, TABLES, HERE).map((x) => x.text)).toEqual(['crm.customers c ON c.id = o.customer_id'])
    expect(joinHints('SELECT * FROM crm.customers c JOIN ', 'postgres', far, TABLES, HERE).map((x) => x.text)).toEqual(['orders o ON o.customer_id = c.id'])
    expect(joinHints('SELECT * FROM customers c JOIN ', 'postgres', far, TABLES, HERE)).toEqual([])
  })

  it('quotes names that need it', () => {
    const links: SchemaForeignKey[] = [{ table: 'Orders', name: 'f', columns: ['CustomerId'], ref: ref('Customers'), refColumns: ['Id'] }]
    const tables = new Map([['orders', 'Orders'], ['customers', 'Customers']])
    expect(joinHints('SELECT * FROM "Orders" o JOIN ', 'postgres', links, tables, HERE).map((x) => x.text)).toEqual(['"Customers" c ON c."Id" = o."CustomerId"'])
  })
})

describe('SELECT reader', () => {
  const cols = ['id', 'name', 'price']
  const map = (sql: string, result: string[], d: Dialect = 'postgres') => {
    const e = editableSelect(sql, d)
    return e && mapColumns(e.items, cols, result)
  }

  it('finds results whose rows are rows of one table', () => {
    expect(map('SELECT * FROM t', cols)).toEqual(cols)
    expect(map('select x.*, x.id AS again from "My T" as x where price > (select avg(price) from t) order by 1 limit 5;', [...cols, 'again'])).toEqual([...cols, 'id'])
    expect(map('SELECT id, price * 2 AS price, upper(name) n FROM s.t -- UNION', ['id', 'price', 'n'])).toEqual(['id', null, null])
    expect(map('SELECT ID, "name" title FROM t FOR UPDATE', ['id', 'title'])).toEqual(['id', 'name'])
    expect(map('SELECT TOP (10) [id], n = name FROM dbo.t WITH (NOLOCK) WHERE id > 1', ['id', 'n'], 'mssql')).toEqual(['id', null])
    expect(map('SELECT FIRST 5 id FROM t', ['ID'], 'firebird')).toEqual(['id'])
    expect(map('SELECT id FROM t USE INDEX (ix) WHERE name = "a"', ['id'], 'mysql')).toEqual(['id'])
    expect(editableSelect('SELECT * FROM a.b."C d" x', 'postgres')?.parts.map((p) => p.text)).toEqual(['a', 'b', 'C d'])
  })

  it('never maps a renamed or computed column to the wrong one', () => {
    // price shown under the name id: it is price, not the key
    expect(map('SELECT price AS id, name FROM t', ['id', 'name'])).toEqual(['price', 'name'])
    // Text and result do not line up
    expect(map('SELECT * FROM t', ['id', 'name'])).toBeNull()
    expect(map('SELECT * FROM t', ['id', 'price', 'name'])).toBeNull()
    // MySQL: "id" is a string there
    expect(map('SELECT "id", name FROM t', ['id', 'name'], 'mysql')).toEqual([null, 'name'])
    expect(map('SELECT id::text, -price, user FROM t', ['id', 'price', 'user'])).toEqual([null, null, null])
  })

  it('rejects everything that joins or merges rows', () => {
    for (const q of [
      'SELECT * FROM a, b', 'SELECT * FROM a JOIN b ON a.id = b.id', 'SELECT * FROM a NATURAL JOIN b', 'SELECT DISTINCT id FROM t', 'SELECT id FROM t GROUP BY id',
      'SELECT id FROM t UNION SELECT id FROM u', 'SELECT id FROM t EXCEPT SELECT 1', 'SELECT * FROM (SELECT * FROM t) x', 'WITH x AS (SELECT 1) SELECT * FROM x',
      'SELECT * FROM generate_series(1, 3)', 'SELECT id INTO n FROM t', 'SELECT 1', 'UPDATE t SET a = 1', 'SELECT * FROM t; SELECT * FROM u', 'SELECT * FROM t TABLESAMPLE SYSTEM (1)',
    ]) expect(editableSelect(q, 'postgres'), q).toBeNull()
    expect(editableSelect('SELECT * FROM t SELECT * FROM u', 'mssql')).toBeNull()
    expect(editableSelect('SELECT * FROM t WHERE a = 1 USE other', 'mssql')).toBeNull()
    expect(editableSelect('SELECT * FROM t@link', 'oracle')).toBeNull()
  })

  it('columns of WITH queries and subqueries', () => {
    const look = (n: string) => (n === 't' ? cols : undefined)
    const r = (q: string) => derivedTables(q, 'postgres', look).map((x) => [x.name, x.columns])
    expect(r('WITH a AS (SELECT * FROM t), b (x, y) AS (SELECT 1, 2), c AS (SELECT a.id, b.* FROM a, b) SELECT * FROM c')).toEqual([['a', cols], ['b', ['x', 'y']], ['c', ['id', 'x', 'y']]])
    expect(r('WITH RECURSIVE r AS (SELECT id FROM t UNION ALL SELECT id FROM r) SELECT * FROM r')).toEqual([['r', ['id']]])
    expect(r('SELECT * FROM (SELECT id, count(*) cnt FROM t GROUP BY id) s')).toEqual([['s', ['id', 'cnt']]])
    // Unfinished text while typing
    expect(r('WITH a AS (SELECT id FROM t) SELECT a. FROM a')).toEqual([['a', ['id']]])
    expect(r('WITH a AS (SELECT id, FROM t')).toEqual([['a', ['id']]])
  })
})

describe('editor completion sources', () => {
  const schema = { orders: ['id', 'customer_id'], customers: ['id', 'name'], order_items: ['order_id'], products: ['code', 'ver'], employees: ['id', 'manager_id'] }
  const loaded: string[] = []
  const assist: CompletionAssist = {
    here: HERE,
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
  const [columns, parts, joins, routines, spaces, templates] = assistSources(() => ({ d: 'postgres', schema, assist }))
  /** | marks the cursor (default: the end) */
  const at = (text: string, explicit = false) => {
    const doc = text.replace('|', '')
    return new CompletionContext(EditorState.create({ doc, extensions: [sql({ dialect: PostgreSQL })] }), text.includes('|') ? text.indexOf('|') : doc.length, explicit)
  }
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

  it('columns: other schemas, WITH queries and subqueries; none where a table goes', async () => {
    expect(await labels(columns(at('SELECT * FROM orders WHERE i')))).toEqual(['id', 'customer_id'])
    for (const q of ['SELECT * FROM orders o JOIN ', 'SELECT * FROM ', 'INSERT INTO ', 'SELECT | FROM ']) expect(await labels(columns(at(q, true))), q).toBeNull()
    expect(await labels(columns(at('SELECT EXTRACT(YEAR FROM |) FROM orders', true)))).toEqual(['id', 'customer_id'])
    expect(await labels(columns(at('SELECT * FROM orders WHERE id IS DISTINCT FROM ', true)))).toEqual(['id', 'customer_id'])
    // sales.invoices is loaded; sales.orders does not exist there, so our own orders must not leak in
    expect(await labels(columns(at('SELECT | FROM sales.invoices', true)))).toEqual(['id', 'total'])
    expect(await labels(columns(at('SELECT | FROM sales.orders', true)))).toBeNull()

    const cte = 'WITH recent AS (SELECT id, total * 2 AS twice FROM orders) SELECT | FROM recent r'
    expect(await labels(columns(at(cte, true)))).toEqual(['id', 'twice', 'customer_id'])
    expect(await labels(parts(at(cte.replace('|', 'r.|'))))).toEqual(['id', 'twice'])
    expect(await labels(parts(at('WITH recent AS (SELECT 1 AS a) SELECT * FROM re')))).toEqual(['recent'])
    expect(await labels(parts(at('SELECT x.| FROM (SELECT o.*, c.name AS customer FROM orders o JOIN customers c ON c.id = o.customer_id) x')))).toEqual(['id', 'customer_id', 'customer'])
    // A quoted table name after JOIN: the name is already there
    expect(await labels(joins(at('SELECT * FROM orders o JOIN "customers" ', true)))).toBeNull()
  })

  it('code templates: built-in and the user\'s own', async () => {
    expect(await labels(templates(at('se')))).toContain('sel')
    const own = [{ name: '이번_달', sql: 'WHERE d >= ${시작}' }, { name: 'SEL', sql: 'SELECT id\nFROM ${table}' }]
    const list = assistSources(() => ({ d: 'postgres', schema, assist, templates: own })).at(-1)!
    const got = (await list(at('이번_')))?.options ?? []
    expect(got.find((o) => o.label === '이번_달')?.detail).toBe('WHERE d >= 시작')
    // The user's SEL replaces the built-in sel
    expect(got.filter((o) => o.label.toLowerCase() === 'sel').map((o) => o.detail)).toEqual(['SELECT id FROM table'])
    expect(await labels(list(at("SELECT 'sel")))).toBeNull()
    expect(await labels(list(at('SELECT t.sel')))).toBeNull()

    expect(checkTemplates([...own, { name: 'sel', sql: 'x' }, { name: 'a b', sql: 'x' }, { name: '1a', sql: 'x' }, { name: 'ok', sql: ' ' }, null, 5, { name: 'fine', sql: 'x', extra: 1 }])).toEqual([...own, { name: 'fine', sql: 'x' }])
    expect(checkTemplates('nope')).toEqual([])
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
    expect(await labels(spaces(at('SELECT i.| FROM sales.invoices i')))).toEqual(['id', 'total'])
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
