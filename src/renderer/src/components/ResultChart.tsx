// Result chart: bar, line, pie (donut) and scatter charts of query results or table data, drawn as SVG without a library
// Colors are an ordered categorical palette (8 colors passing color-blind and lightness checks, styles.css --series-1..8) in column order, up to 8 with no reuse
// Multiple series get a legend, hover shows a value tooltip, and a button returns to the table, so color is not the only cue
import { useEffect, useMemo, useRef, useState } from 'react'
import { BarChart3, ChartLine, ChartPie, ChartScatter, Download, Hash, LayoutDashboard, Table2 } from 'lucide-react'
import { cellNumber as num, CHART_ROWS as MAX_ROWS, columnKeys, MAX_SERIES, newChart, numericColumns, pickColumns, type ChartConfig } from '../../../shared/dashboard'
import { isBin, type Cell, type ResultColumn } from '../../../shared/types'
import { api, errorText } from '../api'
import { useUi } from '../ui'
import { t } from '../i18n'

const MAX_SLICES = 8
const TABLE_ROWS = 200

const label = (v: Cell) => (v === null ? 'NULL' : isBin(v) ? '0x…' : String(v))

export function niceTicks(lo: number, hi: number, count = 5): number[] {
  if (lo === hi) {
    lo -= 1
    hi += 1
  }
  const raw = (hi - lo) / count
  const p = Math.pow(10, Math.floor(Math.log10(raw)))
  const step = [1, 2, 5, 10].map((m) => m * p).find((s) => raw <= s) ?? 10 * p
  const out: number[] = []
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)))
  if (out[out.length - 1] < hi) out.push(Number((out[out.length - 1] + step).toPrecision(12)))
  return out
}

