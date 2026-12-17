// Firebird 조각 (서버 없이): 문장 나누기(SET TERM·PSQL), 설계 SQL, 사용자 SQL, 타입 바꾸기, 트리거 종류, 트랜잭션 옵션
import { describe, expect, it } from 'vitest'
import { ISOLATION_READ_COMMITTED, ISOLATION_REPEATABLE_READ, ISOLATION_SERIALIZABLE } from 'node-firebird'
import { firebirdStatement, firebirdTxOptions, triggerEvent } from '../src/main/drivers/firebird'
import { checkDesign, designSql, FB_DDL_TX, objectSql } from '../src/shared/alter'
import { kindOf, mapType } from '../src/shared/compare'
import { firebirdRestartIdentity, selectPage } from '../src/shared/dialect'
import { buildChange } from '../src/shared/edit'
import { features } from '../src/shared/features'
import { maintenanceSql } from '../src/shared/maintenance'
import { splitSql } from '../src/shared/sql'
import { lintSql } from '../src/shared/sqllint'
import { userSql } from '../src/shared/users'
import type { TableDesign } from '../src/shared/types'

const texts = (sql: string) => splitSql(sql, 'firebird').map((s) => s.text)

describe('firebird statements', () => {
  it('splits PSQL with and without SET TERM', () => {
    const sql = [
      'CREATE TABLE t (id INT);',
      'SET TERM ^;',
      'CREATE PROCEDURE p AS',
      '  DECLARE VARIABLE n INT;',
      'BEGIN',
      '  IF (1 = 1) THEN',
      '  BEGIN',
      '    n = CASE WHEN n > 0 THEN 1 ELSE 0 END;',
      '  END',
      '  WHILE (n < 3) DO n = n + 1;',
      'END^',
      'SET TERM ; ^',
      "INSERT INTO t VALUES (1); -- 'x;'",
      'EXECUTE BLOCK RETURNS (v INT) AS BEGIN v = 1; SUSPEND; END;',
      "SELECT 'a;b' FROM RDB$DATABASE",
    ].join('\n')
    const out = texts(sql)
    expect(out).toHaveLength(5)
    expect(out[0]).toBe('CREATE TABLE t (id INT)')
    expect(out[1]).toMatch(/^CREATE PROCEDURE p AS[\s\S]*WHILE \(n < 3\) DO n = n \+ 1;\nEND$/)
    expect(out[2]).toBe('INSERT INTO t VALUES (1)')
    // 문장 뒤 주석은 다음 문장에 붙는다 (다른 DB와 같음)
    expect(out[3]).toMatch(/EXECUTE BLOCK RETURNS \(v INT\) AS BEGIN v = 1; SUSPEND; END$/)
    expect(out[4]).toBe("SELECT 'a;b' FROM RDB$DATABASE")
  })

  it('splits packages, triggers and DECLARE FUNCTION blocks', () => {
    const out = texts([
      'CREATE OR ALTER PACKAGE pk AS BEGIN FUNCTION f RETURNS INT; END;',
      'RECREATE PACKAGE BODY pk AS BEGIN FUNCTION f RETURNS INT AS BEGIN RETURN 1; END END;',
      'CREATE TRIGGER tr FOR t BEFORE INSERT AS BEGIN IF (NEW.id IS NULL) THEN NEW.id = 0; END;',
      'EXECUTE BLOCK AS DECLARE FUNCTION g RETURNS INT AS BEGIN RETURN 2; END BEGIN END;',
      'SELECT 1 FROM RDB$DATABASE;',
    ].join('\n'))
    expect(out).toHaveLength(5)
    expect(out[3]).toMatch(/^EXECUTE BLOCK[\s\S]*BEGIN END$/)
  })

  it('lint skips Firebird system tables', () => {
    const schema = { T: ['A'] }
    expect(lintSql('SELECT * FROM RDB$RELATIONS r JOIN MON$ATTACHMENTS m ON 1 = 1 JOIN SEC$USERS u ON 1 = 1', 'firebird', schema)).toEqual([])
    expect(lintSql('SELECT * FROM NOPE', 'firebird', schema)).toHaveLength(1)
  })

  it('strips the trailing terminator before sending', () => {
    expect(firebirdStatement('  SELECT 1 FROM RDB$DATABASE ;; ')).toBe('SELECT 1 FROM RDB$DATABASE')
  })

  it('maps SET TRANSACTION options', () => {
    expect(firebirdTxOptions('')).toEqual({ isolation: ISOLATION_READ_COMMITTED, readOnly: false, wait: true })
    expect(firebirdTxOptions(' SNAPSHOT NO WAIT')).toMatchObject({ isolation: ISOLATION_REPEATABLE_READ, wait: false })
    expect(firebirdTxOptions(' READ ONLY ISOLATION LEVEL SNAPSHOT TABLE STABILITY')).toMatchObject({ isolation: ISOLATION_SERIALIZABLE, readOnly: true })
    expect(firebirdTxOptions(' WAIT LOCK TIMEOUT 15')).toMatchObject({ wait: true, waitTimeout: 15 })
    expect(firebirdTxOptions(' READ COMMITTED', true).readOnly).toBe(true)
    expect(FB_DDL_TX).toBe('SET TRANSACTION WAIT LOCK TIMEOUT 15')
  })

  it('decodes trigger types', () => {
    expect(triggerEvent(1)).toBe('BEFORE INSERT')
    expect(triggerEvent(2)).toBe('AFTER INSERT')
    expect(triggerEvent(6)).toBe('AFTER DELETE')
    expect(triggerEvent(17)).toBe('BEFORE INSERT OR UPDATE')
    expect(triggerEvent(114)).toBe('AFTER INSERT OR UPDATE OR DELETE')
    expect(triggerEvent(8192)).toBe('ON CONNECT')
    expect(triggerEvent(8196)).toBe('ON TRANSACTION ROLLBACK')
  })
})

