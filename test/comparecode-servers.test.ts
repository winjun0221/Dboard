// Schema compare beyond tables, on real servers: compare → run every statement on the target → nothing left to do
import { createAsync, dropAsync } from 'node-firebird'
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { compareSchemas } from '../src/main/compare'
import { runStatements } from '../src/main/dump'
import { quoteIdent } from '../src/shared/dialect'
import { dialectOf, type CompareResult, type DriverKind } from '../src/shared/types'
import { config, memoryKeys, PASSWORDS, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'
const rand = () => Math.random().toString(36).slice(2, 8)

interface Place {
  id: string
  db: string
  schema: string
}
interface Case {
  a: string[]
  b: string[]
  want: Record<string, CompareResult['items'][number]['status']>
  /** Runs on the target after applying: [setup, query, rows] */
  works: [string[], string, unknown[][]]
}

async function check(m: Manager, kind: DriverKind, a: Place, b: Place, c: Case): Promise<CompareResult> {
  const d = dialectOf(kind)
  const run = async (p: Place, list: string[]) => {
    const key = 'w-' + rand()
    try {
      await runStatements(await m.editorSession(p.id, key, p.db, p.schema), d, list)
    } finally {
      await m.closeEditor(key)
    }
  }
  const compare = async () => {
    const side = async (p: Place) => ({ mod: m.get(p.id).mod, s: await m.get(p.id).metaSession(p.db), db: p.db, schema: p.schema, o: { showSystem: false } })
    return compareSchemas(await side(a), await side(b))
  }
  const status = (r: CompareResult) => Object.fromEntries(r.items.filter((x) => x.status !== 'same').map((x) => [`${x.kind} ${x.name}${x.kind === 'function' && x.detail ? `(${x.detail})` : ''}`, x.status]))
  await run(a, c.a)
  await run(b, c.b)
  const r = await compare()
  expect(r.items.filter((x) => x.error).map((x) => `${x.name}: ${x.error}`)).toEqual([])
  expect(status(r)).toEqual(c.want)
  await run(b, r.items.flatMap((x) => x.statements))
  const left = await compare()
  expect(left.items.filter((x) => x.status !== 'same').map((x) => [x.name, x.status, x.changes, x.code])).toEqual([])
  const [setup, query, rows] = c.works
  const s = await m.editorSession(b.id, 'works', b.db, b.schema)
  for (const sql of setup) await s.run(sql, 1)
  expect((await s.query(query)).rows.map((x) => x.map(Number))).toEqual(rows)
  await m.closeEditor('works')
  return r
}

/** Fresh places made by an admin connection, removed afterwards */
async function places(kind: DriverKind, make: (m: Manager, exec: (sql: string) => Promise<unknown>) => Promise<{ a: Place; b: Place; drop: string[] }>, c: (a: Place, b: Place) => Case, extra?: (r: CompareResult) => void) {
  const m = new Manager(memoryKeys())
  const admin = await m.connect('admin', resolved(kind === 'postgres' ? config(kind, { database: 'dboard_test' }) : config(kind)))
  const exec = async (sql: string) => (await admin.metaSession()).exec(sql)
  let drop: string[] = []
  try {
    const p = await make(m, exec)
    drop = p.drop
    const r = await check(m, kind, p.a, p.b, c(p.a, p.b))
    extra?.(r)
  } finally {
    for (const sql of drop) await exec(sql).catch((e) => console.warn(String(e)))
    await m.disconnectAll()
  }
}

describe.skipIf(!ON)('schema compare: views, routines, triggers (servers)', () => {
  for (const kind of ['mysql', 'mariadb'] as const) {
    it.concurrent(kind, async () => {
      await places(kind, async (_m, exec) => {
        const [a, b] = ['dboard_ca_' + rand(), 'dboard_cb_' + rand()]
        for (const x of [a, b]) await exec(`CREATE DATABASE ${quoteIdent('mysql', x)}`)
        return { a: { id: 'admin', db: a, schema: '' }, b: { id: 'admin', db: b, schema: '' }, drop: [a, b].map((x) => `DROP DATABASE ${quoteIdent('mysql', x)}`) }
      }, () => ({
        a: [
          'CREATE TABLE t (id INT PRIMARY KEY, n INT CHECK (n < 1000))', 'CREATE TABLE log (n INT CHECK (n > -9))',
          'CREATE VIEW z_base AS SELECT id, n FROM t', 'CREATE VIEW a_top AS SELECT id FROM z_base WHERE n > 1', "CREATE VIEW txt AS SELECT 'A' AS x",
          'CREATE FUNCTION twice(x INT) RETURNS INT DETERMINISTIC RETURN x * 2',
          'CREATE PROCEDURE fill(IN x INT)\nBEGIN\n  INSERT INTO log VALUES (x);\n  INSERT INTO log VALUES (twice(x));\nEND',
          'CREATE TRIGGER t_ins AFTER INSERT ON t FOR EACH ROW BEGIN CALL fill(NEW.n); END',
          "CREATE EVENT ev ON SCHEDULE EVERY 1 DAY STARTS '2035-01-01 00:00:00' DISABLE DO DELETE FROM log",
        ],
        b: [
          'CREATE TABLE t (id INT PRIMARY KEY, n INT CHECK (n < 1000))', 'CREATE TABLE gone (n INT)',
          "CREATE VIEW txt AS SELECT 'a' AS x", 'CREATE VIEW old_view AS SELECT * FROM gone',
          'CREATE FUNCTION twice(x INT) RETURNS INT DETERMINISTIC RETURN x * 3', 'CREATE PROCEDURE old_proc() SELECT 1',
          'CREATE TRIGGER t_ins AFTER INSERT ON t FOR EACH ROW SET @x = 1',
        ],
        want: {
          'table log': 'source', 'table gone': 'target', 'view z_base': 'source', 'view a_top': 'source', 'view txt': 'changed', 'view old_view': 'target',
          'function twice': 'changed', 'procedure fill': 'source', 'procedure old_proc': 'target', 'trigger t_ins': 'changed', 'event ev': 'source',
        },
        works: [['INSERT INTO t VALUES (1, 5)'], 'SELECT n FROM log ORDER BY n', [[5], [10]]],
      }), (r) => {
        expect(r.items.flatMap((x) => x.statements).join('\n')).not.toMatch(/DEFINER\s*=/)
      })
    })
  }

  it.concurrent('postgres: into another schema', async () => {
    await places('postgres', async (_m, exec) => {
      const [a, b] = ['sales_' + rand(), 'Shop ' + rand()]
      for (const x of [a, b]) await exec(`CREATE SCHEMA ${quoteIdent('postgres', x)}`)
      return { a: { id: 'admin', db: 'dboard_test', schema: a }, b: { id: 'admin', db: 'dboard_test', schema: b }, drop: [a, b].map((x) => `DROP SCHEMA ${quoteIdent('postgres', x)} CASCADE`) }
    }, (a) => ({
      a: [
        "CREATE TYPE mood AS ENUM ('ok', 'bad')", 'CREATE DOMAIN pos AS integer CHECK (VALUE > 0)', 'CREATE SEQUENCE free_seq',
        "CREATE TABLE t (id serial PRIMARY KEY, n pos, m mood DEFAULT 'ok')", 'CREATE TABLE log (id integer GENERATED ALWAYS AS IDENTITY, n integer CHECK (n > -9))', 'CREATE TABLE both_sides (id serial PRIMARY KEY, x numeric(5,2))',
        'CREATE VIEW z_base AS SELECT id, n FROM t', 'CREATE VIEW a_top AS SELECT id FROM z_base WHERE n > 1',
        'CREATE VIEW wide AS SELECT id, x FROM both_sides', 'CREATE VIEW narrow AS SELECT id FROM both_sides', 'CREATE VIEW same AS SELECT x FROM both_sides',
        'CREATE MATERIALIZED VIEW mat AS SELECT count(*) AS c FROM t',
        'CREATE FUNCTION twice(x integer) RETURNS integer LANGUAGE sql AS $$ SELECT x * 2; $$', "CREATE FUNCTION twice(x text) RETURNS text LANGUAGE sql AS $$ SELECT x || x; $$",
        'CREATE FUNCTION conv(x integer) RETURNS bigint LANGUAGE sql AS $$ SELECT x::bigint; $$', 'CREATE FUNCTION is_mood(x mood) RETURNS boolean LANGUAGE sql AS $$ SELECT true; $$',
        `CREATE PROCEDURE fill(x integer) LANGUAGE plpgsql AS $x$ BEGIN INSERT INTO ${a.schema}.log (n) VALUES (x), (${a.schema}.twice(x)); END $x$`,
        `CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $x$ BEGIN CALL ${a.schema}.fill(NEW.n); RETURN NEW; END $x$`,
        'CREATE TRIGGER t_ins AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION note()',
      ],
      b: [
        'CREATE TABLE both_sides (id serial PRIMARY KEY, x numeric(5,2))', 'CREATE TABLE gone (n integer)',
        'CREATE VIEW wide AS SELECT id FROM both_sides', 'CREATE VIEW narrow AS SELECT x AS y, id FROM both_sides', 'CREATE VIEW same AS SELECT x FROM both_sides', 'CREATE VIEW old_view AS SELECT * FROM gone',
        'CREATE FUNCTION twice(x integer) RETURNS integer LANGUAGE sql AS $$ SELECT x * 3; $$', 'CREATE FUNCTION conv(x integer) RETURNS integer LANGUAGE sql AS $$ SELECT x; $$',
        'CREATE FUNCTION old_fn(x integer) RETURNS integer LANGUAGE sql AS $$ SELECT x; $$', 'CREATE DOMAIN old_dom AS text',
      ],
      want: {
        'type mood': 'source', 'domain pos': 'source', 'domain old_dom': 'target', 'sequence free_seq': 'source', 'sequence t_id_seq': 'source',
        'table t': 'source', 'table log': 'source', 'table gone': 'target',
        'view z_base': 'source', 'view a_top': 'source', 'view wide': 'changed', 'view narrow': 'changed', 'view mat': 'source', 'view old_view': 'target',
        'function twice(x integer)': 'changed', 'function twice(x text)': 'source', 'function conv(x integer)': 'changed', [`function is_mood(x ${a.schema}.mood)`]: 'source', 'function old_fn(x integer)': 'target',
        'function note': 'source', 'procedure fill': 'source', 'trigger t_ins': 'source',
      },
      works: [['INSERT INTO t (n) VALUES (5)'], 'SELECT n FROM log ORDER BY n', [[5], [10]]],
    }), (r) => {
      expect(r.items.find((x) => x.name === 'wide')).toMatchObject({ warnings: [], statements: [expect.stringMatching(/^CREATE OR REPLACE VIEW/)] })
      expect(r.items.find((x) => x.name === 'narrow')?.warnings).toHaveLength(1)
      expect(r.items.find((x) => x.name === 'conv')?.warnings).toHaveLength(1)
    })
  })

  it.concurrent('mssql: into another schema of another database', async () => {
    await places('mssql', async (m, exec) => {
      const [a, b] = ['dboard_ca_' + rand(), 'dboard_cb_' + rand()]
      for (const x of [a, b]) await exec(`CREATE DATABASE ${quoteIdent('mssql', x)}`)
      const s = await m.editorSession('admin', 'mk', b, 'dbo')
      await s.exec('CREATE SCHEMA app')
      await m.closeEditor('mk')
      return { a: { id: 'admin', db: a, schema: 'dbo' }, b: { id: 'admin', db: b, schema: 'app' }, drop: [a, b].map((x) => `ALTER DATABASE ${quoteIdent('mssql', x)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${quoteIdent('mssql', x)}`) }
    }, (a) => ({
      a: [
        'CREATE TABLE t (id INT PRIMARY KEY, n INT CHECK (n < 1000))', 'CREATE TABLE log (n INT CHECK (n > -9))',
        'CREATE VIEW z_base AS SELECT id, n FROM dbo.t', `CREATE VIEW a_top AS SELECT id FROM ${a.db}.dbo.z_base WHERE n > 1`, "-- who\nCREATE VIEW [dbo].[txt] AS SELECT 'A' AS x",
        'CREATE FUNCTION dbo.twice(@x INT) RETURNS INT AS BEGIN RETURN @x * 2; END',
        'CREATE PROC before_rename @x INT AS\nBEGIN\n  INSERT INTO dbo.log VALUES (@x);\n  INSERT INTO dbo.log VALUES (dbo.twice(@x));\nEND', "EXEC sp_rename 'before_rename', 'fill'",
        'CREATE TRIGGER t_ins ON dbo.t AFTER INSERT AS BEGIN DECLARE @n INT; SELECT @n = n FROM inserted; EXEC dbo.fill @n; END',
        'CREATE SYNONYM syn FOR dbo.t', 'CREATE SEQUENCE sq AS INT START WITH 5', 'CREATE TYPE code FROM NVARCHAR(20) NOT NULL',
      ],
      b: [
        'CREATE TABLE app.t (id INT PRIMARY KEY, n INT CHECK (n < 1000))', 'CREATE TABLE app.gone (n INT)',
        "CREATE VIEW app.txt AS SELECT 'a' AS x", 'CREATE VIEW app.old_view AS SELECT n FROM app.gone',
        'CREATE FUNCTION app.twice(@x INT) RETURNS INT AS BEGIN RETURN @x * 3; END', 'CREATE PROCEDURE app.old_proc AS SELECT 1',
        'CREATE TRIGGER app.t_ins ON app.t AFTER INSERT AS SELECT 1',
      ],
      want: {
        'table log': 'source', 'table gone': 'target', 'view z_base': 'source', 'view a_top': 'source', 'view txt': 'changed', 'view old_view': 'target',
        'function twice': 'changed', 'procedure fill': 'source', 'procedure old_proc': 'target', 'trigger t_ins': 'changed',
        'synonym syn': 'source', 'sequence sq': 'source', 'type code': 'source',
      },
      works: [['INSERT INTO app.t VALUES (1, 5)'], 'SELECT n FROM app.log ORDER BY n', [[5], [10]]],
    }), (r) => {
      expect(r.items.find((x) => x.name === 'txt')?.statements).toEqual([expect.stringMatching(/ALTER VIEW \[app\]\.\[txt\]/)])
    })
  })

  it.concurrent('oracle', { timeout: 120_000 }, async () => {
    await places('oracle', async (_m, exec) => {
      const [a, b] = ['CA_' + rand().toUpperCase(), 'CB_' + rand().toUpperCase()]
      for (const x of [a, b]) {
        await exec(`CREATE USER ${x} IDENTIFIED BY "Pw_1" QUOTA UNLIMITED ON USERS`)
        await exec(`GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE PROCEDURE, CREATE TRIGGER, CREATE SEQUENCE, CREATE TYPE, CREATE SYNONYM TO ${x}`)
      }
      return { a: { id: 'admin', db: 'FREEPDB1', schema: a }, b: { id: 'admin', db: 'FREEPDB1', schema: b }, drop: [a, b].map((x) => `DROP USER ${x} CASCADE`) }
    }, (a, b) => ({
      a: [
        'CREATE TABLE t (id NUMBER(9) PRIMARY KEY, n NUMBER(9) CHECK (n < 1000))', 'CREATE TABLE log (n NUMBER(9) CHECK (n > -9))', 'CREATE SEQUENCE sq',
        'CREATE VIEW z_base AS SELECT id, n FROM t', `CREATE VIEW a_top AS SELECT id FROM ${a.schema}.z_base WHERE n > 1`, "CREATE VIEW txt AS SELECT 'A' AS x FROM dual",
        'CREATE OR REPLACE FUNCTION twice(x NUMBER) RETURN NUMBER AS BEGIN RETURN x * 2; END;',
        'CREATE OR REPLACE PACKAGE pk AS PROCEDURE fill(x NUMBER); END pk;',
        'CREATE OR REPLACE PACKAGE BODY pk AS PROCEDURE fill(x NUMBER) IS BEGIN INSERT INTO log VALUES (x); INSERT INTO log VALUES (twice(x)); END; END pk;',
        `CREATE OR REPLACE TRIGGER t_ins AFTER INSERT ON ${a.schema}.t FOR EACH ROW BEGIN pk.fill(:NEW.n); END;`,
      ],
      b: [
        'CREATE TABLE t (id NUMBER(9) PRIMARY KEY, n NUMBER(9) CHECK (n < 1000))', 'CREATE TABLE gone (n NUMBER(9))',
        "CREATE VIEW txt AS SELECT 'a' AS x FROM dual", 'CREATE VIEW old_view AS SELECT n FROM gone',
        'CREATE OR REPLACE FUNCTION twice(x NUMBER) RETURN NUMBER AS BEGIN RETURN x * 3; END;', 'CREATE OR REPLACE PROCEDURE old_proc AS BEGIN NULL; END;',
        `CREATE OR REPLACE TRIGGER t_ins AFTER INSERT ON ${b.schema}.t FOR EACH ROW BEGIN NULL; END;`,
      ],
      want: {
        'table LOG': 'source', 'table GONE': 'target', 'sequence SQ': 'source', 'view Z_BASE': 'source', 'view A_TOP': 'source', 'view TXT': 'changed', 'view OLD_VIEW': 'target',
        'function TWICE': 'changed', 'package PK': 'source', 'procedure OLD_PROC': 'target', 'trigger T_INS': 'changed',
      },
      works: [['INSERT INTO t VALUES (1, 5)'], 'SELECT n FROM log ORDER BY n', [[5], [10]]],
    }))
  })

  it.concurrent('clickhouse', async () => {
    await places('clickhouse', async (_m, exec) => {
      const [a, b] = ['dboard_ca_' + rand(), 'dboard_cb_' + rand()]
      for (const x of [a, b]) await exec(`CREATE DATABASE ${quoteIdent('clickhouse', x)}`)
      return { a: { id: 'admin', db: a, schema: '' }, b: { id: 'admin', db: b, schema: '' }, drop: [a, b].map((x) => `DROP DATABASE ${quoteIdent('clickhouse', x)}`) }
    }, () => ({
      a: [
        'CREATE TABLE t (id UInt32, n Int32, CONSTRAINT c1 CHECK n < 1000) ENGINE = MergeTree ORDER BY id', 'CREATE TABLE log (n Int32, CONSTRAINT c2 CHECK n > -9) ENGINE = MergeTree ORDER BY n',
        'CREATE VIEW z_base AS SELECT id, n FROM t', 'CREATE VIEW a_top AS SELECT id FROM z_base WHERE n > 1', "CREATE VIEW txt AS SELECT 'A' AS x",
        'CREATE MATERIALIZED VIEW mv TO log AS SELECT n FROM t',
      ],
      b: [
        'CREATE TABLE t (id UInt32, n Int32, CONSTRAINT c1 CHECK n < 1000) ENGINE = MergeTree ORDER BY id', 'CREATE TABLE gone (n Int32) ENGINE = MergeTree ORDER BY n',
        "CREATE VIEW txt AS SELECT 'a' AS x", 'CREATE VIEW old_view AS SELECT n FROM gone',
      ],
      want: { 'table log': 'source', 'table gone': 'target', 'view z_base': 'source', 'view a_top': 'source', 'view txt': 'changed', 'view old_view': 'target', 'view mv': 'source' },
      works: [['INSERT INTO t VALUES (1, 5)'], 'SELECT n FROM log', [[5]]],
    }))
  })

  it.concurrent('firebird', async () => {
    const m = new Manager(memoryKeys())
    const server = (database: string) => ({ host: '127.0.0.1', port: 30501, database, user: 'SYSDBA', password: PASSWORDS.firebird, encoding: 'UTF8' as const })
    const files = [0, 1].map(() => `/var/lib/firebird/data/t_${rand()}.fdb`)
    try {
      for (const [i, f] of files.entries()) {
        await (await createAsync(server(f))).detachAsync()
        await m.connect('fb' + i, resolved(config('firebird', { id: 'c-fb' + i, database: f })))
      }
      await check(m, 'firebird', { id: 'fb0', db: files[0], schema: '' }, { id: 'fb1', db: files[1], schema: '' }, {
        a: [
          'CREATE DOMAIN d_code AS VARCHAR(20)', 'CREATE SEQUENCE sq', 'COMMIT',
          'CREATE TABLE t (id INTEGER NOT NULL PRIMARY KEY, n INTEGER CHECK (n < 1000), code d_code)', 'CREATE TABLE log (n INTEGER CHECK (n > -9))', 'COMMIT',
          'CREATE VIEW z_base AS SELECT id, n FROM t', 'COMMIT', 'CREATE VIEW a_top AS SELECT id FROM z_base WHERE n > 1', "CREATE VIEW txt AS SELECT 'A' AS x FROM rdb$database",
          'CREATE FUNCTION twice(x INTEGER) RETURNS INTEGER AS BEGIN RETURN x * 2; END', 'COMMIT',
          'CREATE PROCEDURE fill(x INTEGER) AS BEGIN INSERT INTO log VALUES (:x); INSERT INTO log VALUES (twice(:x)); END', 'COMMIT',
          'CREATE TRIGGER t_ins FOR t AFTER INSERT AS BEGIN EXECUTE PROCEDURE fill(NEW.n); END',
        ],
        b: [
          'CREATE DOMAIN d_code AS VARCHAR(20)', 'COMMIT', 'CREATE TABLE t (id INTEGER NOT NULL PRIMARY KEY, n INTEGER CHECK (n < 1000), code d_code)', 'CREATE TABLE gone (n INTEGER)', 'COMMIT',
          "CREATE VIEW txt AS SELECT 'a' AS x FROM rdb$database", 'CREATE VIEW old_view AS SELECT n FROM gone',
          'CREATE FUNCTION twice(x INTEGER) RETURNS INTEGER AS BEGIN RETURN x * 3; END', 'CREATE PROCEDURE old_proc AS BEGIN EXIT; END', 'CREATE TRIGGER t_ins FOR t AFTER INSERT AS BEGIN EXIT; END',
        ],
        want: {
          'table LOG': 'source', 'table GONE': 'target', 'sequence SQ': 'source', 'view Z_BASE': 'source', 'view A_TOP': 'source', 'view TXT': 'changed', 'view OLD_VIEW': 'target',
          'function TWICE': 'changed', 'procedure FILL': 'source', 'procedure OLD_PROC': 'target', 'trigger T_INS': 'changed',
        },
        works: [['INSERT INTO t (id, n) VALUES (1, 5)'], 'SELECT n FROM log ORDER BY n', [[5], [10]]],
      })
    } finally {
      await m.disconnectAll()
      for (const f of files) await dropAsync(server(f)).catch((e) => console.warn(String(e)))
    }
  })
})
