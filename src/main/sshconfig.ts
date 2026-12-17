// Reads ~/.ssh/config: Host alias -> host, port, user, key file, ProxyJump. Used by "import from SSH config" in the connect dialog
// Like OpenSSH, the first value wins (earlier blocks first); Host patterns support * ? !. Match and ProxyCommand are not handled
// No Electron dependency (tested directly in vitest)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SshConfigHost, SshHop } from '../shared/types'

interface Block {
  /** null = top of file (all hosts), 'match' = Match block (ignored) */
  patterns: string[] | null | 'match'
  opts: [string, string][]
}

export function parseSshConfig(text: string, baseDir = path.join(os.homedir(), '.ssh'), depth = 0): Block[] {
  const blocks: Block[] = [{ patterns: null, opts: [] }]
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line)
    if (!m) continue
    const key = m[1].toLowerCase()
    const value = m[2].trim().replace(/^"(.*)"$/, '$1')
    if (key === 'host') blocks.push({ patterns: value.split(/\s+/).filter(Boolean), opts: [] })
    else if (key === 'match') blocks.push({ patterns: 'match', opts: [] })
    else if (key === 'include' && depth < 5) {
      for (const f of includeFiles(value, baseDir)) {
        try {
          const inner = parseSshConfig(fs.readFileSync(f, 'utf8'), baseDir, depth + 1)
          // Top-level lines inside an Include attach to the current block
          blocks[blocks.length - 1].opts.push(...inner[0].opts)
          blocks.push(...inner.slice(1))
        } catch {
        }
      }
    } else blocks[blocks.length - 1].opts.push([key, value])
  }
  return blocks
}

function includeFiles(spec: string, baseDir: string): string[] {
  const out: string[] = []
  for (const part of spec.split(/\s+/)) {
    const p = expandHome(part)
    const full = path.isAbsolute(p) ? p : path.join(baseDir, p)
    if (!/[*?]/.test(path.basename(full))) {
      out.push(full)
      continue
    }
    try {
      const re = globRe(path.basename(full))
      for (const f of fs.readdirSync(path.dirname(full)).sort()) if (re.test(f)) out.push(path.join(path.dirname(full), f))
    } catch {
    }
  }
  return out
}

const globRe = (g: string) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
const expandHome = (p: string) => p.replace(/^~(?=$|[\\/])/, os.homedir())

function matches(patterns: Block['patterns'], alias: string): boolean {
  if (patterns === null) return true
  if (patterns === 'match') return false
  let ok = false
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (globRe(p.slice(1)).test(alias)) return false
    } else if (globRe(p).test(alias)) ok = true
  }
  return ok
}

function optionsFor(blocks: Block[], alias: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const b of blocks) {
    if (!matches(b.patterns, alias)) continue
    for (const [k, v] of b.opts) if (!out.has(k)) out.set(k, v)
  }
  return out
}

export function sshConfigAliases(blocks: Block[]): string[] {
  const seen = new Set<string>()
  for (const b of blocks) {
    if (!Array.isArray(b.patterns)) continue
    for (const p of b.patterns) if (!/[*?!]/.test(p)) seen.add(p)
  }
  return [...seen]
}

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']

function hopFor(blocks: Block[], spec: string): SshHop {
  const m = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(spec.trim())
  const alias = m ? m[2].replace(/^\[|\]$/g, '') : spec.trim()
  const o = optionsFor(blocks, alias)
  const host = (o.get('hostname') ?? alias).replace(/%h/g, alias)
  const user = m?.[1] ?? o.get('user') ?? os.userInfo().username
  const port = Number(m?.[3] ?? o.get('port') ?? 22) || 22
  const home = os.homedir()
  const idf = o.get('identityfile')
  let keyFile = idf ? expandHome(idf.replace(/%d/g, home).replace(/%u/g, user).replace(/%h/g, host).replace(/%r/g, user)) : ''
  if (keyFile && !path.isAbsolute(keyFile)) keyFile = path.join(home, keyFile)
  if (keyFile) keyFile = path.normalize(keyFile)
  if (!keyFile) keyFile = DEFAULT_KEYS.map((k) => path.join(home, '.ssh', k)).find((f) => fs.existsSync(f)) ?? ''
  return { host, port, user, auth: keyFile ? 'key' : 'password', keyFile }
}

/** Alias -> final SSH server plus ProxyJump hops (hops' own ProxyJump is followed too) */
export function resolveSshHost(blocks: Block[], alias: string): SshConfigHost {
  const jumpsOf = (spec: string, depth: number): SshHop[] => {
    const o = optionsFor(blocks, /^(?:[^@]+@)?([^:]+)/.exec(spec)?.[1] ?? spec)
    const pj = o.get('proxyjump')
    if (!pj || pj.toLowerCase() === 'none' || depth > 8) return []
    const list = pj.split(',').map((x) => x.trim()).filter(Boolean)
    // ssh -J a,b goes through a first; a's own ProxyJump comes before that
    return [...jumpsOf(list[0], depth + 1), ...list.map((x) => hopFor(blocks, x))]
  }
  const o = optionsFor(blocks, alias)
  return { alias, ...hopFor(blocks, alias), jumps: jumpsOf(alias, 0), proxyCommand: o.has('proxycommand') && o.get('proxycommand')!.toLowerCase() !== 'none' }
}

export function readSshConfigHosts(file = path.join(os.homedir(), '.ssh', 'config')): SshConfigHost[] {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const blocks = parseSshConfig(text, path.dirname(file))
  return sshConfigAliases(blocks).map((a) => resolveSshHost(blocks, a))
}
