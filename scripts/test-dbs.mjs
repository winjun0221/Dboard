// Starts the Docker test DB servers and runs the real-server tests
// Usage: npm run test:db [-- --down] (--down stops the servers afterwards)
import { execFileSync, spawnSync } from 'node:child_process'

const compose = ['compose', '-f', 'test/docker-compose.yml']
console.log('시험용 DB 서버 올리는 중… (처음에는 이미지를 받느라 오래 걸려요)')
execFileSync('docker', [...compose, 'up', '-d', '--build', '--wait'], { stdio: 'inherit' })
const r = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'test/servers.test.ts', 'test/dump-servers.test.ts', 'test/stage1-servers.test.ts', 'test/stage2-servers.test.ts', 'test/stage3-servers.test.ts', 'test/stage32-servers.test.ts', 'test/stage33-servers.test.ts', 'test/stage41-servers.test.ts', 'test/stage42-servers.test.ts', 'test/stage5-servers.test.ts', 'test/mssqlauth-servers.test.ts', 'test/redis-servers.test.ts', 'test/mongodb-servers.test.ts', 'test/firebird-servers.test.ts', 'test/complete-servers.test.ts', 'test/resultedit-servers.test.ts', 'test/comparecode-servers.test.ts', 'test/dashboard-servers.test.ts', 'test/sqltask-servers.test.ts', 'test/routine-servers.test.ts', 'test/plan-servers.test.ts', 'test/newobject-servers.test.ts', 'test/check-servers.test.ts'], {
  stdio: 'inherit',
  env: { ...process.env, DBOARD_TEST_DBS: '1' },
})
if (process.argv.includes('--down')) execFileSync('docker', [...compose, 'down', '-v'], { stdio: 'inherit' })
process.exit(r.status ?? 1)
