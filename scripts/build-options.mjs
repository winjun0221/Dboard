// Main-process bundling options, shared by build-main.mjs, dev.mjs and notices.mjs
// All npm packages are bundled into dist/main (the installer ships only dist/); DuckDB native files are downloaded on first use, so the binding is aliased to duckdb-binding.cjs
export const mainOptions = {
  entryPoints: ['src/main/main.ts', 'src/main/preload.ts', 'src/main/sqlite-worker.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // Optional features the drivers skip when missing (pg-native, cpu-features, pg-cloudflare, MongoDB extras, Firebird wasm); kerberos native file is opened separately (drivers/sspi.ts)
  external: ['electron', 'pg-native', 'cpu-features', 'pg-cloudflare', 'cloudflare:sockets', 'kerberos', '@mongodb-js/zstd', 'snappy', '@aws-sdk/credential-providers', 'gcp-metadata', 'mongodb-client-encryption', 'socks', 'firebird-wasm'],
  outdir: 'dist/main',
  outExtension: { '.js': '.cjs' },
  alias: { '@duckdb/node-bindings': './src/main/drivers/duckdb-binding.cjs' },
  logOverride: { 'require-resolve-not-external': 'silent' },
}
