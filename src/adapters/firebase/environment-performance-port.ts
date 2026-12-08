// Firebaseの環境台帳から管理権限を確認し、新規公演を一括保存する。

import { get, ref, update, serverTimestamp } from 'firebase/database';
import type { Database } from 'firebase/database';
import type { HumanIdentity } from '../../domain/authorization/types.ts';
import { requireRecentAuthentication, validUid } from '../../domain/authorization/policy.ts';
import { isId, requireValue } from '../../domain/seats/validation.ts';
import { planPerformanceCreation } from '../../domain/authorization/performance-directory.ts';
import type { EnvironmentManagement, NewPerformance, PerformanceSummary } from '../../domain/authorization/performance-directory.ts';

interface Context {
  database: Database;
  environmentId: string;
  verify(): Promise<HumanIdentity>;
}

/** 検証済み本人だけが、環境別の公演一覧・公演作成と管理者指定を扱う。 */
export function createEnvironmentPerformancePort(context: Context) {
  const root = `environments/${context.environmentId}`;

  /** 本人用DBから、この環境内の指定された項目だけを取得する。 */
  const read = async (path: string) => (await get(ref(context.database, `${root}/${path}`))).val();

  /** 現在の本人と代表者・管理者の割当版を照合する。 */
  async function authority(now?: number) {
    const person = await context.verify();
    requireValue(person.provider === 'google.com' && person.emailVerified && validUid(person.uid), 'ENVIRONMENT_MANAGER_REQUIRED');
    if (now !== undefined) requireRecentAuthentication(person.authenticatedAt, now);
    const representativeUid = await read('administration/representativeUid');
    requireValue(validUid(representativeUid), 'REPRESENTATIVE_REQUIRED');
    if (person.uid === representativeUid) return { person, grant: { representativeUid, role: 'representative', revision: 1 } as const };

    const manager = await read(`administration/managers/${person.uid}`);
    requireValue(manager?.active === true && Number.isSafeInteger(manager.revision) && manager.revision >= 1, 'ENVIRONMENT_MANAGER_REQUIRED');
    return { person, grant: { representativeUid, role: 'manager', revision: manager.revision } satisfies EnvironmentManagement };
  }

  /** 本人・環境・役割版に対応する一覧だけを一括取得する。 */
  async function list() {
    const { person, grant } = await authority();
    const rows = await read(`performanceByUser/${person.uid}/${grant.revision}`) as Record<string, PerformanceSummary> | null;
    return { role: grant.role, performances: Object.entries(rows ?? {}).map(([performanceId, summary]) => ({ performanceId, ...summary })) };
  }

  /** 既存の同じIDを照合し、一括保存結果を安全に回復する。 */
  async function create(performanceId: string, input: NewPerformance) {
    requireValue(isId(performanceId), 'INVALID_PERFORMANCE_ID');
    const now = Date.now();
    const { person, grant } = await authority(now);
    const plan = planPerformanceCreation({ environmentId: context.environmentId, performanceId }, input, person.uid, grant, now);
    const directory = `performanceByUser/${person.uid}/${grant.revision}/${performanceId}`;
    const same = (value: PerformanceSummary | null) => value && value.createdBy === person.uid
      && value.name === plan.summary.name && value.venueName === plan.summary.venueName
      && value.performanceDate === plan.summary.performanceDate && value.venueTimeZone === plan.summary.venueTimeZone;
    const summary = { ...plan.summary, createdAt: serverTimestamp() };
    const updates: Record<string, unknown> = {
      [`performances/${performanceId}`]: { ...plan, summary },
      [directory]: summary,
    };
    if (grant.role === 'manager') updates[`performanceByUser/${grant.representativeUid}/1/${performanceId}`] = summary;
    let writeError: unknown;
    try {
      await update(ref(context.database, root), updates);
    } catch (cause) {
      writeError = cause;
    }

    const stored = await read(directory) as PerformanceSummary | null;
    if (writeError && !same(stored)) throw writeError;
    requireValue(stored && same(stored), 'PERFORMANCE_RESULT_MISMATCH');
    return { performanceId, ...stored };
  }

  /** 代表者だけが、確認済みの対象UIDに管理者権限を設定・解除する。 */
  async function setManager(uid: string, active: boolean) {
    const { person, grant } = await authority();
    requireValue(grant.role === 'representative' && validUid(uid) && uid !== person.uid
      && typeof active === 'boolean', 'REPRESENTATIVE_REQUIRED');
    requireRecentAuthentication(person.authenticatedAt, Date.now());
    const path = `administration/managers/${uid}`;
    const prior = await read(path);
    if (prior?.active === active) return;
    await update(ref(context.database, root), { [path]: { active, revision: (prior?.revision ?? 0) + 1 } });
  }

  return { list, create, setManager };
}
