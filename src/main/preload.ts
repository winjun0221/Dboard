// API exposed to the renderer (window.api); Node and Electron themselves are not exposed (contextIsolation + sandbox).
// Method name = IPC channel name (same list as API_METHODS in shared/types.ts and handlers in main.ts)
import { contextBridge, ipcRenderer } from 'electron'
import { API_METHODS, type Api } from '../shared/types'

async function call(channel: string, ...args: unknown[]): Promise<unknown> {
  const r = (await ipcRenderer.invoke(channel, ...args)) as { ok: true; data: unknown } | { ok: false; error: string }
  if (!r.ok) throw new Error(r.error)
  return r.data
}

const api = Object.fromEntries(API_METHODS.map((name) => [name, (...args: unknown[]) => call(name, ...args)])) as unknown as Api

contextBridge.exposeInMainWorld('api', api)
