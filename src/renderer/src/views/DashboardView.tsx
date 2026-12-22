// Dashboard tab: tiles of saved queries on a 12-column grid. Drag the header to move, the corner to resize; refreshes only while on screen
import { useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react'
import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, Download, EllipsisVertical, LayoutDashboard, LoaderCircle, PenLine, Plug, Plus, RefreshCw, Square, SquareTerminal, Timer, Trash2, TriangleAlert } from 'lucide-react'
import { CHART_ROWS, clampSize, MAX_TILES, moveTile, REFRESH_CHOICES, type Dashboard, type DashTile } from '../../../shared/dashboard'
import { api, errorText } from '../api'
import { DriverBadge } from '../components/DriverBadge'
import { ResultChart } from '../components/ResultChart'
import { deleteDashboard, newTileId, saveDashboard, useDashboards, useDashFiles } from '../dashboards'
import { RenameDialog } from '../dialogs/RenameDialog'
import { TileDialog } from '../dialogs/TileDialog'
import { formatMs } from '../format'
import { defaultContext, useWs, type DashTab } from '../ws'
import { useUi } from '../ui'
import { t } from '../i18n'

/** Same as .dash-cells in styles.css */
const ROW_UNIT = 30
const GAP = 10
/** Sessions per place, so one slow tile doesn't hold up the rest */
const SLOTS = 3

const queryKey = (x: DashTile) => ['dash', x.connId, x.db, x.schema, x.sql]

export const refreshLabel = (sec: number) => (sec === 0 ? t('자동 새로 고침 안 함') : sec < 60 ? t('{n}초마다', { n: sec }) : sec < 3600 ? t('{n}분마다', { n: sec / 60 }) : t('{n}시간마다', { n: sec / 3600 }))

