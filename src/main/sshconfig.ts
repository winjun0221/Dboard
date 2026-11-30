// ~/.ssh/config 읽기: Host 별칭 → 호스트·포트·사용자·키 파일·ProxyJump(경유 서버). 접속 창의 "SSH 설정에서 가져오기"가 쓴다.
// OpenSSH처럼 처음 정해진 값이 이기고(위에 쓴 블록 먼저), Host 패턴은 * ? !를 안다. Match·ProxyCommand는 다루지 않는다.
// Electron을 쓰지 않는다 (vitest에서 그대로 시험)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SshConfigHost, SshHop } from '../shared/types'

interface Block {
  /** null = 맨 위(모든 호스트), 'match' = Match 블록(쓰지 않음) */
  patterns: string[] | null | 'match'
  opts: [string, string][]
}

/** 설정 글 → 블록들 (Include는 baseDir 기준으로 읽어 끼워 넣는다) */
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
          // Include 안의 맨 위 줄은 지금 블록에 붙는다
          blocks[blocks.length - 1].opts.push(...inner[0].opts)
          blocks.push(...inner.slice(1))
        } catch {
          // 못 읽는 파일은 건너뜀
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
      // 폴더가 없으면 건너뜀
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

/** 별칭 하나의 설정 (처음 정해진 값이 이김) */
function optionsFor(blocks: Block[], alias: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const b of blocks) {
    if (!matches(b.patterns, alias)) continue
    for (const [k, v] of b.opts) if (!out.has(k)) out.set(k, v)
  }
  return out
}

/** 와일드카드가 아닌 Host 별칭들 (적힌 순서) */
export function sshConfigAliases(blocks: Block[]): string[] {
  const seen = new Set<string>()
  for (const b of blocks) {
    if (!Array.isArray(b.patterns)) continue
    for (const p of b.patterns) if (!/[*?!]/.test(p)) seen.add(p)
  }
  return [...seen]
}

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']

/** 별칭(또는 user@host:port) → SSH 서버 하나 */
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

/** 별칭 하나 → 마지막 SSH 서버 + ProxyJump 경유 서버들 (경유 서버의 ProxyJump도 따라감) */
export function resolveSshHost(blocks: Block[], alias: string): SshConfigHost {
  const jumpsOf = (spec: string, depth: number): SshHop[] => {
    const o = optionsFor(blocks, /^(?:[^@]+@)?([^:]+)/.exec(spec)?.[1] ?? spec)
    const pj = o.get('proxyjump')
    if (!pj || pj.toLowerCase() === 'none' || depth > 8) return []
    const list = pj.split(',').map((x) => x.trim()).filter(Boolean)
    // ssh -J a,b: a를 먼저 거친다. a 자신의 ProxyJump가 있으면 그보다 먼저
    return [...jumpsOf(list[0], depth + 1), ...list.map((x) => hopFor(blocks, x))]
  }
  const o = optionsFor(blocks, alias)
  return { alias, ...hopFor(blocks, alias), jumps: jumpsOf(alias, 0), proxyCommand: o.has('proxycommand') && o.get('proxycommand')!.toLowerCase() !== 'none' }
}

/** 이 PC의 ~/.ssh/config에서 별칭 목록 (파일이 없으면 빈 목록) */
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