const fmt = (n: number) => (Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : Math.abs(n) >= 1e4 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k' : n.toLocaleString(undefined, { maximumFractionDigits: 2 }))
const short = (s: string, n = 14) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
/** Rough width at 11px; Hangul and CJK are about twice as wide */
const labelWidth = (s: string) => [...s].reduce((w, c) => w + (c > '\u1100' ? 11 : 6.3), 0)
const color = (i: number) => `var(--series-${(i % MAX_SERIES) + 1})`

export function ResultChart({ columns, rows, name, chart, onChart, onAdd, bare }: {
  columns: ResultColumn[]
  rows: Cell[][]
  name: string
  /** Dashboard tile: settings kept by the caller, with the number and table forms too */
  chart?: ChartConfig
  onChart?: (c: ChartConfig) => void
  /** "Add to dashboard" with the current settings */
  onAdd?: (c: ChartConfig) => void
  /** Without the toolbar */
  bare?: boolean
}) {
  const ui = useUi()
  const box = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const [size, setSize] = useState({ w: 800, h: 360 })
  const numeric = useMemo(() => numericColumns(rows, columns.length), [rows, columns.length])
  const keys = useMemo(() => columnKeys(columns), [columns])
  const [own, setOwn] = useState<ChartConfig>(() => newChart())
  const cfg = chart ?? own
  const kind = cfg.kind
  const change = (p: Partial<ChartConfig>) => (onChart ?? setOwn)({ ...cfg, ...p })
  const { x, ys: series } = useMemo(() => pickColumns(keys, numeric, cfg), [keys, numeric, cfg])
  const [hover, setHover] = useState<{ i: number; left: number; top: number } | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: Math.max(bare ? 140 : 320, el.clientWidth), h: Math.max(bare ? 60 : 220, el.clientHeight) }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [bare, kind])

  const data = rows.slice(0, MAX_ROWS)
  const cats = data.map((r) => label(r[x]))
  const W = size.w
  const H = size.h
  const pad = bare ? { l: 46, r: 12, t: 10, b: 26 } : { l: 56, r: 16, t: 12, b: 40 }
  const pw = W - pad.l - pad.r
  const ph = H - pad.t - pad.b
  const values = series.flatMap((s) => data.map((r) => num(r[s]))).filter((v): v is number => v !== null)
  const lo = Math.min(0, ...values)
  const hi = Math.max(0, ...values)
  const ticks = niceTicks(lo, hi, Math.max(2, Math.min(5, Math.floor(ph / 28))))
  const y0 = ticks[0]
  const y1 = ticks[ticks.length - 1]
  const yAt = (v: number) => pad.t + ph - ((v - y0) / (y1 - y0 || 1)) * ph
  const xNumeric = kind === 'scatter' && numeric[x]
  const xs = xNumeric ? data.map((r) => num(r[x])).filter((v): v is number => v !== null) : []
  const xt = xNumeric ? niceTicks(Math.min(...xs), Math.max(...xs)) : []
  const xAtNum = (v: number) => pad.l + ((v - xt[0]) / (xt[xt.length - 1] - xt[0] || 1)) * pw
  const band = pw / Math.max(1, data.length)
  const xAt = (i: number) => pad.l + band * i + band / 2
  // As many labels as fit without touching
  const labelEvery = Math.max(1, Math.ceil((cats.reduce((w, c) => Math.max(w, labelWidth(short(c))), 0) + 8) / band))

  const savePng = async () => {
    const svg = svgRef.current
    if (!svg) return
    try {
      // Inline CSS variables as real colors so the image stands alone
      const clone = svg.cloneNode(true) as SVGSVGElement
      const cs = getComputedStyle(svg)
      const text = new XMLSerializer().serializeToString(clone).replace(/var\((--[\w-]+)\)/g, (_m, v: string) => cs.getPropertyValue(v).trim() || '#888')
      const bg = cs.getPropertyValue('--surface').trim() || '#fff'
      const src = text.replace('<svg ', `<svg style="background:${bg}" `)
      const img = new Image()
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error(t('그림을 만들지 못했어요')))
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(src)
      })
      const c = document.createElement('canvas')
      c.width = W * 2
      c.height = H * 2
      const g = c.getContext('2d')!
      g.fillStyle = bg
      g.fillRect(0, 0, c.width, c.height)
      g.scale(2, 2)
      g.drawImage(img, 0, 0)
      const file = await api.saveImage(name || 'chart', 'png', c.toDataURL('image/png').replace(/^data:image\/png;base64,/, ''))
      if (file) ui.notify(t('그림을 저장했어요: {name}', { name: file }), 'success')
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  const toggleY = (i: number) => change({ ys: (series.includes(i) ? series.filter((v) => v !== i) : [...series, i].slice(-MAX_SERIES)).map((v) => keys[v]) })

  // Pie: first series sorted descending, from the 9th slice on grouped as "Other"
  const pie = useMemo(() => {
    if (kind !== 'pie' || !series.length) return []
    const items = data.map((r) => ({ name: label(r[x]), v: Math.max(0, num(r[series[0]]) ?? 0) })).filter((p) => p.v > 0).sort((a, b) => b.v - a.v)
    const head = items.slice(0, MAX_SLICES - 1)
    const rest = items.slice(MAX_SLICES - 1).reduce((s, p) => s + p.v, 0)
    return rest > 0 ? [...head, { name: t('기타'), v: rest }] : items.slice(0, MAX_SLICES)
  }, [kind, data, x, series])

  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    if (kind === 'pie' || !data.length) return
    const r = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect()
    const px = e.clientX - r.left
    let i: number
    if (xNumeric) {
      let best = 0
      let bd = Infinity
      data.forEach((row, k) => {
        const v = num(row[x])
        if (v === null) return
        const dd = Math.abs(xAtNum(v) - px)
        if (dd < bd) {
          bd = dd
          best = k
        }
      })
      i = best
    } else i = Math.max(0, Math.min(data.length - 1, Math.floor((px - pad.l) / band)))
    setHover({ i, left: e.clientX - (box.current?.getBoundingClientRect().left ?? 0), top: e.clientY - (box.current?.getBoundingClientRect().top ?? 0) })
  }

  const legend = kind === 'pie' ? pie.map((p, i) => ({ name: p.name, i })) : series.map((s, i) => ({ name: columns[s].name, i }))
  const drawn = kind !== 'number' && kind !== 'table'
  const kinds = [
    ['bar', BarChart3, t('막대')], ['line', ChartLine, t('선')], ['pie', ChartPie, t('원')], ['scatter', ChartScatter, t('점')],
    ...(chart ? [['number', Hash, t('숫자|view')], ['table', Table2, t('표|view')]] as const : []),
  ] as const
  const empty = !series.length ? t('숫자 열을 하나 이상 골라 주세요') : !values.length ? t('그릴 숫자가 없어요') : ''

  return (
    <div className="chart-view">
      {!bare && <div className="chart-bar toolbar">
        <div className="seg" role="tablist" aria-label={t('차트 종류')}>
          {kinds.map(([k, Icon, lab]) => (
            <button key={k} type="button" role="tab" aria-selected={kind === k} className={kind === k ? 'on' : ''} onClick={() => change({ kind: k })}><Icon />{lab}</button>
          ))}
        </div>
        {drawn && <label className="chart-pick">{kind === 'pie' ? t('이름') : t('가로축')}
          <select value={x} onChange={(e) => change({ x: keys[Number(e.target.value)], ys: cfg.ys && series.map((i) => keys[i]) })} aria-label={t('가로축 열')}>
            {columns.map((c, i) => <option key={i} value={i}>{c.name}</option>)}
          </select>
        </label>}
        {kind !== 'table' && <span className="chart-ys" aria-label={t('값 열')}>
          {columns.map((c, i) => numeric[i] && i !== x && (
            <label key={i} className={`chart-y ${series.includes(i) ? 'on' : ''}`}>
              <input type="checkbox" checked={series.includes(i)} onChange={() => toggleY(i)} />
              {series.includes(i) && drawn && kind !== 'pie' && <span className="sw" style={{ background: color(series.indexOf(i)) }} />}{c.name}
            </label>
          ))}
        </span>}
        <span className="spacer" />
        {drawn && rows.length > MAX_ROWS && <span className="muted small">{t('앞 {n}행만 그려요', { n: MAX_ROWS })}</span>}
        {onAdd && <button type="button" className="tbtn" onClick={() => onAdd({ kind, x: keys[x] ?? '', ys: series.map((i) => keys[i]) })} title={t('이 차트를 대시보드에 넣어 두고 저절로 새로 고치기')}><LayoutDashboard />{t('대시보드에 추가')}</button>}
        {drawn && <button type="button" className="tbtn" onClick={() => void savePng()} disabled={!!empty}><Download />PNG</button>}
      </div>}
      {kind === 'number' ? <NumberView columns={columns} row={rows[0]} ys={series} /> : kind === 'table' ? <TableView columns={columns} rows={rows} numeric={numeric} /> : <>
      {legend.length > 1 && (
        <div className="chart-legend">
          {legend.map((l) => <span key={l.i + l.name}><span className="sw" style={{ background: color(l.i) }} />{l.name}</span>)}
        </div>
      )}
      <div className="chart-box" ref={box} onMouseLeave={() => setHover(null)}>
        {empty ? <div className="center-fill muted">{empty}</div> : (
          <svg ref={svgRef} width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('{kind} 차트: {cols}', { kind, cols: series.map((s) => columns[s].name).join(', ') })} fontFamily="system-ui, 'Segoe UI', 'Malgun Gothic', sans-serif" fontSize={11}>
            {kind === 'pie' ? (() => {
              const total = pie.reduce((s, p) => s + p.v, 0) || 1
              const cx = W / 2
              const cy = H / 2
              const R = Math.min(W, H) / 2 - 16
              const r0 = R * 0.56
              let a = -Math.PI / 2
              return pie.map((p, i) => {
                const a1 = a + (p.v / total) * Math.PI * 2
                const big = a1 - a > Math.PI ? 1 : 0
                const pt = (ang: number, rr: number) => `${cx + Math.cos(ang) * rr} ${cy + Math.sin(ang) * rr}`
                const d = pie.length === 1
                  ? `M ${pt(0, R)} A ${R} ${R} 0 1 1 ${pt(Math.PI, R)} A ${R} ${R} 0 1 1 ${pt(0, R)} M ${pt(0, r0)} A ${r0} ${r0} 0 1 0 ${pt(Math.PI, r0)} A ${r0} ${r0} 0 1 0 ${pt(0, r0)} Z`
                  : `M ${pt(a, R)} A ${R} ${R} 0 ${big} 1 ${pt(a1, R)} L ${pt(a1, r0)} A ${r0} ${r0} 0 ${big} 0 ${pt(a, r0)} Z`
                const mid = (a + a1) / 2
                const pct = (p.v / total) * 100
                const el = (
                  <g key={i}>
                    <path d={d} fill={color(i)} stroke="var(--surface)" strokeWidth={2} fillRule="evenodd"><title>{`${p.name}: ${fmt(p.v)} (${pct.toFixed(1)}%)`}</title></path>
                    {pct >= 6 && <text x={cx + Math.cos(mid) * (R + r0) / 2} y={cy + Math.sin(mid) * (R + r0) / 2} textAnchor="middle" dominantBaseline="middle" fill="var(--surface)" fontWeight={600}>{pct.toFixed(0)}%</text>}
                  </g>
                )
                a = a1
                return el
              })
            })() : (
              <>
                {ticks.map((v) => (
                  <g key={v}>
                    <line x1={pad.l} x2={W - pad.r} y1={yAt(v)} y2={yAt(v)} stroke={v === 0 ? 'var(--line-strong)' : 'var(--line-soft)'} />
                    <text x={pad.l - 6} y={yAt(v)} textAnchor="end" dominantBaseline="middle" fill="var(--muted)">{fmt(v)}</text>
                  </g>
                ))}
                {xNumeric
                  ? xt.map((v) => <text key={v} x={xAtNum(v)} y={H - pad.b + 16} textAnchor="middle" fill="var(--muted)">{fmt(v)}</text>)
                  : cats.map((c, i) => i % labelEvery === 0 && <text key={i} x={xAt(i)} y={H - pad.b + 16} textAnchor="middle" fill="var(--muted)">{short(c)}</text>)}
                {kind === 'bar' && series.map((s, k) => {
                  const gw = Math.max(1, band * 0.8)
                  const bw = Math.max(1, (gw - 2 * (series.length - 1)) / series.length)
                  return data.map((r, i) => {
                    const v = num(r[s])
                    if (v === null) return null
                    const bx = pad.l + band * i + (band - gw) / 2 + k * (bw + 2)
                    const top = yAt(Math.max(v, 0))
                    const h = Math.abs(yAt(v) - yAt(0))
                    const rr = Math.min(4, bw / 2, h)
                    const d = v >= 0
                      ? `M ${bx} ${top + h} V ${top + rr} Q ${bx} ${top} ${bx + rr} ${top} H ${bx + bw - rr} Q ${bx + bw} ${top} ${bx + bw} ${top + rr} V ${top + h} Z`
                      : `M ${bx} ${top} V ${top + h - rr} Q ${bx} ${top + h} ${bx + rr} ${top + h} H ${bx + bw - rr} Q ${bx + bw} ${top + h} ${bx + bw} ${top + h - rr} V ${top} Z`
                    return <path key={`${s}-${i}`} d={d} fill={color(k)} opacity={hover && hover.i !== i ? 0.55 : 1} />
                  })
                })}
                {kind === 'line' && series.map((s, k) => {
                  const pts = data.map((r, i) => ({ i, v: num(r[s]) })).filter((p): p is { i: number; v: number } => p.v !== null)
                  return (
                    <g key={s}>
                      <polyline points={pts.map((p) => `${xAt(p.i)},${yAt(p.v)}`).join(' ')} fill="none" stroke={color(k)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                      {pts.length <= 60 && pts.map((p) => <circle key={p.i} cx={xAt(p.i)} cy={yAt(p.v)} r={4} fill={color(k)} stroke="var(--surface)" strokeWidth={2} />)}
                    </g>
                  )
                })}
                {kind === 'scatter' && series.map((s, k) => data.map((r, i) => {
                  const v = num(r[s])
                  const xv = xNumeric ? num(r[x]) : i
                  if (v === null || xv === null) return null
                  return <circle key={`${s}-${i}`} cx={xNumeric ? xAtNum(xv) : xAt(i)} cy={yAt(v)} r={4} fill={color(k)} stroke="var(--surface)" strokeWidth={2} opacity={0.9} />
                }))}
                {hover && kind === 'line' && <line x1={xAt(hover.i)} x2={xAt(hover.i)} y1={pad.t} y2={pad.t + ph} stroke="var(--muted)" strokeDasharray="3 3" />}
                <rect x={pad.l} y={pad.t} width={pw} height={ph} fill="transparent" onMouseMove={onMove} />
              </>
            )}
          </svg>
        )}
        {hover && kind !== 'pie' && data[hover.i] && (
          <div className="chart-tip" style={{ left: Math.min(hover.left + 14, W - 180), top: Math.max(4, hover.top - 10) }}>
            <b>{label(data[hover.i][x])}</b>
            {series.map((s, k) => (
              <div key={s}><span className="sw" style={{ background: color(k) }} />{columns[s].name}<span className="v">{label(data[hover.i][s])}</span></div>
            ))}
          </div>
        )}
      </div>
      </>}
    </div>
  )
}