export function DashboardView({ tab, active }: { tab: DashTab; active: boolean }) {
  const ws = useWs()
  const ui = useUi()
  const qc = useQueryClient()
  const list = useDashboards()
  const files = useDashFiles()
  const dash = list.data?.find((x) => x.id === tab.dashId)
  const [drag, setDrag] = useState<string | null>(null)
  const mine = new Set((dash?.tiles ?? []).map((x) => JSON.stringify(queryKey(x))))
  const busy = useIsFetching({ queryKey: ['dash'], predicate: (q) => mine.has(JSON.stringify(q.queryKey)) }) > 0

  if (!dash) return <div className="center-fill muted">{list.data ? t('지워진 대시보드예요') : ''}</div>
  const save = (next: Dashboard) => saveDashboard(qc, ui, next)
  const setTile = (id: string, p: Partial<DashTile>) => void save({ ...dash, tiles: dash.tiles.map((x) => (x.id === id ? { ...x, ...p } : x)) })

  const refresh = async () => {
    // Connects first where needed; those tiles then load by themselves
    for (const id of new Set(dash.tiles.map((x) => x.connId))) if (ws.conn(id) && !ws.connected.has(id)) await ws.ensureConnected(id)
    await qc.refetchQueries({ queryKey: ['dash'], type: 'active', predicate: (q) => mine.has(JSON.stringify(q.queryKey)) })
  }
  const edit = (tile?: DashTile) => {
    const last = dash.tiles.at(-1)
    const c = ws.connections.find((x) => x.id === (last?.connId ?? ws.lastConnId)) ?? ws.connections[0]
    if (!c) return ui.notify(t('먼저 접속 정보를 만들어 주세요'), 'warn')
    const start = last && last.connId === c.id ? { connId: c.id, db: last.db, schema: last.schema } : { connId: c.id, ...defaultContext(c) }
    ui.open((close) => (
      <TileDialog tile={tile} connections={ws.connections} start={start} settings={ws.settings} ensureConnected={ws.ensureConnected} onClose={close}
        onSubmit={async (x) => {
          // Read again: the dashboard can have changed while the dialog was open
          const now = qc.getQueryData<Dashboard[]>(['dashboards'])?.find((d) => d.id === dash.id) ?? dash
          const next = tile ? now.tiles.map((o) => (o.id === tile.id ? { ...o, ...x } : o)) : [...now.tiles, { ...x, id: newTileId(), w: x.chart.kind === 'number' ? 3 : 6, h: x.chart.kind === 'number' ? 4 : 7 }]
          if (await save({ ...now, tiles: next })) close()
        }} />
    ))
  }
  const rename = () => ui.open((close) => <RenameDialog title={t('대시보드 이름 바꾸기')} label={t('이름')} current={dash.name} submitLabel={t('저장')} onClose={close} onSubmit={(name) => {
    void save({ ...dash, name })
    ws.updateTab(tab.id, { title: name })
    close()
  }} />)
  const remove = async () => {
    if (!(await ui.confirm({ title: t('대시보드 지우기'), message: t('"{name}" 대시보드와 그 안의 차트 {n}개를 지울까요? DB의 데이터는 그대로예요.', { name: dash.name, n: dash.tiles.length }), confirm: t('지우기'), danger: true }))) return
    try {
      await deleteDashboard(qc, dash.id)
      void ws.closeTab(tab.id)
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }
  const dropOn = (e: DragEvent, target: string) => {
    e.preventDefault()
    if (!drag || drag === target) return
    const r = e.currentTarget.getBoundingClientRect()
    void save({ ...dash, tiles: moveTile(dash.tiles, drag, target, e.clientX > r.left + r.width / 2) })
    setDrag(null)
  }

  return (
    <div className="dash-view">
      <div className="toolbar dash-bar">
        <button className="tbtn" onClick={() => edit()} disabled={dash.tiles.length >= MAX_TILES}><Plus />{t('차트 추가')}</button>
        <span className="bar-sep" />
        {busy
          ? <button className="tbtn stop" onClick={() => void api.cancelSql(tab.id)} title={t('실행 중인 조회 모두 멈추기')}><Square />{t('중지')}</button>
          : <button className="tbtn" onClick={() => void refresh()} disabled={!dash.tiles.length} title={t('모든 차트를 다시 조회하기')}><RefreshCw />{t('새로고침')}</button>}
        <label className="ctx-pick" title={t('이 화면을 보고 있는 동안만 새로 고쳐요')}>
          <Timer />
          <select value={dash.refresh} aria-label={t('자동 새로 고침')} onChange={(e) => void save({ ...dash, refresh: Number(e.target.value) })}>
            {[...new Set([...REFRESH_CHOICES, dash.refresh])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{refreshLabel(s)}</option>)}
          </select>
        </label>
        <span className="spacer" />
        <button className="tbtn" onClick={() => void files.exportDash([dash.id])} title={t('다른 PC에서 가져올 수 있는 파일로 저장')}><Download />{t('내보내기')}</button>
        <button className="tbtn" onClick={rename}><PenLine />{t('이름 바꾸기')}</button>
        <button className="tbtn" onClick={() => void remove()}><Trash2 />{t('지우기')}</button>
      </div>
      {!dash.tiles.length ? (
        <div className="dash-empty">
          <LayoutDashboard />
          <b>{t('아직 차트가 없어요')}</b>
          <p className="muted">{t('여기서 SQL로 추가하거나, SQL 결과의 "차트"에서 "대시보드에 추가"를 누르세요.')}</p>
          <button className="btn primary" onClick={() => edit()}><Plus />{t('차트 추가')}</button>
        </div>
      ) : (
        <div className="dash-scroll">
          <div className="dash-cells">
            {dash.tiles.map((x, i) => (
              <Tile key={x.id} tile={x} slot={i % SLOTS} tabId={tab.id} active={active} refresh={dash.refresh} dragging={drag === x.id}
                onEdit={() => edit(x)}
                onSize={(w, h) => setTile(x.id, { w, h })}
                onCopy={() => void save({ ...dash, tiles: dash.tiles.flatMap((o) => (o.id === x.id ? [o, { ...o, id: newTileId() }] : [o])) })}
                onRemove={() => void save({ ...dash, tiles: dash.tiles.filter((o) => o.id !== x.id) })}
                onDragStart={() => setDrag(x.id)} onDragEnd={() => setDrag(null)} onDrop={(e) => dropOn(e, x.id)} />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function Tile({ tile, slot, tabId, active, refresh, dragging, onEdit, onSize, onCopy, onRemove, onDragStart, onDragEnd, onDrop }: {
  tile: DashTile
  slot: number
  tabId: string
  active: boolean
  refresh: number
  dragging: boolean
  onEdit: () => void
  onSize: (w: number, h: number) => void
  onCopy: () => void
  onRemove: () => void
  onDragStart: () => void
  onDragEnd: () => void
  onDrop: (e: DragEvent) => void
}) {
  const ws = useWs()
  const ui = useUi()
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const conn = ws.conn(tile.connId)
  const on = ws.connected.has(tile.connId)
  const every = refresh ? refresh * 1000 : 0
  const q = useQuery({
    queryKey: queryKey(tile),
    queryFn: () => api.dashQuery(tabId, slot, tile.connId, tile.db, tile.schema, tile.sql),
    enabled: active && on,
    refetchInterval: every || false,
    staleTime: every || Infinity,
  })
  const { w, h } = size ?? tile
  const drawn = tile.chart.kind !== 'number' && tile.chart.kind !== 'table'

  const resize = (e: RPointerEvent<HTMLButtonElement>) => {
    const el = box.current
    const grid = el?.parentElement
    if (!el || !grid || e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    const r = el.getBoundingClientRect()
    const col = (grid.clientWidth + GAP) / 12
    let next = { w: tile.w, h: tile.h }
    const move = (m: PointerEvent) => {
      next = clampSize((m.clientX - r.left + GAP) / col, (m.clientY - r.top + GAP) / (ROW_UNIT + GAP))
      setSize(next)
    }
    const end = () => {
      handle.removeEventListener('pointermove', move)
      setSize(null)
      if (next.w !== tile.w || next.h !== tile.h) onSize(next.w, next.h)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('lostpointercapture', end, { once: true })
  }
  const resizeKey = (e: KeyboardEvent) => {
    const d = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[e.key]
    if (!d) return
    e.preventDefault()
    const next = clampSize(tile.w + d[0], tile.h + d[1])
    onSize(next.w, next.h)
  }
  const menu = (e: React.MouseEvent) => ui.menu(e, [
    { label: t('고치기…'), icon: PenLine, onClick: onEdit },
    { label: t('다시 조회'), icon: RefreshCw, disabled: !on, onClick: () => void q.refetch() },
    { label: t('SQL 편집기로 열기'), icon: SquareTerminal, disabled: !conn, onClick: () => void ws.ensureConnected(tile.connId).then((ok) => ok && ws.openEditor(tile.connId, { db: tile.db, schema: tile.schema, text: tile.sql })) },
    { label: t('복제'), icon: Copy, onClick: onCopy },
    'sep',
    { label: t('빼기'), icon: Trash2, onClick: onRemove },
  ])

  return (
    <div ref={box} className={`dash-tile ${dragging ? 'dragging' : ''}`} style={{ gridColumn: `span ${w}`, gridRow: `span ${h}` }} onDragOver={(e) => e.preventDefault()} onDrop={onDrop} onContextMenu={menu}>
      <div className="dash-head" draggable onDragStart={onDragStart} onDragEnd={onDragEnd} onDoubleClick={onEdit}>
        {conn && <DriverBadge driver={conn.driver} size={13} />}
        <b className="ellipsis" title={`${tile.title} — ${conn?.name ?? ''}`}>{tile.title}</b>
        <span className="spacer" />
        {q.data && q.error && <span className="dash-warn" title={errorText(q.error)}><TriangleAlert /></span>}
        {q.isFetching ? <LoaderCircle className="spin" /> : q.data && (
          <span className="muted small" title={t('조회에 걸린 시간 {ms}', { ms: formatMs(q.data.ms) })}>
            {drawn && q.data.rows.length > CHART_ROWS && `${t('앞 {n}행만 그려요', { n: CHART_ROWS })} · `}{new Date(q.dataUpdatedAt).toLocaleTimeString()}
          </span>
        )}
        <button className="icon-btn small" onClick={menu} title={t('차트 메뉴')} aria-label={t('차트 메뉴: {name}', { name: tile.title })}><EllipsisVertical /></button>
      </div>
      <div className="dash-body">
        {!conn ? <div className="center-fill muted">{t('접속 정보가 지워졌어요. 고치기에서 다른 접속을 골라 주세요.')}</div>
          : q.data && on ? <ResultChart columns={q.data.columns ?? []} rows={q.data.rows} name={tile.title} chart={tile.chart} bare />
            : !on ? <div className="center-fill"><button className="btn" onClick={() => void ws.ensureConnected(tile.connId)} disabled={ws.connecting.has(tile.connId)}><Plug />{t('{name} 연결', { name: conn.name })}</button></div>
              : q.error ? <div className="dash-error"><TriangleAlert /><span>{errorText(q.error)}</span></div>
                : <div className="center-fill muted">{t('조회 중…')}</div>}
      </div>
      <button className="dash-size" onPointerDown={resize} onKeyDown={resizeKey} title={t('끌어서 크기 바꾸기 (방향키도 돼요)')} aria-label={t('크기 바꾸기: {name}', { name: tile.title })} />
    </div>
  )
}
