import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { explainActual } from '../src/main/explain'
import { misestimate, parseMaria, parsePlan, parseShowplan, pgSummary, planMs, planText, type PlanNode } from '../src/shared/plan'
import { config, memoryKeys, resolved } from './exercise'

const near = (n: number | null | undefined, x: number) => expect(n).toBeCloseTo(x, 5)

describe('reading measured plans', () => {
  it('PostgreSQL: loops, workers, steps never run, and the lines after the tree', () => {
    const text = `Limit  (cost=1.00..2.00 rows=10 width=4) (actual time=10.0..40.0 rows=10 loops=1)
  Buffers: shared hit=5
  ->  Gather  (cost=1.00..9.00 rows=30 width=4) (actual time=10.0..39.0 rows=30 loops=1)
        Workers Planned: 2
        Workers Launched: 2
        ->  Nested Loop  (cost=0.00..8.00 rows=10 width=4) (actual time=1.0..36.0 rows=10 loops=3)
              ->  Parallel Seq Scan on a  (cost=0.00..3.00 rows=10 width=4) (actual time=0.5..6.0 rows=10.00 loops=3)
              ->  Index Scan using i on b  (cost=0.00..1.00 rows=1 width=4) (actual time=0.5..1.5 rows=1 loops=60)
  ->  Seq Scan on c  (cost=0.00..1.00 rows=7 width=4) (never executed)
Planning:
  Buffers: shared hit=1
Planning Time: 0.100 ms
Execution Time: 41.000 ms`
    const [limit] = parsePlan(text, 'postgres')
    expect(limit.label).toBe('Limit')
    expect(limit.details).toEqual(['Buffers: shared hit=5'])
    const [gather, c] = limit.children
    near(gather.actual!.time, 39)
    near(limit.actual!.self, 1)
    const loop = gather.children[0]
    // 36 ms in each of the 3 processes at once
    near(loop.actual!.time, 36)
    near(loop.actual!.rows, 30)
    near(loop.children[0].actual!.time, 6)
    near(loop.children[1].actual!.time, 30)
    near(loop.children[1].actual!.rows, 60)
    near(loop.actual!.self, 0)
    expect(c.actual!.never).toBe(true)
    expect(c.details).toEqual([])
    expect(pgSummary(text)).toEqual(['Planning Time: 0.100 ms', 'Execution Time: 41.000 ms'])
    expect(pgSummary('Seq Scan on a  (cost=0.00..1.00 rows=1 width=4)\n  Filter: (x > 1)')).toEqual([])
  })

  it('MySQL: decimal rows, exponents, and costs written as a range', () => {
    const [n] = parsePlan('-> Nested loop  (cost=0.35..12.5 rows=1.2e+3) (actual time=0.05..2.5 rows=4.5 loops=2)\n    -> Table scan on t  (cost=0.35 rows=3) (actual time=0.02..0.5 rows=3 loops=2)\n    -> Zero rows  (cost=0..0 rows=0) (never executed)', 'mysql')
    expect([n.label, n.cost, n.rows]).toEqual(['Nested loop', 12.5, 1200])
    near(n.actual!.time, 5)
    near(n.actual!.self, 4)
    near(n.actual!.rows, 9)
    expect(n.children[1]).toMatchObject({ label: 'Zero rows', actual: { never: true } })
  })

  it('MariaDB JSON', () => {
    const [q] = parseMaria(JSON.stringify({
      query_optimization: { r_total_time_ms: 0.1 },
      query_block: {
        select_id: 1, cost: 5, r_loops: 1, r_total_time_ms: 10,
        filesort: {
          sort_key: 't.v', r_loops: 1, r_total_time_ms: 2, r_output_rows: 4,
          temporary_table: { nested_loop: [
            { table: { table_name: 'a', access_type: 'ALL', r_loops: 1, rows: 100, r_rows: 100, r_table_time_ms: 3, r_other_time_ms: 1, r_filtered: 50, attached_condition: 'a.v > 1' } },
            { table: { table_name: 'b', access_type: 'ref', key: 'k', r_loops: 50, rows: 1, r_rows: 2, r_table_time_ms: 2, r_other_time_ms: 0, r_filtered: 100 } },
          ] },
        },
      },
    }))
    expect(q.label).toBe('Select #1')
    near(q.actual!.time, 10)
    near(q.actual!.self, 2)
    const sort = q.children[0]
    near(sort.actual!.time, 8)
    near(sort.actual!.self, 2)
    const loop = sort.children[0].children[0]
    expect(loop.label).toBe('Nested loop')
    expect(loop.children.map((x) => [x.label, x.actual!.rows, x.actual!.est])).toEqual([['ALL a', 100, 100], ['ref b (k)', 100, 50]])
    expect(loop.children[0].details).toEqual(['a.v > 1', 'Kept by the condition: 50%'])
  })

  it('SQL Server XML: threads, batch mode, conditions and missing indexes', () => {
    const { nodes, summary } = parseShowplan(`<ShowPlanXML xmlns="x"><BatchSequence><Batch><Statements><StmtSimple StatementText="select &lt;1&gt;"><QueryPlan>
<MissingIndexes><MissingIndexGroup Impact="90"><MissingIndex Database="[d]" Schema="[dbo]" Table="[t]"><ColumnGroup Usage="EQUALITY"><Column Name="[a]" ColumnId="1"/></ColumnGroup><ColumnGroup Usage="INCLUDE"><Column Name="[b]" ColumnId="2"/></ColumnGroup></MissingIndex></MissingIndexGroup></MissingIndexes>
<QueryTimeStats CpuTime="30" ElapsedTime="1500" />
<RelOp NodeId="0" PhysicalOp="Sort" LogicalOp="TopN Sort" EstimateRows="1" EstimatedTotalSubtreeCost="0.5"><RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="4" ActualElapsedms="20" ActualExecutions="1"/></RunTimeInformation>
<TopSort><OrderBy><OrderByColumn Ascending="0"><ColumnReference Table="[t]" Column="v"/></OrderByColumn></OrderBy>
<RelOp NodeId="1" PhysicalOp="Compute Scalar" LogicalOp="Compute Scalar" EstimateRows="1" EstimatedTotalSubtreeCost="0.4"><ComputeScalar>
<RelOp NodeId="2" PhysicalOp="Table Scan" LogicalOp="Table Scan" EstimateRows="2" EstimateRewinds="4" EstimatedTotalSubtreeCost="0.3"><RunTimeInformation><RunTimeCountersPerThread Thread="1" ActualRows="300" ActualElapsedms="12" ActualExecutions="1"/><RunTimeCountersPerThread Thread="2" ActualRows="500" ActualElapsedms="15" ActualExecutions="1"/><RunTimeCountersPerThread Thread="0" ActualRows="0" ActualElapsedms="0" ActualExecutions="0"/></RunTimeInformation>
<TableScan><Object Schema="[dbo]" Table="[t]" Alias="[x]"/><Predicate><ScalarOperator ScalarString="[x].[v]&gt;(2)"><Compare/></ScalarOperator></Predicate></TableScan></RelOp></ComputeScalar></RelOp></TopSort></RelOp>
</QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`)
    const [sort] = nodes
    expect(sort).toMatchObject({ label: 'Sort (TopN Sort)', details: ['Order by: v DESC'], actual: { time: 20, self: 5, rows: 4 } })
    const [compute] = sort.children
    expect(compute.actual).toMatchObject({ time: 15, self: 0, rows: null })
    const [scan] = compute.children
    expect(scan).toMatchObject({ label: 'Table Scan dbo.t x', details: ['Predicate: [x].[v]>(2)'], actual: { time: 15, rows: 800, est: 10, loops: 2 } })
    expect(misestimate(scan)).toBe(80)
    expect(summary[0]).toContain('1.50 s')
    expect(summary[2]).toContain('dbo.t (a)')
    expect(summary[2]).toContain('INCLUDE (b)')
  })

  it('Oracle DISPLAY_CURSOR', () => {
    const [n] = parsePlan(`SQL_ID  abc, child number 0
| Id  | Operation          | Name | Starts | E-Rows | Cost (%CPU)| A-Rows |   A-Time   | Buffers |
|   0 | SELECT STATEMENT   |      |      1 |        |     3 (100)|      2 |00:00:01.50 |       3 |
|*  1 |  TABLE ACCESS FULL | T    |      1 |      1 |     3   (0)|   2000K|00:00:01.25 |       3 |
|   2 |  INDEX RANGE SCAN  | I    |      0 |      1 |     1   (0)|      0 |00:00:00.01 |       0 |

Predicate Information (identified by operation id):
   1 - filter("ID">1)`, 'oracle')
    near(n.actual!.time, 1500)
    expect(n.children[0]).toMatchObject({ label: 'TABLE ACCESS FULL T', cost: 3, rows: 1, details: ['filter("ID">1)'], actual: { time: 1250, rows: 2_000_000, est: 1, loops: 1 } })
    expect(n.children[1].actual!.never).toBe(true)
  })

  it('writes times and spots estimates that were far off', () => {
    expect([planMs(0.0214), planMs(3.44), planMs(250.4), planMs(1500), planMs(12_340)]).toEqual(['0.021 ms', '3.4 ms', '250 ms', '1.50 s', '12.3 s'])
    const n = (rows: number, est: number): PlanNode => ({ label: 'x', details: [], cost: null, rows: est, children: [], actual: { time: 1, self: 1, rows, est, loops: 1 } })
    expect([misestimate(n(50, 1)), misestimate(n(2000, 100)), misestimate(n(0, 1000)), misestimate(n(900, 100))]).toEqual([null, 20, -1000, null])
    expect(planText([{ ...n(5, 5), children: [n(1, 1)] }]).split('\n')[1]).toMatch(/^-> x {2}\(/)
  })
})

describe('DuckDB', () => {
  it('measures a query, and undoes a change', async () => {
    const m = new Manager(memoryKeys())
    try {
      await m.connect('x', resolved(config('files', { file: process.cwd() + '/test' })))
      const s = await m.editorSession('x', 'e', 'memory', 'main')
      await s.exec('CREATE TABLE t AS SELECT i AS id, i % 10 AS v FROM range(1000) r(i)')
      const r = await explainActual(s, 'SELECT v, COUNT(*) FROM t WHERE v < 5 GROUP BY v ORDER BY v')
      const all = (x: PlanNode[]): PlanNode[] => x.flatMap((y) => [y, ...all(y.children)])
      const nodes = all(r.nodes!)
      expect(nodes.some((n) => n.actual!.rows === 5)).toBe(true)
      expect(nodes.some((n) => /SCAN/.test(n.label) && n.actual!.rows === 500), r.text!).toBe(true)
      expect(nodes.every((n) => n.actual!.time !== null && !/EXPLAIN|RESULT.COLLECTOR/.test(n.label))).toBe(true)
      expect(r.summary).toHaveLength(1)
      const left = async () => Number((await s.query('SELECT COUNT(*) FROM t')).rows[0][0])
      await explainActual(s, 'DELETE FROM t WHERE v = 1')
      expect(await left()).toBe(1000)
      // DuckDB has no savepoints
      await s.setManualCommit(true)
      await s.runManaged('DELETE FROM t WHERE id = 1', 1)
      await expect(explainActual(s, 'DELETE FROM t')).rejects.toThrow()
      expect(await left()).toBe(999)
      await s.endTransaction(false)
      expect(await left()).toBe(1000)
    } finally {
      await m.disconnectAll()
    }
  })
})
