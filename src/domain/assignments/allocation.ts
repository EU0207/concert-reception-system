// 名簿と席構成から席設定の変更案・履歴案を計算する。実際の保存と履歴の確定は保存層が行う。

import type { Id, Scope, Seat, SeatAssignment, SectionModel } from '../seats/types.ts';
import {
  checkScope,
  isId,
  nonnegative,
  positive,
  requireValue,
  text,
  validateLayout,
  SEAT_LIMITS,
} from '../seats/validation.ts';
import type {
  AllocationPerson,
  AllocationSnapshot,
  AssignmentCommand,
  AssignmentEvent,
  AssignmentPlan,
  AssignmentProjection,
  AssignmentVersions,
  AutoAllocationCommand,
  ClearAssignmentCommand,
  GroupCommand,
  GroupState,
  ManualAssignmentCommand,
  ReadCommittedAssignment,
  SplitGroupCommand,
  UnplacedUnit,
} from './types.ts';

const versionKeys = [
  'commit',
  'layout',
  'source',
  'assignment',
  'attendee',
  'ticket',
  'control',
  'reception',
] as const;

/** 入力を変更しないよう、計算に使うデータを複製する。 */
const copy = <T>(v: T): T => structuredClone(v);

/** 新しい割当や履歴に引き継ぐ環境ID・公演IDを取り出す。 */
const scopeOf = (s: Scope): Scope => ({
  environmentId: s.environmentId,
  performanceId: s.performanceId,
});

/** 席設定で照合する各データ版が、0以上の整数でそろっているか確認する。 */
function versions(v: AssignmentVersions) {
  requireValue(
    v &&
      Object.keys(v).length === versionKeys.length &&
      versionKeys.every((k) => nonnegative(v[k])),
    'INVALID_ASSIGNMENT_VERSIONS',
  );
}

/** 参照したデータ版と現在の版を比較する。 */
function sameVersions(a: AssignmentVersions, b: AssignmentVersions) {
  versions(a);
  versions(b);

  return versionKeys.every((k) => a[k] === b[k]);
}

/** グループ所属者を、全名簿の順序で取得する。 */
const members = (s: AllocationSnapshot, id: Id) =>
  s.people.filter((p) => p.groupId === id).sort((a, b) => a.rosterOrder - b.rosterOrder);

/** グループの固定状態と手動変更理由を取得する。 */
function state(s: AllocationSnapshot, id: Id): GroupState {
  const found = s.groupStates.find((g) => g.groupId === id);

  requireValue(found, 'MISSING_GROUP_STATE');

  return found;
}

/** 発券・送信の履歴や有効な資格情報があり、席変更を保護すべき来場者か判定する。 */
function issued(s: AllocationSnapshot, id: Id) {
  const t = s.layout.ticketProtections.find((t) => t.attendeeId === id);

  requireValue(t, 'MISSING_TICKET_PROTECTION');

  return t.issued || t.sent || t.hasIssuedHistory || t.activeCredentialId !== null;
}

/** 来場者IDに対応する名簿行を取得する。 */
function person(s: AllocationSnapshot, id: Id) {
  const p = s.people.find((p) => p.attendeeId === id);

  requireValue(p, 'PERSON_NOT_FOUND');

  return p;
}

/** 来場者の現在の席割当を取得する。未割当ならundefinedを返す。 */
function assigned(s: AllocationSnapshot, id: Id) {
  return s.layout.assignments.find((a) => a.attendeeId === id);
}

