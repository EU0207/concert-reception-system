// 公演の作成と、代表者・作成者に共通する初期状態を組み立てる。

import type { Scope } from '../seats/types.ts';
import { isId, requireValue } from '../seats/validation.ts';
import { createPerformanceCalendar } from './performance-calendar.ts';
import { offlineDeadline } from './deadline.ts';
import { validUid } from './policy.ts';
import type { RoleGrant } from './types.ts';

export interface NewPerformance {
  name: string;
  performanceDate: string;
  venueName: string;
  venueTimeZone: string;
}

export type EnvironmentManagement =
  | { representativeUid: string; role: 'representative'; revision: 1 }
  | { representativeUid: string; role: 'manager'; revision: number };

export interface PerformanceSummary extends NewPerformance {
  createdBy: string;
  createdAt: number;
}

/** 公演の入力、作成資格、初期役割を検査し、一括保存するレコードを作る。 */
export function planPerformanceCreation(
  scope: Scope, input: NewPerformance, creatorUid: string, authority: EnvironmentManagement, now: number,
) {
  requireValue(isId(scope.environmentId) && isId(scope.performanceId)
    && validUid(authority.representativeUid) && validUid(creatorUid)
    && (authority.role === 'representative' ? creatorUid === authority.representativeUid
      : creatorUid !== authority.representativeUid && Number.isSafeInteger(authority.revision) && authority.revision > 0),
  'INVALID_PERFORMANCE_CREATOR');

  const name = input.name.trim(), venueName = input.venueName.trim();
  requireValue(name && name.length <= 120 && venueName && venueName.length <= 120, 'INVALID_PERFORMANCE_DETAILS');
  const calendar = createPerformanceCalendar(scope, input.performanceDate, input.venueTimeZone, 1);
  const staffDeadline = offlineDeadline(calendar.performanceDate, calendar.venueTimeZone);
  requireValue(Number.isSafeInteger(now) && now >= 0 && now < staffDeadline, 'INVALID_PERFORMANCE_DATE');

  const summary: PerformanceSummary = { name, venueName, performanceDate: calendar.performanceDate,
    venueTimeZone: calendar.venueTimeZone, createdBy: creatorUid, createdAt: now };
  const people: Array<{ uid: string; role: EnvironmentManagement['role']; revision: number }> = [
    { uid: authority.representativeUid, role: 'representative', revision: 1 },
  ];
  if (authority.role === 'manager') people.push({ uid: creatorUid, role: 'manager', revision: authority.revision });

  const roles = Object.fromEntries(people.map(({ uid, role, revision }) => [uid, {
    ...scope, humanUid: uid, role: 'owner', active: true, revision: 1, startsAt: 0, endsAt: 253402300799999,
    environmentRole: role, environmentRoleRevision: revision,
  } satisfies RoleGrant]));

  return { summary, roles, control: { ...scope, ownerUid: creatorUid, state: 'preparing', staffDeadline, calendar } };
}
