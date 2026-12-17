// Auto-update test server: serves only latest.yml from release/ and the installer it lists, on 127.0.0.1
// Usage: node scripts/serve-updates.mjs [port=8765], then run the installed app with DBOARD_UPDATE_URL=http://127.0.0.1:8765/
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'release')
const port = Number(process.argv[2] || 8765)

function allowed() {
  const yml = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8')
  const files = new Set(['latest.yml'])
  for (const m of yml.matchAll(/^\s*(?:-\s*url|path):\s*(.+)$/gm)) {
    const f = m[1].trim().replace(/^['"]|['"]$/g, '')
    files.add(f)
    files.add(f + '.blockmap')
  }
  return files
}

http.createServer((req, res) => {
  const name = decodeURIComponent((req.url ?? '/').split('?')[0].replace(/^\/+/, ''))
  const file = path.join(dir, name)
  if (!allowed().has(name) || !fs.existsSync(file)) {
    console.log('404', name)
    res.writeHead(404).end()
    return
  }
  const size = fs.statSync(file).size
  const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/) // Single range only (multiple ranges get the whole file)
  if (range) {
    const start = Number(range[1])
    const end = range[2] ? Number(range[2]) : size - 1
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' })
    fs.createReadStream(file, { start, end }).pipe(res)
  } else {
    res.writeHead(200, { 'Content-Length': size, 'Accept-Ranges': 'bytes' })
    fs.createReadStream(file).pipe(res)
  }
  console.log(range ? '206' : '200', name)
}).listen(port, '127.0.0.1', () => console.log(`업데이트 서버: http://127.0.0.1:${port}/  (${dir})`))
