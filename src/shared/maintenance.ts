// 표 유지 보수: DB마다 통계 갱신·공간 정리·검사·인덱스 다시 만들기 문장. 화면(미리 보기)과 메인(실행)이 같이 쓴다
import { literal, qualify, quoteIdent } from './dialect'
import { tk } from './i18n'
import type { Dialect, TableRef } from './types'

export interface MaintOp {
  id: string
  /** 화면 글 (번역 키) */
  label: string
  desc: string
  /** 데이터·구조·통계를 바꾼다 (읽기 전용 접속에서는 못 함). 검사만 하는 것은 false */
  changes: boolean
  /** 표를 오래 잠가서 다른 작업을 막을 수 있다 */
  heavy?: boolean
  /** 표 하나가 아니라 DB 전체에 한다 */
  wholeDb?: boolean
}

const OPS: Partial<Record<Dialect, MaintOp[]>> = {
  postgres: [
    { id: 'analyze', label: tk('통계 갱신 (ANALYZE)'), desc: tk('실행 계획이 쓰는 통계를 새로 모아요'), changes: true },
    { id: 'vacuum', label: tk('정리 (VACUUM ANALYZE)'), desc: tk('지운·바뀐 행이 차지한 공간을 다시 쓸 수 있게 하고 통계도 갱신해요. 표를 막지 않아요'), changes: true },
    { id: 'vacuumFull', label: tk('완전 정리 (VACUUM FULL)'), desc: tk('표를 새로 써서 디스크 공간을 돌려줘요. 끝날 때까지 표를 읽지도 못하게 잠가요'), changes: true, heavy: true },
    { id: 'reindex', label: tk('인덱스 다시 만들기 (REINDEX)'), desc: tk('표의 인덱스를 모두 새로 만들어요. 그동안 쓰기를 막아요'), changes: true, heavy: true },
  ],
  mysql: [
    { id: 'analyze', label: tk('통계 갱신 (ANALYZE TABLE)'), desc: tk('인덱스 통계를 새로 모아요'), changes: true },
    { id: 'optimize', label: tk('최적화 (OPTIMIZE TABLE)'), desc: tk('표를 새로 써서 조각난 공간을 정리해요. InnoDB는 표를 다시 만들어 오래 걸릴 수 있어요'), changes: true, heavy: true },
    { id: 'check', label: tk('검사 (CHECK TABLE)'), desc: tk('표와 인덱스가 깨지지 않았는지 검사해요'), changes: false },
    { id: 'repair', label: tk('고치기 (REPAIR TABLE)'), desc: tk('깨진 표를 고쳐요 (MyISAM·ARIA·CSV 표만, InnoDB는 안 됨)'), changes: true, heavy: true },
  ],
  mssql: [
    { id: 'stats', label: tk('통계 갱신 (UPDATE STATISTICS)'), desc: tk('실행 계획이 쓰는 통계를 새로 모아요'), changes: true },
    { id: 'reorganize', label: tk('인덱스 재구성 (REORGANIZE)'), desc: tk('인덱스 조각을 정리해요. 표를 막지 않아요'), changes: true },
    { id: 'rebuild', label: tk('인덱스 다시 만들기 (REBUILD)'), desc: tk('인덱스를 모두 새로 만들어요. 그동안 표를 잠가요'), changes: true, heavy: true },
    { id: 'check', label: tk('검사 (DBCC CHECKTABLE)'), desc: tk('표와 인덱스가 깨지지 않았는지 검사해요'), changes: false },
  ],
  sqlite: [
    { id: 'analyze', label: tk('통계 갱신 (ANALYZE)'), desc: tk('실행 계획이 쓰는 통계를 새로 모아요'), changes: true },
    { id: 'reindex', label: tk('인덱스 다시 만들기 (REINDEX)'), desc: tk('표의 인덱스를 모두 새로 만들어요'), changes: true },
    { id: 'check', label: tk('검사 (integrity_check)'), desc: tk('표와 인덱스가 깨지지 않았는지 검사해요'), changes: false },
    { id: 'vacuum', label: tk('파일 정리 (VACUUM)'), desc: tk('DB 파일 전체를 새로 써서 빈 공간을 돌려줘요. 끝날 때까지 다른 작업을 막아요'), changes: true, heavy: true, wholeDb: true },
  ],
  oracle: [
    { id: 'stats', label: tk('통계 갱신 (DBMS_STATS)'), desc: tk('실행 계획이 쓰는 표·열·인덱스 통계를 새로 모아요'), changes: true },
    { id: 'rebuild', label: tk('인덱스 다시 만들기 (ALTER INDEX … REBUILD)'), desc: tk('표의 인덱스를 하나씩 새로 만들어요. 그동안 그 인덱스를 쓰는 쓰기를 막아요'), changes: true, heavy: true },
    { id: 'validate', label: tk('검사 (VALIDATE STRUCTURE)'), desc: tk('표와 인덱스가 깨지지 않았는지 검사해요'), changes: false },
  ],
  clickhouse: [
    { id: 'optimize', label: tk('병합 (OPTIMIZE TABLE … FINAL)'), desc: tk('조각(part)을 하나로 합쳐요. 큰 표는 오래 걸리고 디스크를 많이 써요'), changes: true, heavy: true },
    { id: 'check', label: tk('검사 (CHECK TABLE)'), desc: tk('데이터 조각이 깨지지 않았는지 검사해요 (MergeTree 표)'), changes: false },
  ],
  firebird: [
    { id: 'stats', label: tk('인덱스 통계 갱신 (SET STATISTICS)'), desc: tk('실행 계획이 쓰는 인덱스 선택도를 새로 계산해요'), changes: true },
    { id: 'rebuild', label: tk('인덱스 다시 만들기 (INACTIVE → ACTIVE)'), desc: tk('제약이 아닌 인덱스를 껐다 켜서 새로 만들어요. 그동안 그 인덱스를 못 써요'), changes: true, heavy: true },
  ],
  duckdb: [
    { id: 'analyze', label: tk('통계 갱신 (ANALYZE)'), desc: tk('실행 계획이 쓰는 통계를 새로 모아요'), changes: true, wholeDb: true },
    { id: 'checkpoint', label: tk('체크포인트 (CHECKPOINT)'), desc: tk('기록(WAL)을 DB 파일에 반영하고 빈 공간을 정리해요'), changes: true, wholeDb: true },
  ],
}

