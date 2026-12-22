// explain: plan without running the statement; explainActual: runs it and measures each step.
// SQLite EXPLAIN QUERY PLAN (redrawn as a tree) · PostgreSQL EXPLAIN · MySQL EXPLAIN FORMAT=TREE (table form on MariaDB etc.) · SQL Server SHOWPLAN_TEXT
// Oracle EXPLAIN PLAN + DBMS_XPLAN · ClickHouse/DuckDB EXPLAIN
import { features } from '../shared/features'
import { parseDuck, parseMaria, parseShowplan, pgSummary, planText, type PlanNode } from '../shared/plan'
import { findParams, firstKeyword, isReadOnlyQuery, mask, splitSql } from '../shared/sql'
import { t } from '../shared/i18n'
import { isNosql } from '../shared/nosql'
import type { LintIssue } from '../shared/sqllint'
import type { Cell, ExplainResult } from '../shared/types'
import type { Session } from './drivers/base'
import { errorMessage } from './errors'

export async function explain(s: Session, sql: string): Promise<ExplainResult> {
  if (isNosql(s.dialect)) throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
  const text = sql.trim().replace(/;+\s*$/, '')
  switch (s.dialect) {
    case 'sqlite': {
      const [r] = await s.runManaged('EXPLAIN QUERY PLAN ' + text, 100_000)
      const nodes = (r?.rows ?? []).map((x) => ({ id: Number(x[0]), parent: Number(x[1]), detail: String(x[3] ?? '') }))
      const lines: string[] = []
      const walk = (parent: number, depth: number) => {
        for (const n of nodes.filter((x) => x.parent === parent && x.id !== parent)) {
          lines.push('   '.repeat(Math.max(0, depth - 1)) + (depth ? '└─ ' : '') + n.detail)
          walk(n.id, depth + 1)
        }
      }
      walk(0, 0)
      return { text: lines.join('\n'), result: null }
    }
    case 'postgres': {
      const [r] = await s.runManaged('EXPLAIN ' + text, 100_000)
      return { text: (r?.rows ?? []).map((x) => String(x[0] ?? '')).join('\n'), result: null }
    }
    case 'mysql': {
      // Not runManaged: its row limit would show up in the plan as a LIMIT the statement does not have
      try {
        return { text: String((await s.query('EXPLAIN FORMAT=TREE ' + text)).rows[0]?.[0] ?? ''), result: null }
      } catch {
        // MariaDB/older MySQL have no tree format → use the table form
        return { text: null, result: { sql: text, ...(await s.query('EXPLAIN ' + text)), truncated: false, affected: null, ms: 0 } }
      }
    }
    case 'oracle': {
      // Written to PLAN_TABLE and read via DBMS_XPLAN (statement is not run)
      const id = 'dboard_' + Math.random().toString(36).slice(2, 10)
      await s.runManaged(`EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${text}`, 1)
      const [r] = await s.runManaged(`SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY('PLAN_TABLE', '${id}', 'TYPICAL'))`, 100_000)
      await s.run(`DELETE FROM plan_table WHERE statement_id = '${id}'`, 1).catch(() => undefined)
      return { text: (r?.rows ?? []).map((x) => String(x[0] ?? '')).join('\n'), result: null }
    }
    case 'clickhouse': {
      const [r] = await s.runManaged('EXPLAIN ' + text, 100_000)
      return { text: (r?.rows ?? []).map((x) => String(x[0] ?? '')).join('\n'), result: null }
    }
    case 'firebird': {
      // PLAN text the server returns on prepare (statement is not run)
      const plan = (s as Session & { plan?: (sql: string) => Promise<string> }).plan
      if (!plan) throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
      return { text: (await plan.call(s, text)) || t('계획이 없어요 (표를 읽지 않는 문장)'), result: null }
    }
    case 'duckdb': {
      // Two columns, explain_key and explain_value (value is box-drawing text)
      const [r] = await s.runManaged('EXPLAIN ' + text, 100_000)
      return { text: (r?.rows ?? []).map((x) => String(x[1] ?? '')).join('\n'), result: null }
    }
    case 'mssql': {
      // SHOWPLAN_TEXT must be alone in its batch; while on, statements aren't executed
      await s.run('SET SHOWPLAN_TEXT ON', 1)
      try {
        const res = await s.run(text, 100_000)
        return { text: res.filter((r) => r.columns).map((r) => r.rows.map((x) => String(x[0] ?? '')).join('\n')).join('\n\n'), result: null }
      } finally {
        await s.run('SET SHOWPLAN_TEXT OFF', 1).catch(() => undefined)
      }
    }
  }
}

const MEASURED = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE'])