/** 名簿・グループ固定と席割当の整合性を検証する。 */
export function validateAllocation(s: AllocationSnapshot): AllocationSnapshot {
  validateLayout(s.layout);
  versions(s.versions);
  requireValue(Array.isArray(s.people) && Array.isArray(s.groupStates), 'INVALID_ROSTER');

  const ids = new Set<Id>(),
    orders = new Set<number>(),
    groups = new Set<Id>();

  for (const p of s.people) {
    checkScope(p, s.layout);
    requireValue(
      isId(p.attendeeId) &&
        !ids.has(p.attendeeId) &&
        nonnegative(p.rosterOrder) &&
        !orders.has(p.rosterOrder) &&
        (p.groupId === null || isId(p.groupId)) &&
        ['planned', 'cancelled'].includes(p.attendancePlan) &&
        typeof p.paid === 'boolean',
      'INVALID_ROSTER',
    );
    ids.add(p.attendeeId);
    orders.add(p.rosterOrder);

    if (p.groupId !== null) groups.add(p.groupId);

    issued(s, p.attendeeId);
  }

  requireValue(
    s.layout.ticketProtections.length === ids.size &&
      s.layout.ticketProtections.every((t) => ids.has(t.attendeeId)),
    'TICKET_ROSTER_MISMATCH',
  );

  const states = new Set<Id>();

  for (const g of s.groupStates) {
    requireValue(
      groups.has(g.groupId) &&
        !states.has(g.groupId) &&
        typeof g.fixed === 'boolean' &&
        (g.manualReason === null || typeof g.manualReason === 'string'),
      'INVALID_GROUP_STATE',
    );

    if (g.manualReason !== null) text(g.manualReason, SEAT_LIMITS.reason, 'INVALID_REASON');

    requireValue(!g.fixed || g.manualReason !== null, 'FIXED_REASON_REQUIRED');
    states.add(g.groupId);
  }

  requireValue(states.size === groups.size, 'MISSING_GROUP_STATE');

  for (const a of s.layout.assignments) {
    const p = person(s, a.attendeeId);

    requireValue(
      p.attendancePlan === 'planned' && (a.groupId ?? null) === p.groupId,
      'ASSIGNMENT_ROSTER_MISMATCH',
    );
    requireValue(
      a.fixed === (p.groupId === null ? false : state(s, p.groupId).fixed),
      'FIXED_PROJECTION_MISMATCH',
    );
  }

  requireValue(
    new Set(s.layout.sections.map((m) => m.section.displayOrder)).size === s.layout.sections.length,
    'AMBIGUOUS_SECTION_ORDER',
  );

  return s;
}

/** 未割当かつ来場予定の候補を名簿順に返す。既定では入金済みだけを対象にする。 */
export function listAssignmentCandidates(
  s: AllocationSnapshot,
  filter: 'paid' | 'all' = 'paid',
): Id[] {
  validateAllocation(s);
  requireValue(filter === 'paid' || filter === 'all', 'INVALID_CANDIDATE_FILTER');

  return s.people
    .filter(
      (p) =>
        p.attendancePlan === 'planned' &&
        !assigned(s, p.attendeeId) &&
        (filter === 'all' || p.paid),
    )
    .sort((a, b) => a.rosterOrder - b.rosterOrder)
    .map((p) => p.attendeeId);
}

/** 操作対象と参照版を確認し、変更案の計算に使うコピーを作る。 */
function begin(s: AllocationSnapshot, c: AssignmentCommand) {
  validateAllocation(s);
  checkScope(c, s.layout);
  requireValue(
    isId(c.operationId) && isId(c.actorId) && isId(c.deviceId) && nonnegative(c.requestedAt),
    'INVALID_ASSIGNMENT_COMMAND',
  );
  requireValue(sameVersions(c.expectedVersions, s.versions), 'STALE_ASSIGNMENT');

  return copy(s);
}

/** 変更対象の割当とグループ状態を取り出し、履歴の比較用データを作る。 */
function project(
  s: AllocationSnapshot,
  ids: readonly Id[],
  groupIds: readonly Id[],
): AssignmentProjection {
  return {
    rows: ids.map((attendeeId) => ({
      attendeeId,
      assignment: copy(assigned(s, attendeeId) ?? null),
    })),
    groups: groupIds.map((id) => copy(state(s, id))),
  };
}

