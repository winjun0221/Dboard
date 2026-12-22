// Runs dashboard tiles: separate read-only sessions, a few per place, so a slow query doesn't hold up the other tiles
import { createHash } from 'node:crypto'
import { TILE_ROWS, tileStatement } from '../shared/dashboard'
import type { StatementResult } from '../shared/types'
import { t } from '../shared/i18n'
import type { Manager } from './conn'

export class DashSessions {
  private keys = new Map<string, Set<string>>()
  /** Last query of each session: the next one waits for it here, so a stop also drops the waiting ones */
  private last = new Map<string, Promise<unknown>>()
  private stops = new Map<string, number>()

  constructor(private manager: Manager) {}

  async query(tab: string, slot: number, connId: string, db: string, schema: string, sql: string): Promise<StatementResult> {
    const text = tileStatement(sql, this.manager.get(connId).mod.dialect)
    // The place is part of the key: tiles of another DB must not switch this session's DB before the query runs
    const key = `dash:${tab}:${slot}:${createHash('sha1').update(JSON.stringify([connId, db, schema])).digest('hex')}`
    const mine = this.keys.get(tab) ?? new Set()
    this.keys.set(tab, mine.add(key))
    const stops = this.stops.get(tab)
    const before = this.last.get(key)
    const run = (async () => {
      await before?.catch(() => undefined)
      if (this.stops.get(tab) !== stops) throw new Error(t('취소했어요'))
      const s = await this.manager.editorSession(connId, key, db, schema, true)
      return await s.run(text, TILE_ROWS)
    })()
    this.last.set(key, run)
    const res = (await run).find((r) => r.columns)
    if (!res) throw new Error(t('결과 표가 없는 문장이에요'))
    return res
  }

  private stop(tab: string) {
    if (this.keys.has(tab)) this.stops.set(tab, (this.stops.get(tab) ?? 0) + 1)
  }

  async cancel(tab: string) {
    this.stop(tab)
    await Promise.all([...(this.keys.get(tab) ?? [])].map((k) => this.manager.cancel(k)))
  }

  async close(tab: string) {
    await this.cancel(tab)
    const mine = [...(this.keys.get(tab) ?? [])]
    this.keys.delete(tab)
    await Promise.all(mine.map((k) => this.manager.closeEditor(k)))
    for (const k of mine) this.last.delete(k)
  }
}