/** First row as large figures; without a numeric column, its first value as text */
function NumberView({ columns, row, ys }: { columns: ResultColumn[]; row?: Cell[]; ys: number[] }) {
  if (!row) return <div className="center-fill muted">{t('결과가 없어요')}</div>
  const list = (ys.length ? ys : [0]).map((i) => ({ name: columns[i]?.name ?? '', v: num(row[i]), text: label(row[i]) }))
  return (
    <div className={`chart-numbers ${list.length > 1 ? 'many' : ''}`}>
      {list.map((x, i) => (
        <div key={i} className="chart-number">
          <b title={x.text}>{x.v === null ? x.text : x.v.toLocaleString(undefined, { maximumFractionDigits: 2 })}</b>
          <span className="muted">{x.name}</span>
        </div>
      ))}
    </div>
  )
}

function TableView({ columns, rows, numeric }: { columns: ResultColumn[]; rows: Cell[][]; numeric: boolean[] }) {
  return (
    <div className="chart-table">
      <table>
        <thead><tr>{columns.map((c, i) => <th key={i} className={numeric[i] ? 'num' : ''}>{c.name}</th>)}</tr></thead>
        <tbody>
          {rows.slice(0, TABLE_ROWS).map((r, k) => <tr key={k}>{columns.map((_c, i) => <td key={i} className={`${numeric[i] ? 'num' : ''} ${r[i] === null ? 'null' : ''}`}>{short(label(r[i]), 200)}</td>)}</tr>)}
        </tbody>
      </table>
      {rows.length > TABLE_ROWS && <p className="muted small">{t('앞 {n}행만 보여요', { n: TABLE_ROWS })}</p>}
    </div>
  )
}