/** 必要な版を進め、検証済みの変更案と変更前後を含む履歴案を返す。 */
function finish(
  before: AllocationSnapshot,
  after: AllocationSnapshot,
  c: AssignmentCommand,
  kind: AssignmentEvent['kind'],
  ids: readonly Id[],
  groupIds: readonly Id[] = [],
  extra: Partial<
    Pick<
      AssignmentEvent,
      'groupId' | 'reason' | 'referenceOperationId' | 'individualOrder' | 'problems'
    >
  > = {},
): AssignmentPlan {
  for (const k of ['commit', 'assignment', 'reception'] as const) {
    requireValue(positive(after.versions[k] + 1), 'ASSIGNMENT_VERSION_OVERFLOW');
    after.versions[k]++;
  }

  validateAllocation(after);

  return {
    after,
    event: {
      ...scopeOf(before.layout),
      operationId: c.operationId,
      actorId: c.actorId,
      deviceId: c.deviceId,
      requestedAt: c.requestedAt,
      kind,
      expectedVersions: copy(before.versions),
      resultVersions: copy(after.versions),
      before: project(before, ids, groupIds),
      after: project(after, ids, groupIds),
      individualOrder: [],
      problems: [],
      ...copy(extra),
    },
  };
}

/** 自動配置の探索に使う、席と区画・列・位置の並び情報。 */
interface LocatedSeat {
  seat: Seat;
  sectionOrder: number;
  lineOrder: number;
  position: number;
  sectionId: Id;
  lineId: Id;
}

/** 区画の表示順・列順と採番方向に従い、配置候補の席を並べる。 */
function orderedSeats(s: {layout:{sections:SectionModel[]}}): LocatedSeat[] {
  return s.layout.sections
    .flatMap((m) => {
      const section = m.section;

      requireValue(m.initialNumbered, 'LAYOUT_NOT_NUMBERED');

      return section.cells
        .filter((c) => c.kind === 'seat')
        .map((c) => {
          const seat = m.seats.find((seat) => seat.seatId === c.seatId)!;

          return {
            seat,
            sectionOrder: section.displayOrder,
            sectionId: section.sectionId,
            lineId: seat.lineId,
            lineOrder: section.axis === 'horizontal' ? c.row : c.column,
            position:
              (section.axis === 'horizontal' ? c.column : c.row) *
              (section.seatOrder === 'forward' ? 1 : -1),
          };
        });
    })
    .sort(
      (a, b) =>
        a.sectionOrder - b.sectionOrder || a.lineOrder - b.lineOrder || a.position - b.position,
    );
}

/** 自動配置に使える、利用可能な未割当の一般席か判定する。 */
const available = (occupied: ReadonlySet<Id>, v: LocatedSeat) =>
  v.seat.category === 'general' && v.seat.usable && !occupied.has(v.seat.seatId);

/** 初回個別配置でも既存の自動配置と同じ席順・空席条件を使う。 */
export function availableGeneralSeatIds(sections:SectionModel[], occupied:ReadonlySet<Id>):Id[] {
  return orderedSeats({layout:{sections}}).filter(row=>available(occupied,row)).map(row=>row.seat.seatId);
}

/** 購入者単位の初回割当は既存の座席順・同一区画・同一列を利用する。 */
export interface BuyerSeatRow {
  personId:Id; buyerId:Id; buyerName:string; rosterOrder:number; active:boolean; issued:boolean; seatId:string;
}
export interface BuyerSeatTarget {personId:Id; seatId:Id}

/** 初回の購入者単位を取得する。席が一つでも確定済みなら残りは個別扱いとする。 */
export function buyerSeatUnits(rows:readonly BuyerSeatRow[]) {
  const buyers=new Map<Id,BuyerSeatRow[]>();
  for(const row of rows){
    if(!row.active)continue;
    const members=buyers.get(row.buyerId)??[];
    members.push(row);buyers.set(row.buyerId,members);
  }
  const units=new Map<Id,BuyerSeatRow[]>();
  for(const members of buyers.values()){
    members.sort((a,b)=>a.rosterOrder-b.rosterOrder);
    const first=members.length>1&&members.every(row=>row.seatId==='none'&&!row.issued);
    for(const row of members)if(row.seatId==='none'&&!row.issued)units.set(row.personId,first?members:[row]);
  }
  return units;
}

