// Replaces @duckdb/node-bindings in the app bundle (alias in scripts/build-options.mjs)
// The native file is not in the installer; it opens the copy downloaded to the app data folder on first use (path supplied by engines.ts)
const file = globalThis.__dboardDuckdbBinding
if (!file) throw new Error('DuckDB engine is not installed')
const m = { exports: {} }
process.dlopen(m, file)
module.exports = m.exports