describe('firebird SQL generation', () => {
  const place = { db: '/data/x.fdb', schema: '' }
  const table: TableDesign = {
    name: 'ITEMS',
    comment: '물건',
    columns: [
      { name: 'ID', type: 'INTEGER', nullable: false, default: '', autoIncrement: true, comment: '', generated: false, orig: null },
      { name: 'NAME', type: 'VARCHAR(50)', nullable: false, default: "'x'", autoIncrement: false, comment: '이름', generated: false, orig: null },
    ],
    primaryKey: ['ID'],
    pkName: '',
    indexes: [{ name: 'IX_NAME', columns: ['NAME'], unique: false, orig: null }],
    foreignKeys: [],
    unsupported: [],
  }

  it('creates a table in one SET TRANSACTION … COMMIT', () => {
    const st = designSql('firebird', place, null, table).statements
    expect(st[0]).toBe(FB_DDL_TX)
    expect(st.at(-1)).toBe('COMMIT')
    expect(st.join('\n')).toMatch(/CREATE TABLE "ITEMS" \(\n {2}"ID" INTEGER GENERATED BY DEFAULT AS IDENTITY NOT NULL,\n {2}"NAME" VARCHAR\(50\) DEFAULT 'x' NOT NULL/)
    expect(st).toContain('CREATE INDEX "IX_NAME" ON "ITEMS" ("NAME")')
    expect(st).toContain(`COMMENT ON COLUMN "ITEMS"."NAME" IS '이름'`)
  })

  it('alters columns with Firebird syntax', () => {
    const before: TableDesign = { ...table, columns: table.columns.map((c) => ({ ...c, orig: c.name })), indexes: table.indexes.map((i) => ({ ...i, orig: i.name })) }
    const after: TableDesign = JSON.parse(JSON.stringify(before))
    Object.assign(after.columns[1], { name: 'TITLE', type: 'VARCHAR(80)', default: '', nullable: true })
    after.indexes[0].columns = ['TITLE']
    after.columns.push({ name: 'QTY', type: 'INTEGER', nullable: false, default: '0', autoIncrement: false, comment: '', generated: false, orig: null })
    after.columns[0].autoIncrement = false
    const st = designSql('firebird', place, before, after).statements
    expect(st).toEqual(expect.arrayContaining([
      'ALTER TABLE "ITEMS" ALTER COLUMN "NAME" TO "TITLE"',
      'ALTER TABLE "ITEMS" ALTER COLUMN "TITLE" TYPE VARCHAR(80)',
      'ALTER TABLE "ITEMS" ALTER COLUMN "TITLE" DROP DEFAULT',
      'ALTER TABLE "ITEMS" ALTER COLUMN "TITLE" DROP NOT NULL',
      'ALTER TABLE "ITEMS" ALTER COLUMN "ID" DROP IDENTITY',
      'ALTER TABLE "ITEMS" ADD "QTY" INTEGER DEFAULT 0 NOT NULL',
    ]))
    // 이미 있는 열을 IDENTITY로는 못 바꾼다 · 표 이름은 못 바꾼다 · RESTRICT 없음
    const ident: TableDesign = JSON.parse(JSON.stringify(before))
    Object.assign(ident.columns[1], { autoIncrement: true, default: '' })
    expect(() => designSql('firebird', place, before, ident)).toThrow(/IDENTITY/)
    expect(() => designSql('firebird', place, before, { ...before, name: 'OTHER' })).toThrow()
    expect(() => checkDesign('firebird', { ...after, foreignKeys: [{ name: 'FK', columns: ['QTY'], refSchema: '', refTable: 'T', refColumns: ['ID'], onDelete: 'RESTRICT', onUpdate: 'NO ACTION', orig: null }] })).toThrow(/RESTRICT/)
    expect(() => objectSql('firebird', { db: '', schema: '', table: 'T' }, 'table', 'rename', 'U')).toThrow()
    expect(objectSql('firebird', { db: '', schema: '', table: 'T' }, 'table', 'truncate')).toEqual(['DELETE FROM "T"'])
    expect(features('firebird')).toMatchObject({ renameTable: false, renameView: false, transactions: true })
  })

  it('pages, edits keyless rows and restarts identities', () => {
    const ref = { db: '', schema: '', table: 'T' }
    expect(selectPage('firebird', ref, { filter: '', order: [], offset: 10, limit: 5 }, false)).toMatch(/OFFSET 10 ROWS FETCH NEXT 6 ROWS ONLY$/)
    const del = buildChange('firebird', ref, { kind: 'all', columns: ['A', 'B'] }, { op: 'delete', key: [1, null] })
    expect(del.sql).toBe('DELETE FROM "T" WHERE "A" = ? AND "B" IS NULL ROWS 1')
    expect(firebirdRestartIdentity('"T"', '"ID"')).toBe(`EXECUTE BLOCK AS DECLARE m BIGINT; BEGIN SELECT COALESCE(MAX("ID"), 0) FROM "T" INTO :m; EXECUTE STATEMENT 'ALTER TABLE "T" ALTER COLUMN "ID" RESTART WITH ' || (m + 1); END`)
    expect(maintenanceSql('firebird', ref, 'stats')[0]).toMatch(/^EXECUTE BLOCK[\s\S]*SET STATISTICS INDEX/)
    expect(maintenanceSql('firebird', ref, 'rebuild')).toHaveLength(2)
  })

  it('writes user SQL', () => {
    expect(userSql('firebird', { kind: 'create', name: 'kim', host: '', password: "p'w", login: true }, false)).toEqual(["CREATE USER KIM PASSWORD 'p''w'"])
    expect(userSql('firebird', { kind: 'password', name: 'kim', host: '', password: 'x' }, true)).toEqual(["ALTER USER KIM PASSWORD '********'"])
    expect(userSql('firebird', { kind: 'grant', name: 'kim', host: '', privileges: ['SELECT', 'INSERT'], db: '', schema: '', table: 'T' }, false)).toEqual(['GRANT SELECT, INSERT ON TABLE "T" TO USER KIM'])
    expect(userSql('firebird', { kind: 'revoke', name: 'a b', host: '', privileges: ['ALL'], db: '', schema: '', table: 'T' }, false)).toEqual(['REVOKE ALL ON TABLE "T" FROM USER "a b"'])
    expect(userSql('firebird', { kind: 'grant', name: 'kim', host: '', privileges: ['SELECT'], db: '', schema: '', table: '' }, false)[0]).toMatch(/^EXECUTE BLOCK[\s\S]*GRANT SELECT ON "' \|\| REPLACE\(n, '"', '""'\) \|\| '" TO USER KIM'/)
    expect(userSql('firebird', { kind: 'drop', name: 'kim', host: '' }, false)).toEqual(['DROP USER KIM'])
  })

  it('maps types to and from Firebird', () => {
    expect(mapType('postgres', 'firebird', 'text')).toBe('BLOB SUB_TYPE TEXT')
    expect(mapType('postgres', 'firebird', 'varchar(50)')).toBe('VARCHAR(50)')
    expect(mapType('postgres', 'firebird', 'varchar(10000)')).toBe('BLOB SUB_TYPE TEXT')
    expect(mapType('postgres', 'firebird', 'boolean')).toBe('BOOLEAN')
    expect(mapType('postgres', 'firebird', 'bytea')).toBe('BLOB SUB_TYPE BINARY')
    expect(mapType('postgres', 'firebird', 'numeric(6,2)')).toBe('DECIMAL(6,2)')
    expect(mapType('postgres', 'firebird', 'timestamptz')).toBe('TIMESTAMP WITH TIME ZONE')
    expect(mapType('mysql', 'firebird', 'tinyint')).toBe('SMALLINT')
    expect(kindOf('firebird', 'BLOB SUB_TYPE TEXT').kind).toBe('text')
    expect(kindOf('firebird', 'BLOB SUB_TYPE BINARY').kind).toBe('binary')
    expect(kindOf('firebird', 'CHAR(16) CHARACTER SET OCTETS').kind).toBe('binary')
    expect(mapType('firebird', 'postgres', 'DOUBLE PRECISION')).toMatch(/double precision/i)
    expect(mapType('firebird', 'mysql', 'BLOB SUB_TYPE TEXT')).toMatch(/text/i)
    expect(mapType('firebird', 'postgres', 'INT128')).toMatch(/numeric\(38/i)
  })
})
