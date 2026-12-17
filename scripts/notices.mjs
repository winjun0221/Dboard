// Generates THIRD_PARTY_NOTICES.md for bundled packages, found via esbuild metafiles (the UI is bundled by Vite but with the same modules)
// Usage: node scripts/notices.mjs (runs automatically before npm run dist)
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mainOptions } from './build-options.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(root)

// Native files shipped in the installer (package.json build.extraResources); stop the build if missing
// npm skips the kerberos install script by default: npm install-scripts approve kerberos
const NATIVE = ['node_modules/kerberos/build/Release/kerberos.node']
for (const f of NATIVE) if (!fs.existsSync(path.join(root, f))) throw new Error(`${f} 이(가) 없어요 — npm rebuild kerberos`)

// kerberos: only the native file goes to resources/native, not the JS (SQL Server Windows auth)
const pkgs = new Set(['pretendard', 'kerberos'])
const collect = (meta) => {
  for (const input of Object.keys(meta.metafile.inputs)) {
    const m = input.replace(/\\/g, '/').match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)
    if (m) pkgs.add(m[m.length - 1].replace(/^node_modules\//, '').replace(/\/$/, ''))
  }
}
collect(await build({ ...mainOptions, write: false, metafile: true, outdir: 'out', logLevel: 'silent' }))
collect(await build({
  entryPoints: ['src/renderer/src/main.tsx'],
  bundle: true, format: 'esm', jsx: 'automatic', write: false, metafile: true, outdir: 'out', logLevel: 'silent',
  loader: { '.css': 'empty', '.woff2': 'empty', '.woff': 'empty', '.png': 'empty', '.svg': 'empty' },
}))

const licenseText = (dir) => {
  const cands = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying)/i.test(f))
  const sub = path.join(dir, 'dist')
  if (!cands.length && fs.existsSync(sub)) return licenseText(sub)
  return cands.length ? fs.readFileSync(path.join(dir, cands[0]), 'utf8').trim() : null
}

const parts = [
  '# Third-party notices',
  '',
  'DBoard includes the following third-party software. Electron and Chromium licenses are shipped separately with the app (LICENSE.electron.txt, LICENSES.chromium.html).',
  '',
]
for (const name of [...pkgs].sort()) {
  const dir = path.join(root, 'node_modules', name)
  if (!fs.existsSync(path.join(dir, 'package.json'))) continue
  const p = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  const text = licenseText(dir)
  parts.push(`## ${name} ${p.version}`, '', `License: ${p.license ?? 'see below'}`, '')
  if (text) parts.push('```', text, '```', '')
}
fs.writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), parts.join('\n'))
console.log(`THIRD_PARTY_NOTICES.md: ${pkgs.size} packages`)
