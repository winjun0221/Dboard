// ER diagram model: tables, columns and foreign keys of a schema (or DB), taken straight from the driver's objects/columns/foreignKeys
import type { ErModel } from '../shared/types'
import type { DriverModule, MetaOptions, Session } from './drivers/base'

/** Only the first tables when there are too many (unreadable and slow) */
export const ER_MAX_TABLES = 300

export async function erModel(mod: DriverModule, s: Session, db: string, schema: string, o: MetaOptions): Promise<ErModel> {
  const all = (await mod.objects(s, db, schema, o)).filter((x) => x.kind === 'table')
  const list = all.slice(0, ER_MAX_TABLES)
  const names = new Set(list.map((x) => x.name))
  const model: ErModel = { tables: [], links: [], truncated: all.length > list.length }
  for (const obj of list) {
    const ref = { db, schema, table: obj.name }
    const cols = await mod.columns(s, ref)
    model.tables.push({ name: obj.name, comment: obj.comment, columns: cols.map((c) => ({ name: c.name, type: c.type, pk: c.pk, nullable: c.nullable })) })
    for (const fk of await mod.foreignKeys(s, ref)) {
      // Draw links only to tables in the same schema (DB)
      const sameSchema = mod.dialect === 'mysql' || mod.dialect === 'clickhouse' ? fk.ref.db === db : mod.dialect === 'sqlite' ? true : fk.ref.schema === schema
      if (!sameSchema || !names.has(fk.ref.table)) continue
      model.links.push({ name: fk.name, from: obj.name, fromColumns: fk.columns, to: fk.ref.table, toColumns: fk.refColumns })
    }
  }
  return model
}
