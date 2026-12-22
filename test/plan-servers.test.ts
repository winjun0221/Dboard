import { afterAll, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { explain, explainActual } from '../src/main/explain'
import type { Session } from '../src/main/drivers/base'
import { parsePlan, type PlanNode } from '../src/shared/plan'
import type { DriverKind, ExplainResult } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const on = process.env.DBOARD_TEST_DBS === '1'
const m = new Manager(memoryKeys())
afterAll(() => m.disconnectAll())

const DBS: DriverKind[] = ['mysql', 'mariadb', 'postgres', 'mssql', 'oracle']

const flat = (n: PlanNode[]): PlanNode[] => n.flatMap((x) => [x, ...flat(x.children)])
const nodesOf = (s: Session, r: ExplainResult) => flat(r.nodes ?? parsePlan(r.text ?? '', s.dialect))
const count = async (s: Session) => Number((await s.query('SELECT COUNT(*) FROM plan_t WHERE v = 999')).rows[0][0])

describe.runIf(on)('measured plans', () => {
  it.each(DBS)('%s', { timeout: 60_000 }, async (name) => {
    const c = name === 'postgres' ? config(name, { database: 'dboard_test' }) : config(name)
    const [id, db, schema] = [`plan-${name}`, name === 'mssql' ? 'tempdb' : c.database || 'dboard_test', name === 'postgres' ? 'public' : name === 'mssql' ? 'dbo' : name === 'oracle' ? 'SYSTEM' : '']
    await m.connect(id, resolved(c))
    const s = await m.editorSession(id, 'e', db, schema)
    const drop = () => s.run('DROP TABLE plan_t', 1).catch(() => undefined)
    await drop()
    try {
      await s.run('CREATE TABLE plan_t (id INT PRIMARY KEY, v INT)', 1)
      await s.transaction((tx) => tx.insertMany({ db, schema, table: name === 'oracle' ? 'PLAN_T' : 'plan_t' }, name === 'oracle' ? ['ID', 'V'] : ['id', 'v'], Array.from({ length: 500 }, (_, i) => [i, i % 10])))

      const q = 'SELECT v, COUNT(*) AS n FROM plan_t WHERE v < 5 GROUP BY v ORDER BY v;'
      const r = await explainActual(s, q)
      expect(r.actual).toBe(true)
      const nodes = nodesOf(s, r)
      expect(nodes.length, r.text ?? '').toBeGreaterThan(1)
      expect(nodes.every((n) => n.actual)).toBe(true)
      expect(nodes.some((n) => n.actual!.rows === 5), JSON.stringify(nodes)).toBe(true)
      expect(nodes.some((n) => /plan_t/i.test(n.label) && (n.actual!.rows === 250 || n.actual!.rows === 500)), JSON.stringify(nodes)).toBe(true)
      expect(nodes.some((n) => (n.actual!.time ?? 0) >= 0 && n.actual!.self !== null)).toBe(true)
      // The estimate runs nothing
      expect(nodesOf(s, await explain(s, q.replace(';', ''))).every((n) => !n.actual)).toBe(true)

      await expect(explainActual(s, 'DROP TABLE plan_t')).rejects.toThrow()
      await expect(explainActual(s, 'SELECT 1; DELETE FROM plan_t')).rejects.toThrow()
      const upd = 'UPDATE plan_t SET v = 999 WHERE id < 20'
      if (s.dialect === 'mysql') {
        await expect(explainActual(s, upd)).rejects.toThrow()
      } else {
        expect(nodesOf(s, await explainActual(s, upd)).some((n) => n.actual!.rows === 20)).toBe(true)
        expect(await count(s)).toBe(0)
        await expect(explainActual(s, 'UPDATE plan_t SET id = 1')).rejects.toThrow()
        // Inside the user's transaction only the measured statement is undone
        await s.setManualCommit(true)
        await s.runManaged('UPDATE plan_t SET v = 999 WHERE id = 400', 1)
        await explainActual(s, upd)
        expect(await count(s)).toBe(1)
        await expect(explainActual(s, 'UPDATE plan_t SET id = 1')).rejects.toThrow()
        expect(await count(s)).toBe(1)
        await s.endTransaction(true)
        await s.setManualCommit(false)
        expect(await count(s)).toBe(1)
        // Ordinary statements still work and commit
        await s.runManaged('UPDATE plan_t SET v = 999 WHERE id = 401', 1)
        expect((await (await m.editorSession(id, 'e2', db, schema)).query('SELECT COUNT(*) FROM plan_t WHERE v = 999')).rows[0][0]).toSatisfy((x: unknown) => Number(x) === 2)
      }
      expect((await s.run('SELECT id FROM plan_t', 3))[0].rows.length).toBe(3)
    } finally {
      await drop()
      await m.disconnect(id)
    }
  })
})
