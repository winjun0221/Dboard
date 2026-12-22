import { CalendarClock, Eye, Globe, Link2, ListOrdered, Package, Puzzle, Shapes, SquareFunction, Table2, Workflow, Zap } from 'lucide-react'
import type { ExtraKind, ObjectKind } from '../../../shared/types'
import { tk } from '../i18n'

export const EXTRA_LABEL: Record<ExtraKind, string> = { procedure: tk('프로시저'), function: tk('함수'), package: tk('패키지'), trigger: tk('트리거'), sequence: tk('시퀀스'), event: tk('이벤트'), type: tk('타입'), domain: tk('도메인'), synonym: tk('시노님'), dblink: tk('DB 링크'), extension: tk('확장') }
export const EXTRA_ICON: Record<ExtraKind, typeof Workflow> = { procedure: Workflow, function: SquareFunction, package: Package, trigger: Zap, sequence: ListOrdered, event: CalendarClock, type: Shapes, domain: Shapes, synonym: Link2, dblink: Globe, extension: Puzzle }

export const KIND_LABEL: Record<ObjectKind | ExtraKind, string> = { table: tk('표'), view: tk('뷰'), ...EXTRA_LABEL }
export const KIND_ICON: Record<ObjectKind | ExtraKind, typeof Workflow> = { table: Table2, view: Eye, ...EXTRA_ICON }
