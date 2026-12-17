import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/** Relax the CSP only on the dev server: React refresh needs inline scripts and a ws connection */
function devCsp(): Plugin {
  return {
    name: 'dev-csp',
    apply: 'serve',
    transformIndexHtml: (html) => html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ''),
  }
}

// Vite bundles only the renderer; main, preload and the SQLite worker use esbuild (scripts/build-main.mjs)
export default defineConfig({
  root: 'src/renderer',
  base: './', // Relative path because it is opened via file://
  plugins: [react(), devCsp()],
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
  },
  server: { port: 5299, strictPort: true },
  test: {
    root: '.',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Some tests hit real DB servers (Docker), so allow generous timeouts on slow machines
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
})
