// Execution plan without running the statement (no ANALYZE). SQLite EXPLAIN QUERY PLAN (redrawn as a tree) · PostgreSQL EXPLAIN · MySQL EXPLAIN FORMAT=TREE (table form on MariaDB etc.) · SQL Server SHOWPLAN_TEXT
// Oracle EXPLAIN PLAN + DBMS_XPLAN · ClickHouse/DuckDB EXPLAIN
import { findParams, firstKeyword, mask, splitSql } from '../shared/sql'
import { t } from '../shared/i18n'
import { isNosql } from '../shared/nosql'
import type { LintIssue } from '../shared/sqllint'
import type { ExplainResult } from '../shared/types'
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
      try {
        const [r] = await s.runManaged('EXPLAIN FORMAT=TREE ' + text, 100)
        return { text: String(r?.rows[0]?.[0] ?? ''), result: null }
      } catch {
        // MariaDB/older MySQL have no tree format → use the table form
        const [r] = await s.runManaged('EXPLAIN ' + text, 10_000)
        return { text: null, result: r ?? null }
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