/** 同じ列の物理的に隣接する一般席を優先し、残りを空席へ割り振る。 */
export function planBuyerSeats(sections:SectionModel[],rows:readonly BuyerSeatRow[],selected:ReadonlySet<Id>):BuyerSeatTarget[] {
  const byPerson=buyerSeatUnits(rows),unique=new Set<BuyerSeatRow[]>();
  for(const personId of selected){const unit=byPerson.get(personId);if(unit)unique.add(unit);}
  const units=[...unique].sort((a,b)=>b.length-a.length||a[0]!.rosterOrder-b[0]!.rosterOrder);
  const ordered=orderedSeats({layout:{sections}});
  const occupied=new Set(rows.filter(row=>row.seatId!=='none').map(row=>row.seatId));
  requireValue(units.reduce((sum,unit)=>sum+unit.length,0)<=ordered.filter(seat=>available(occupied,seat)).length,'NO_GENERAL_SEAT');
  const targets:BuyerSeatTarget[]=[];
  const deferred:BuyerSeatRow[][]=[];
  for(const unit of units){
    const run=findContiguous(ordered,occupied,unit.length);
    if(!run){deferred.push(unit);continue;}
    unit.forEach((row,index)=>{
      const seatId=run[index]!.seat.seatId;occupied.add(seatId);targets.push({personId:row.personId,seatId});
    });
  }
  const remaining=ordered.filter(row=>available(occupied,row));
  let index=0;
  for(const unit of deferred)for(const row of unit)targets.push({personId:row.personId,seatId:remaining[index++]!.seat.seatId});
  return targets;
}

/** 初回予定が分割される購入者だけを返し、確定済み席の変更は評価対象にしない。 */
export function buyerSeatWarnings(sections:SectionModel[],rows:readonly BuyerSeatRow[],targets:readonly BuyerSeatTarget[]):BuyerSeatRow[][] {
  const units=buyerSeatUnits(rows),byPerson=new Map(targets.map(row=>[row.personId,row.seatId]));
  const locations=new Map(orderedSeats({layout:{sections}}).map(row=>[row.seat.seatId,row]));
  const warnings=new Set<BuyerSeatRow[]>();
  for(const target of targets){
    const unit=units.get(target.personId);
    if(!unit||unit.length<2)continue;
    const seats=unit.map(row=>locations.get(byPerson.get(row.personId)??''));
    const first=seats[0];
    const sorted=seats.filter((seat):seat is LocatedSeat=>Boolean(seat)).sort((a,b)=>a.position-b.position);
    if(!first||sorted.length!==unit.length||!sorted.every((seat,index)=>seat.sectionId===first.sectionId&&seat.lineId===first.lineId&&
      (index===0||seat.position===sorted[index-1]!.position+1)))warnings.add(unit);
  }
  return [...warnings];
}

/** 同一区画・同じ列にある、必要人数分の連続した一般席を探す。 */
function contiguous(s: AllocationSnapshot, ordered: LocatedSeat[], count: number) {
  return findContiguous(ordered,new Set(s.layout.assignments.map(a=>a.seatId)),count);
}

/** 同じ座席順で空席の連続区間を探索する。 */
function findContiguous(ordered:LocatedSeat[],occupied:ReadonlySet<Id>,count:number) {
  for (let i = 0; i <= ordered.length - count; i++) {
    const run = ordered.slice(i, i + count),
      first = run[0]!;

    if (
      run.every(
        (v, j) =>
          available(occupied, v) &&
          v.sectionId === first.sectionId &&
          v.lineId === first.lineId &&
          (j === 0 || v.position === run[j - 1]!.position + 1),
      )
    )
      return run;
  }

  return undefined;
}

/** 来場者の席割当を置き換え、固定状態と割当の改訂番号を反映する。 */
function put(s: AllocationSnapshot, p: AllocationPerson, seatId: Id, previous?: SeatAssignment) {
  const revision = (previous?.revision ?? 0) + 1;

  requireValue(positive(revision), 'ASSIGNMENT_VERSION_OVERFLOW');
  s.layout.assignments = s.layout.assignments.filter((a) => a.attendeeId !== p.attendeeId);

  const a: SeatAssignment = {
    ...scopeOf(s.layout),
    attendeeId: p.attendeeId,
    seatId,
    fixed: p.groupId !== null && state(s, p.groupId).fixed,
    revision,
  };

  if (p.groupId !== null) a.groupId = p.groupId;

  s.layout.assignments.push(a);
}

