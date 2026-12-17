// Dev run: Vite dev server for the UI, esbuild watch for the main process (restarts the app on change)
import { spawn } from 'node:child_process'
import { context } from 'esbuild'
import { createServer } from 'vite'
import electron from 'electron'
import { mainOptions } from './build-options.mjs'

const server = await createServer({ configFile: 'vite.config.ts' })
await server.listen()
const url = server.resolvedUrls.local[0]
console.log(`renderer: ${url}`)

let child = null
let restarting = false
const start = () => {
  child = spawn(electron, ['.', ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, VITE_DEV_SERVER_URL: url } })
  child.on('exit', (code) => {
    if (restarting) return
    void server.close()
    process.exit(code ?? 0)
  })
}

const ctx = await context({
  ...mainOptions,
  logLevel: 'info',
  plugins: [{
    name: 'restart-electron',
    setup(build) {
      build.onEnd((r) => {
        if (r.errors.length > 0) return
        if (child) {
          restarting = true
          child.kill()
          restarting = false
        }
        start()
      })
    },
  }],
})
await ctx.watch()