export const maintenanceOps = (d: Dialect): MaintOp[] => OPS[d] ?? []

/** Firebird: 표의 인덱스마다 문장 하나 (userOnly = 기본 키·외래 키·UNIQUE 제약 인덱스는 빼고 — 끌 수 없다) */
function fbIndexLoop(table: string, head: string, tail: string, userOnly: boolean): string {
  const cons = userOnly ? ' AND NOT EXISTS (SELECT 1 FROM RDB$RELATION_CONSTRAINTS c WHERE c.RDB$INDEX_NAME = i.RDB$INDEX_NAME)' : ''
  return `EXECUTE BLOCK AS DECLARE n VARCHAR(63); BEGIN FOR SELECT TRIM(i.RDB$INDEX_NAME) FROM RDB$INDICES i WHERE i.RDB$RELATION_NAME = ${literal('firebird', table)}${cons} INTO :n DO EXECUTE STATEMENT '${head} "' || REPLACE(n, '"', '""') || '"${tail ? ' ' + tail : ''}'; END`
}

/** 문장들 (Oracle 인덱스 다시 만들기는 PL/SQL 블록 하나) */
export function maintenanceSql(d: Dialect, ref: TableRef, id: string): string[] {
  const t = qualify(d, ref)
  switch (`${d}.${id}`) {
    case 'postgres.analyze': return [`ANALYZE ${t}`]
    case 'postgres.vacuum': return [`VACUUM (ANALYZE) ${t}`]
    case 'postgres.vacuumFull': return [`VACUUM (FULL, ANALYZE) ${t}`]
    case 'postgres.reindex': return [`REINDEX TABLE ${t}`]
    case 'mysql.analyze': return [`ANALYZE TABLE ${t}`]
    case 'mysql.optimize': return [`OPTIMIZE TABLE ${t}`]
    case 'mysql.check': return [`CHECK TABLE ${t}`]
    case 'mysql.repair': return [`REPAIR TABLE ${t}`]
    case 'mssql.stats': return [`UPDATE STATISTICS ${t}`]
    case 'mssql.reorganize': return [`ALTER INDEX ALL ON ${t} REORGANIZE`]
    case 'mssql.rebuild': return [`ALTER INDEX ALL ON ${t} REBUILD`]
    case 'mssql.check': return [`DBCC CHECKTABLE (${literal(d, `${ref.schema ? quoteIdent(d, ref.schema) + '.' : ''}${quoteIdent(d, ref.table)}`)}) WITH NO_INFOMSGS, ALL_ERRORMSGS`]
    case 'sqlite.analyze': return [`ANALYZE ${t}`]
    case 'sqlite.reindex': return [`REINDEX ${t}`]
    case 'sqlite.check': return [`PRAGMA ${ref.db && ref.db !== 'main' ? quoteIdent(d, ref.db) + '.' : ''}integrity_check(${quoteIdent(d, ref.table)})`]
    case 'sqlite.vacuum': return [ref.db && ref.db !== 'main' ? `VACUUM ${quoteIdent(d, ref.db)}` : 'VACUUM']
    case 'oracle.stats': return [`BEGIN DBMS_STATS.GATHER_TABLE_STATS(ownname => ${literal(d, ref.schema)}, tabname => ${literal(d, ref.table)}, cascade => TRUE); END;`]
    case 'oracle.rebuild': return [`BEGIN
  FOR i IN (SELECT owner, index_name FROM all_indexes WHERE table_owner = ${literal(d, ref.schema)} AND table_name = ${literal(d, ref.table)} AND index_type NOT IN ('LOB', 'IOT - TOP', 'DOMAIN') AND partitioned = 'NO') LOOP
    EXECUTE IMMEDIATE 'ALTER INDEX "' || i.owner || '"."' || i.index_name || '" REBUILD';
  END LOOP;
END;`]
    case 'oracle.validate': return [`ANALYZE TABLE ${t} VALIDATE STRUCTURE CASCADE ONLINE`]
    case 'clickhouse.optimize': return [`OPTIMIZE TABLE ${t} FINAL`]
    case 'clickhouse.check': return [`CHECK TABLE ${t}`]
    case 'firebird.stats': return [fbIndexLoop(ref.table, 'SET STATISTICS INDEX', '', false)]
    case 'firebird.rebuild': return [fbIndexLoop(ref.table, 'ALTER INDEX', 'INACTIVE', true), fbIndexLoop(ref.table, 'ALTER INDEX', 'ACTIVE', true)]
    case 'duckdb.analyze': return ['ANALYZE']
    case 'duckdb.checkpoint': return [`CHECKPOINT ${quoteIdent(d, ref.db)}`]
  }
  throw new Error('unknown maintenance op: ' + id)
}