/** グループを自動配置できない理由を判定する。人数上限は自動配置に適用する。 */
function groupProblem(
  s: AllocationSnapshot,
  g: GroupState,
  people: AllocationPerson[],
): UnplacedUnit['reason'] | null {
  if (people.length > 10) return 'GROUP_OVER_10';
  if (people.some((p) => p.attendancePlan !== 'planned')) return 'GROUP_CANCELLED';
  if (people.some((p) => issued(s, p.attendeeId))) return 'GROUP_ISSUED';
  if (g.fixed) return 'GROUP_FIXED';
  if (people.some((p) => assigned(s, p.attendeeId))) return 'GROUP_ALREADY_ASSIGNED';

  return null;
}

/** 人数の多いグループから連席へ配置し、次に個人を名簿順または指定の抽選順で配置する。 */
export function autoAllocate(s: AllocationSnapshot, c: AutoAllocationCommand): AssignmentPlan {
  const after = begin(s, c),
    seats = orderedSeats(after),
    problems: UnplacedUnit[] = [],
    changed: Id[] = [];

  requireValue(c.mode === 'roster' || c.mode === 'random', 'INVALID_ALLOCATION_MODE');
  requireValue(c.mode === 'random' || !Object.hasOwn(c, 'individualOrder'), 'INVALID_RANDOM_ORDER');

  // グループを先に処理する。同人数なら全名簿で先のグループを優先する。
  const sorted = after.groupStates
    .map((g) => ({ g, people: members(after, g.groupId) }))
    .sort(
      (a, b) =>
        b.people.length - a.people.length || a.people[0]!.rosterOrder - b.people[0]!.rosterOrder,
    );

  for (const { g, people } of sorted) {
    const problem = groupProblem(after, g, people);

    if (problem) {
      problems.push({ groupId: g.groupId, reason: problem });

      continue;
    }

    const run = contiguous(after, seats, people.length);

    if (!run) {
      problems.push({ groupId: g.groupId, reason: 'NO_CONTIGUOUS_GENERAL_SEATS' });

      continue;
    }

    people.forEach((p, i) => {
      put(after, p, run[i]!.seat.seatId);
      changed.push(p.attendeeId);
    });
  }

  // 個人はグループ配置後の空席へ配置する。発券済みの人は対象から外す。
  const individuals = after.people
    .filter(
      (p) => p.groupId === null && p.attendancePlan === 'planned' && !assigned(after, p.attendeeId),
    )
    .sort((a, b) => a.rosterOrder - b.rosterOrder);

  for (const p of individuals.filter((p) => issued(after, p.attendeeId)))
    problems.push({ attendeeId: p.attendeeId, reason: 'INDIVIDUAL_ISSUED' });

  let individualOrder = individuals
    .filter((p) => !issued(after, p.attendeeId))
    .map((p) => p.attendeeId);

  if (c.mode === 'random') {
    requireValue(
      Array.isArray(c.individualOrder) &&
        c.individualOrder.length === individualOrder.length &&
        new Set(c.individualOrder).size === individualOrder.length &&
        c.individualOrder.every((id) => individualOrder.includes(id)),
      'INVALID_RANDOM_ORDER',
    );
    individualOrder = [...c.individualOrder];
  }

  const occupied = new Set(after.layout.assignments.map((a) => a.seatId));

  for (const id of individualOrder) {
    const seat = seats.find((v) => available(occupied, v));

    if (seat) {
      put(after, person(after, id), seat.seat.seatId);
      occupied.add(seat.seat.seatId);
      changed.push(id);
    } else problems.push({ attendeeId: id, reason: 'NO_GENERAL_SEAT' });
  }

  return finish(s, after, c, 'autoAllocate', changed, [], { individualOrder, problems });
}

