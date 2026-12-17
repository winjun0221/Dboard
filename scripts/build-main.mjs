import { build } from 'esbuild'
import { mainOptions } from './build-options.mjs'

await build({ ...mainOptions, logLevel: 'warning' })