/** Runs the statement for real and returns its plan with times and row counts. What it changes is always undone */
export async function explainActual(s: Session, sql: string): Promise<ExplainResult> {
  const d = s.dialect
  if (!features(d).actualPlan) throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
  const list = splitSql(sql, d, { semicolon: true })
  if (list.length !== 1) throw new Error(t('실제 실행 계획은 문장 하나씩만 볼 수 있어요'))
  const text = list[0].text.trim().replace(/;+\s*$/, '')
  // Other statements could commit on their own (DDL), which nothing can undo
  if (!MEASURED.has(firstKeyword(text, d)) || /\b(COMMIT|ROLLBACK)\b/i.test(mask(text, d))) throw new Error(t('실제 실행 계획은 SELECT·INSERT·UPDATE·DELETE 같은 문장만 볼 수 있어요'))
  const lines = (r: { rows: Cell[][] } | undefined) => (r?.rows ?? []).map((x) => String(x[0] ?? '')).join('\n')
  const structured = (nodes: PlanNode[], summary: string[] = []): ExplainResult => ({ text: planText(nodes), result: null, actual: true, nodes, summary })

  switch (d) {
    case 'postgres': {
      const out = await s.dryRun(async (tx) => lines((await tx.run('EXPLAIN (ANALYZE, BUFFERS) ' + text, 100_000))[0]))
      return { text: out, result: null, actual: true, summary: pgSummary(out) }
    }
    case 'mysql': {
      // MyISAM tables cannot be rolled back
      if (!isReadOnlyQuery(text, d)) throw new Error(t('MySQL·MariaDB는 조회하는 문장만 실제 실행 계획을 볼 수 있어요 (바꾸는 문장을 확실히 되돌릴 수 없는 표가 있어요)'))
      const version = String((await s.query('SELECT VERSION()')).rows[0]?.[0] ?? '')
      if (/mariadb/i.test(version)) return structured(parseMaria(lines(await s.query('ANALYZE FORMAT=JSON ' + text))))
      const [major, minor, patch] = version.split(/[.-]/).map(Number)
      if (major < 8 || (major === 8 && minor === 0 && patch < 18)) throw new Error(t('MySQL 8.0.18부터 실제 실행 계획을 볼 수 있어요 (지금 {v})', { v: version }))
      return { text: lines(await s.query('EXPLAIN ANALYZE ' + text)).trimEnd(), result: null, actual: true }
    }
    case 'mssql': {
      const xml = await s.dryRun(async (tx) => {
        try {
          // One batch: a single SELECT would be cancelled at the row limit, before its plan arrives
          const res = await tx.run(`SET STATISTICS XML ON;\n${text}\n;SET STATISTICS XML OFF;`, 1)
          return res.filter((r) => r.columns?.length === 1 && /Showplan/i.test(r.columns[0].name)).map((r) => String(r.rows[0]?.[0] ?? '')).join('\n')
        } finally {
          await tx.exec('SET STATISTICS XML OFF').catch(() => undefined)
        }
      })
      if (!xml) throw new Error(t('서버가 실행 계획을 주지 않았어요 (SHOWPLAN 권한이 필요해요)'))
      const { nodes, summary } = parseShowplan(xml)
      return structured(nodes, summary)
    }
    case 'oracle': {
      const out = await s.dryRun(async (tx) => {
        await tx.exec('ALTER SESSION SET statistics_level = ALL')
        try {
          if (isReadOnlyQuery(text, d)) await tx.drain(text)
          else await tx.exec(text)
          return lines(await tx.query("SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR(NULL, NULL, 'ALLSTATS LAST +COST'))"))
        } finally {
          await tx.exec('ALTER SESSION SET statistics_level = TYPICAL').catch(() => undefined)
        }
      })
      if (!/^\|\s*Id\s*\|/m.test(out)) throw new Error(t('실제 실행 계획을 읽지 못했어요. V$SESSION·V$SQL·V$SQL_PLAN_STATISTICS_ALL을 볼 권한이 필요해요.') + '\n' + out.trim())
      return { text: out, result: null, actual: true }
    }
    case 'duckdb': {
      const { nodes, summary } = parseDuck(await s.dryRun(async (tx) => String((await tx.run('EXPLAIN (ANALYZE, FORMAT JSON) ' + text, 100))[0]?.rows[0]?.[1] ?? '{}')))
      return structured(nodes, summary)
    }
    default:
      throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
  }
}

/**
 * SQL check: ask the server via EXPLAIN instead of running, to find syntax/table/column/permission errors.
 * Only plannable statements (SELECT, WITH, INSERT, UPDATE, DELETE, MERGE, REPLACE; ClickHouse: SELECT, WITH); skipped if query variables exist
 */
export async function checkStatements(s: Session, text: string): Promise<{ checked: number; skipped: number; issues: LintIssue[] }> {
  const d = s.dialect
  const out: { checked: number; skipped: number; issues: LintIssue[] } = { checked: 0, skipped: 0, issues: [] }
  // SQL Server is also split per statement (;): splitting only by GO would make a whole batch one error.
  // Statements using separately declared variables (@name) can't be checked alone, so they are skipped
  for (const st of splitSql(text, d, { semicolon: true })) {
    const kw = firstKeyword(st.text, d)
    const ok = d === 'clickhouse' ? ['SELECT', 'WITH'].includes(kw) : ['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE'].includes(kw)
    if (!ok || findParams(st.text, d).length || (d === 'mssql' && /(^|[^@\w])@[\p{L}_#]/u.test(mask(st.text, d)))) {
      out.skipped++
      continue
    }
    out.checked++
    try {
      await explain(s, st.text)
    } catch (e) {
      out.issues.push({ from: st.from, to: st.to, severity: 'error', message: errorMessage(e) })
    }
  }
  return out
}