/** グループに来場取消や発券済みの人がいないことを確認する。 */
function editableGroup(s: AllocationSnapshot, id: Id) {
  // 10人上限は自動配置だけに適用する。Excel取込・手動分割を制限しない。
  const group = members(s, id);

  requireValue(group.length > 0, 'GROUP_SIZE');
  requireValue(
    group.every((p) => p.attendancePlan === 'planned'),
    'GROUP_CANCELLED',
  );
  requireValue(!group.some((p) => issued(s, p.attendeeId)), 'GROUP_ISSUED');

  return group;
}

/** 手動指定の席が利用可能で、他の来場者に割り当てられていないか確認する。 */
function manualSeat(s: AllocationSnapshot, id: Id) {
  const seat = orderedSeats(s).find((v) => v.seat.seatId === id)?.seat;

  requireValue(
    seat && seat.usable && !s.layout.assignments.some((a) => a.seatId === id),
    'MANUAL_SEAT_UNAVAILABLE',
  );

  return seat;
}

/** グループの手動変更理由を記録し、既存の割当も含めて固定状態を反映する。 */
function fixManualGroup(s: AllocationSnapshot, p: AllocationPerson, reason: string | undefined) {
  if (p.groupId === null) return [p.attendeeId];

  const group = editableGroup(s, p.groupId);

  text(reason, SEAT_LIMITS.reason, 'INVALID_REASON');
  Object.assign(state(s, p.groupId), { fixed: true, manualReason: reason });

  for (const member of group) {
    const a = assigned(s, member.attendeeId);

    if (a && !a.fixed) put(s, member, a.seatId, a);
  }

  return group.map((p) => p.attendeeId);
}

/** 来場者の席を手動指定する。グループ所属者の場合は理由を求め、グループを固定する。 */
export function manualAssign(s: AllocationSnapshot, c: ManualAssignmentCommand): AssignmentPlan {
  const after = begin(s, c),
    p = person(after, c.attendeeId);

  requireValue(p.attendancePlan === 'planned', 'PERSON_CANCELLED');
  requireValue(!issued(after, p.attendeeId), 'PERSON_ISSUED');

  const ids = fixManualGroup(after, p, c.reason);
  const previous = assigned(after, p.attendeeId);

  after.layout.assignments = after.layout.assignments.filter((a) => a.attendeeId !== p.attendeeId);
  manualSeat(after, c.seatId);

  if (c.reason !== undefined) text(c.reason, SEAT_LIMITS.reason, 'INVALID_REASON');

  put(after, p, c.seatId, previous);

  return finish(
    s,
    after,
    c,
    'manualAssign',
    ids,
    p.groupId === null ? [] : [p.groupId],
    c.reason === undefined ? {} : { reason: c.reason },
  );
}

/** 発券済み保護を確認して席割当を解除する。グループ所属は維持する。 */
export function clearAssignment(s: AllocationSnapshot, c: ClearAssignmentCommand): AssignmentPlan {
  const after = begin(s, c),
    p = person(after, c.attendeeId);

  if (c.reason !== undefined) text(c.reason, SEAT_LIMITS.reason, 'INVALID_REASON');

  requireValue(!issued(after, p.attendeeId), 'PERSON_ISSUED');
  requireValue(assigned(after, p.attendeeId), 'ASSIGNMENT_NOT_FOUND');

  const ids = fixManualGroup(after, p, c.reason);

  after.layout.assignments = after.layout.assignments.filter((a) => a.attendeeId !== p.attendeeId);

  return finish(
    s,
    after,
    c,
    'clearAssignment',
    ids,
    p.groupId === null ? [] : [p.groupId],
    c.reason === undefined ? {} : { reason: c.reason },
  );
}

