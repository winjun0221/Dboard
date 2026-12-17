// DB kind to driver module; register new kinds here (also in shared/types.ts DriverKind and dialectOf, and shared/features.ts)
import type { DriverKind } from '../../shared/types'
import type { DriverModule } from './base'
import { clickhouseDriver } from './clickhouse'
import { duckdbDriver } from './duckdb'
import { filesDriver } from './files'
import { firebirdDriver } from './firebird'
import { mongodbDriver } from './mongodb'
import { mssqlDriver } from './mssql'
import { mysqlDriver } from './mysql'
import { oracleDriver } from './oracle'
import { postgresDriver } from './postgres'
import { redisDriver } from './redis'
import { sqliteDriver } from './sqlite'

const DRIVERS: Record<DriverKind, DriverModule> = {
  sqlite: sqliteDriver,
  mysql: mysqlDriver,
  mariadb: mysqlDriver,
  postgres: postgresDriver,
  mssql: mssqlDriver,
  oracle: oracleDriver,
  clickhouse: clickhouseDriver,
  duckdb: duckdbDriver,
  files: filesDriver,
  redis: redisDriver,
  mongodb: mongodbDriver,
  firebird: firebirdDriver,
}

export function driverOf(kind: DriverKind): DriverModule {
  return DRIVERS[kind]
}
