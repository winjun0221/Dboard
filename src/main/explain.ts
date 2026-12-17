// 실행 계획 (문장은 실행하지 않음 — ANALYZE 없이). DB마다:
// SQLite EXPLAIN QUERY PLAN(나무로 다시 그림) · PostgreSQL EXPLAIN · MySQL EXPLAIN FORMAT=TREE(안 되면 표: MariaDB 등) · SQL Server SHOWPLAN_TEXT
// · Oracle EXPLAIN PLAN + DBMS_XPLAN · ClickHouse·DuckDB EXPLAIN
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
        // MariaDB·오래된 MySQL은 나무 모양이 없다 → 표로
        const [r] = await s.runManaged('EXPLAIN ' + text, 10_000)
        return { text: null, result: r ?? null }
      }
    }
    case 'oracle': {
      // PLAN_TABLE에 적고 DBMS_XPLAN으로 읽는다 (문장은 실행하지 않음)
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
      // 준비할 때 서버가 주는 PLAN 글 (실행하지 않음)
      const plan = (s as Session & { plan?: (sql: string) => Promise<string> }).plan
      if (!plan) throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
      return { text: (await plan.call(s, text)) || t('계획이 없어요 (표를 읽지 않는 문장)'), result: null }
    }
    case 'duckdb': {
      // explain_key·explain_value 두 열 (값이 상자 그림 글)
      const [r] = await s.runManaged('EXPLAIN ' + text, 100_000)
      return { text: (r?.rows ?? []).map((x) => String(x[1] ?? '')).join('\n'), result: null }
    }
    case 'mssql': {
      // SHOWPLAN_TEXT는 배치에 혼자 있어야 하고, 켜져 있는 동안 문장은 실행되지 않는다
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

/** SQL 검사: 문장마다 실행하지 않고 EXPLAIN으로 서버에 물어 문법·표·열·권한 오류를 찾는다.
 *  계획을 낼 수 있는 문장(SELECT·WITH·INSERT·UPDATE·DELETE·MERGE·REPLACE, ClickHouse는 SELECT·WITH)만, 쿼리 변수가 있으면 건너뜀 */
export async function checkStatements(s: Session, text: string): Promise<{ checked: number; skipped: number; issues: LintIssue[] }> {
  const d = s.dialect
  const out: { checked: number; skipped: number; issues: LintIssue[] } = { checked: 0, skipped: 0, issues: [] }
  // SQL Server도 문장마다(;) — 실행할 때처럼 GO로만 나누면 한 배치가 통째로 한 오류가 된다.
  // 대신 따로 선언한 변수(@이름)를 쓰는 문장은 혼자서는 검사할 수 없어 건너뜀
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