/** グループ所属を維持したまま席を個別指定し、理由を記録して固定する。 */
export function splitGroup(s: AllocationSnapshot, c: SplitGroupCommand): AssignmentPlan {
  const after = begin(s, c),
    group = editableGroup(after, c.groupId),
    ids = group.map((p) => p.attendeeId);

  text(c.reason, SEAT_LIMITS.reason, 'INVALID_REASON');
  requireValue(
    Array.isArray(c.seatIds) &&
      c.seatIds.length === group.length &&
      new Set(c.seatIds).size === group.length,
    'INVALID_GROUP_SEAT_COUNT',
  );
  after.layout.assignments = after.layout.assignments.filter((a) => !ids.includes(a.attendeeId));

  for (const id of c.seatIds) manualSeat(after, id);

  Object.assign(state(after, c.groupId), { fixed: true, manualReason: c.reason });
  group.forEach((p, i) => put(after, p, c.seatIds[i]!, assigned(s, p.attendeeId)));

  return finish(s, after, c, 'splitGroup', ids, [c.groupId], {
    groupId: c.groupId,
    reason: c.reason,
  });
}

/** 現在の席を保ったままグループの固定を解除し、その履歴案を作る。 */
export function unlockGroup(s: AllocationSnapshot, c: GroupCommand): AssignmentPlan {
  const after = begin(s, c),
    group = editableGroup(after, c.groupId);

  requireValue(state(after, c.groupId).fixed, 'GROUP_NOT_FIXED');
  state(after, c.groupId).fixed = false;

  for (const p of group) {
    const a = assigned(after, p.attendeeId);

    if (a) put(after, p, a.seatId, a);
  }

  return finish(
    s,
    after,
    c,
    'unlockGroup',
    group.map((p) => p.attendeeId),
    [c.groupId],
    { groupId: c.groupId },
  );
}

/** 席IDだけでなく所属・固定状態と改訂番号も比較する。 */
function sameAssignment(a: SeatAssignment | null, b: SeatAssignment | null) {
  return a === null || b === null
    ? a === b
    : a.environmentId === b.environmentId &&
        a.performanceId === b.performanceId &&
        a.attendeeId === b.attendeeId &&
        a.seatId === b.seatId &&
        a.groupId === b.groupId &&
        a.fixed === b.fixed &&
        a.revision === b.revision;
}

/** グループの所属ID・固定状態と手動変更理由を比較する。 */
function sameGroup(a: GroupState, b: GroupState) {
  return a.groupId === b.groupId && a.fixed === b.fixed && a.manualReason === b.manualReason;
}

/** 確定履歴が現在の版・所属者と状態に対応するか検証する。履歴の真正性は保存層が保証する。 */
function receipt(
  s: AllocationSnapshot,
  c: GroupCommand,
  operationId: Id,
  kind: 'unlockGroup' | 'reallocateGroup',
  read: ReadCommittedAssignment,
): AssignmentEvent {
  requireValue(isId(operationId) && operationId !== c.operationId, 'INVALID_HISTORY_REFERENCE');

  const e = read(operationId);

  requireValue(
    e && e.kind === kind && e.operationId === operationId && e.groupId === c.groupId,
    'INVALID_HISTORY_REFERENCE',
  );
  checkScope(e, s.layout);
  requireValue(sameVersions(e.resultVersions, s.versions), 'NOT_LAST_GROUP_OPERATION');

  const expected = copy(e.expectedVersions);

  for (const k of ['commit', 'assignment', 'reception'] as const) expected[k]++;

  requireValue(sameVersions(expected, e.resultVersions), 'INVALID_HISTORY_VERSIONS');

  const group = members(s, c.groupId),
    ids = group.map((p) => p.attendeeId);

  // 履歴の各状態を現在の構成へ当てはめ、所属者と席参照の整合性を確かめる。
  for (const projection of kind === 'reallocateGroup'
    ? [e.before, e.after, e.undoTarget]
    : [e.before, e.after]) {
    requireValue(
      projection &&
        Array.isArray(projection.rows) &&
        projection.rows.length === ids.length &&
        new Set(projection.rows.map((r) => r.attendeeId)).size === ids.length &&
        projection.rows.every((r) => ids.includes(r.attendeeId)) &&
        Array.isArray(projection.groups) &&
        projection.groups.length === 1 &&
        projection.groups[0]!.groupId === c.groupId,
      'INVALID_HISTORY_SCOPE',
    );

    const check = copy(s);

    check.layout.assignments = check.layout.assignments.filter((a) => !ids.includes(a.attendeeId));

    for (const row of projection.rows) {
      requireValue(
        row.assignment === null || row.assignment.attendeeId === row.attendeeId,
        'INVALID_HISTORY_SCOPE',
      );

      if (row.assignment) check.layout.assignments.push(copy(row.assignment));
    }

    Object.assign(state(check, c.groupId), copy(projection.groups[0]));
    validateAllocation(check);
  }

  requireValue(
    e.after.rows.every((r) => sameAssignment(r.assignment, assigned(s, r.attendeeId) ?? null)) &&
      sameGroup(e.after.groups[0]!, state(s, c.groupId)),
    'HISTORY_STATE_MISMATCH',
  );

  const origin = kind === 'unlockGroup' ? e.before : e.undoTarget!;
  const unlocked = kind === 'unlockGroup' ? e.after : e.before;

  requireValue(
    origin.groups[0]!.fixed &&
      !unlocked.groups[0]!.fixed &&
      !e.after.groups[0]!.fixed &&
      origin.groups[0]!.manualReason === unlocked.groups[0]!.manualReason &&
      origin.groups[0]!.manualReason === e.after.groups[0]!.manualReason,
    'INVALID_HISTORY_STATE',
  );
  requireValue(
    origin.rows.every((r) => {
      const next = unlocked.rows.find((n) => n.attendeeId === r.attendeeId)!.assignment;

      return r.assignment === null
        ? next === null
        : next !== null &&
            next.seatId === r.assignment.seatId &&
            next.revision === r.assignment.revision + 1;
    }),
    'INVALID_UNLOCK_HISTORY',
  );

  return copy(e);
}

