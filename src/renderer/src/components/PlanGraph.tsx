// Execution plan drawn as boxes. Estimated plans: bar = cost; measured plans: bar = the step's own share of the time
import { TriangleAlert } from 'lucide-react'
import { misestimate, planMs, type PlanNode } from '../../../shared/plan'
import { t } from '../i18n'

interface Scale {
  cost: number
  /** Sum of the steps' own times (0 = not measured) */
  time: number
}

const count = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 0 })

function Node({ n, scale }: { n: PlanNode; scale: Scale }) {
  const a = n.actual
  const share = a ? (a.self !== null && scale.time > 0 ? a.self / scale.time : null) : n.cost !== null && scale.cost > 0 ? n.cost / scale.cost : null
  const heavy = share !== null && share >= (a ? 0.3 : 0.5)
  const off = misestimate(n)
  return (
    <li>
      <div className={`plan-node ${heavy ? 'heavy' : ''} ${a?.never ? 'never' : ''}`} title={[n.label, ...n.details].join('\n')}>
        <div className="plan-label">{n.label}</div>
        {a?.never ? <div className="plan-meta">{t('실행 안 함')}</div> : a ? (
          <>
            <div className="plan-meta">
              {a.self !== null && <span title={t('이 단계만 걸린 시간')}><b>{planMs(a.self)}</b>{share !== null && ` · ${Math.round(share * 100)}%`}</span>}
              {a.time !== null && n.children.length > 0 && <span title={t('아래 단계까지 합친 시간')}>{t('합계 {ms}', { ms: planMs(a.time) })}</span>}
            </div>
            <div className="plan-meta">
              {a.rows !== null && <span>{t('행 {n}', { n: count(a.rows) })}</span>}
              {a.est !== null && <span>{t('예상 {n}', { n: count(a.est) })}</span>}
              {a.loops !== null && a.loops > 1 && <span>{t('반복 {n}', { n: count(a.loops) })}</span>}
            </div>
          </>
        ) : (n.cost !== null || n.rows !== null) && (
          <div className="plan-meta">
            {n.cost !== null && <span>{t('비용 {n}', { n: n.cost.toLocaleString('en-US', { maximumFractionDigits: 2 }) })}</span>}
            {n.rows !== null && <span>{t('행 {n}', { n: count(n.rows) })}</span>}
          </div>
        )}
        {off !== null && <div className="plan-off"><TriangleAlert />{off > 0 ? t('예상보다 {n}배 많음', { n: count(off) }) : t('예상보다 {n}배 적음', { n: count(-off) })}</div>}
        {share !== null && !a?.never && <div className="plan-bar"><span style={{ width: `${Math.max(3, Math.round(share * 100))}%` }} /></div>}
        {n.details.slice(0, 4).map((x, i) => <div key={i} className="plan-detail mono">{x}</div>)}
        {n.details.length > 4 && <div className="plan-detail muted">{t('… {n}줄 더', { n: n.details.length - 4 })}</div>}
      </div>
      {n.children.length > 0 && <ul>{n.children.map((c, i) => <Node key={i} n={c} scale={scale} />)}</ul>}
    </li>
  )
}

export function PlanGraph({ roots }: { roots: PlanNode[] }) {
  const scale: Scale = { cost: 0, time: 0 }
  const walk = (n: PlanNode) => {
    if (n.cost !== null) scale.cost = Math.max(scale.cost, n.cost)
    scale.time += n.actual?.self ?? 0
    n.children.forEach(walk)
  }
  roots.forEach(walk)
  return (
    <div className="plan-graph">
      <ul className="plan-tree">{roots.map((r, i) => <Node key={i} n={r} scale={scale} />)}</ul>
    </div>
  )
}