/** 直前の固定解除履歴を確認し、グループを連続した一般席へ配置し直す。 */
export function reallocateGroup(
  s: AllocationSnapshot,
  c: GroupCommand,
  unlockOperationId: Id,
  read: ReadCommittedAssignment,
): AssignmentPlan {
  const after = begin(s, c),
    group = editableGroup(after, c.groupId);

  requireValue(group.length <= 10, 'GROUP_SIZE');

  const e = receipt(s, c, unlockOperationId, 'unlockGroup', read),
    ids = group.map((p) => p.attendeeId);

  after.layout.assignments = after.layout.assignments.filter((a) => !ids.includes(a.attendeeId));

  const run = contiguous(after, orderedSeats(after), group.length);

  requireValue(run, 'NO_CONTIGUOUS_GENERAL_SEATS');
  group.forEach((p, i) => put(after, p, run[i]!.seat.seatId, assigned(s, p.attendeeId)));

  const result = finish(s, after, c, 'reallocateGroup', ids, [c.groupId], {
    groupId: c.groupId,
    referenceOperationId: e.operationId,
  });

  // 取消しは解除直前の固定・理由も復元する。履歴の真正性は保存層が確認する。
  result.event.undoTarget = copy(e.before);

  return result;
}

/** 直前の再配置履歴から、固定解除前の席・固定状態と理由を復元する案を作る。 */
export function undoReallocation(
  s: AllocationSnapshot,
  c: GroupCommand,
  operationId: Id,
  read: ReadCommittedAssignment,
): AssignmentPlan {
  const after = begin(s, c),
    group = editableGroup(after, c.groupId);
  const e = receipt(s, c, operationId, 'reallocateGroup', read),
    ids = group.map((p) => p.attendeeId);

  after.layout.assignments = after.layout.assignments.filter((a) => !ids.includes(a.attendeeId));
  Object.assign(state(after, c.groupId), copy(e.undoTarget!.groups[0]));

  for (const row of e.undoTarget!.rows)
    if (row.assignment) {
      manualSeat(after, row.assignment.seatId);

      const current = assigned(s, row.attendeeId);

      put(after, person(after, row.attendeeId), row.assignment.seatId, {
        ...row.assignment,
        revision: Math.max(current?.revision ?? 0, row.assignment.revision),
      });
    }

  return finish(s, after, c, 'undoReallocation', ids, [c.groupId], {
    groupId: c.groupId,
    referenceOperationId: e.operationId,
  });
}
