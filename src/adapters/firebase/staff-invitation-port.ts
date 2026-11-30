// スタッフ招待の発行・取消しと、確認済み本人による公演の割当を通常SDKで扱う。

import { get, increment, limitToFirst, orderByChild, orderByKey, query, ref, serverTimestamp, startAfter, startAt, update } from 'firebase/database';
import type { Database, QueryConstraint } from 'firebase/database';
import type { Scope } from '../../domain/seats/types.ts';
import { checkScope, isId, requireValue } from '../../domain/seats/validation.ts';
import { createOwnerDeviceToken, ownerDeviceLinkDigest } from '../../domain/authorization/device-registration.ts';
import { authorizeOnline } from '../../domain/authorization/policy.ts';
import { TEMPORARY_PERMISSIONS } from '../../domain/authorization/types.ts';
import type { AuthorizationSnapshot, HumanIdentity, RoleGrant, TemporaryProfile } from '../../domain/authorization/types.ts';

export const STAFF_INVITATION_PAGE_SIZE = 30;

export interface StaffInvitationInput {
  email: string;
  role: 'receptionist' | 'temporary';
  startsAt: number;
  endsAt: number;
  expiresAt: number;
}

export interface StaffInvitationLink extends Omit<StaffInvitationInput, 'email'> {
  performanceId: string;
  inviteId: string;
  revision: number;
}

export interface StaffInvitationRow extends StaffInvitationLink {
  email: string;
  status: 'pending' | 'cancelled' | 'accepted';
  issuedAt: number;
  issuedBy: string;
  changedAt: number;
  acceptedUid: string;
}

export interface StaffInvitationReceipt {
  performanceId: string;
  inviteId: string;
  revision: number;
  humanUid: string;
  roleRevision: number;
  acceptedAt: number;
}

interface ManagerContext {
  scope: Scope;
  database: Database;
  fetchCurrent(): Promise<{ snapshot: AuthorizationSnapshot; serverNow: number }>;
  measure?(sample: { kind: 'head' | 'page' | 'delta'; records: number; jsonBytes: number }): void;
}

interface InviteeContext {
  environmentId: string;
  database: Database;
  verify(): Promise<HumanIdentity>;
}

interface InvitationHead {
  revision: number;
  changedAt: number;
  count: number;
}

/** この変更を一覧の版へ結び付ける。版と件数は別端末との並行変更にも対応する。 */
function invitationHeadUpdate(inviteId: string, newRow = false) {
  return { inviteId, revision: increment(1), changedAt: serverTimestamp(), count: increment(newRow ? 1 : 0) };
}

/** 招待URLを発行できる操作者が、対象公演で現在も有効かを毎回確認する。 */
async function manager(context: ManagerContext) {
  const { snapshot, serverNow } = await context.fetchCurrent();

  checkScope(snapshot, context.scope);
  authorizeOnline(snapshot, 'manageDevices', serverNow);
  requireValue(snapshot.role.role === 'owner' || snapshot.role.role === 'deputy', 'INVITATION_MANAGER_REQUIRED');
  return { snapshot, serverNow };
}

/** 管理者の発行・再発行・取消しと、1ページの招待一覧を提供する。 */
export function createStaffInvitationManagerPort(context: ManagerContext) {
  const environment = `environments/${context.scope.environmentId}`;
  const performance = `performances/${context.scope.performanceId}`;
  const rows = `${performance}/staffInvitations`;
  const headPath = `${performance}/staffInvitationHead`;
  let cached: { actor: string; head: InvitationHead; rows: Map<string, StaffInvitationRow>; through: string | undefined } | undefined;

  /** 招待内容や識別子を記録せず、一覧のSDK読取りと本文サイズだけを計測へ渡す。 */
  function measure(kind: 'head' | 'page' | 'delta', value: unknown, records: number) {
    if (context.measure) context.measure({ kind, records, jsonBytes: new TextEncoder().encode(JSON.stringify(value)).length });
  }

  /** 認可された取得条件で一覧の一部を読み、キーの順序を保持する。 */
  async function readRows(constraints: QueryConstraint[], kind: 'page' | 'delta' = 'page'): Promise<StaffInvitationRow[]> {
    const snapshot = await get(query(ref(context.database, `${environment}/${rows}`), ...constraints, limitToFirst(STAFF_INVITATION_PAGE_SIZE)));
    const result: StaffInvitationRow[] = [];

    snapshot.forEach((item) => { result.push(item.val() as StaffInvitationRow); });
    measure(kind, snapshot.val(), result.length);
    return result;
  }

  /** 公演内の現行一覧を、行ごとの追加取得なしで30件まで返す。 */
  async function list(after?: string): Promise<StaffInvitationRow[]> {
    requireValue(after === undefined || isId(after), 'INVALID_INVITATION_CURSOR');
    await manager(context);
    return readRows([orderByKey(), ...(after ? [startAfter(after)] : [])]);
  }

  /** 取得する本文の版を確認する。空の公演は版0として扱う。 */
  async function head(): Promise<InvitationHead> {
    const value = (await get(ref(context.database, `${environment}/${headPath}`))).val() as InvitationHead | null;
    measure('head', value, Number(value !== null));
    return value ?? { revision: 0, changedAt: 0, count: 0 };
  }

  /** 同じ版は本文を再取得せず、変更時は更新された行と未取得ページだけを読む。 */
  async function directory(limit = STAFF_INVITATION_PAGE_SIZE) {
    requireValue(Number.isSafeInteger(limit) && limit > 0, 'INVALID_INVITATION_LIST_LIMIT');
    const { snapshot, serverNow } = await manager(context);
    const actor = [snapshot.role.humanUid, snapshot.role.revision, snapshot.deviceAuthUid, snapshot.device.storageEpoch].join(':');
    if (cached?.actor !== actor) cached = undefined;

    for (let attempt = 0; attempt < 3; attempt++) {
      const version = await head();
      const unmodified = cached?.head.revision === version.revision;
      const current = new Map(cached?.rows);
      let through = cached?.through;

      if (cached && !unmodified) {
        // 同じ時刻の別更新を取りこぼさないよう、前回の最終時刻を含めて取得する。
        const complete = cached.rows.size === cached.head.count;
        let tail: StaffInvitationRow | undefined;
        do {
          const cursor = tail ? startAfter(tail.changedAt, tail.inviteId) : startAt(cached.head.changedAt);
          const changed = await readRows([orderByChild('changedAt'), cursor], 'delta');
          for (const row of changed) {
            if (complete || (through && row.inviteId <= through)) current.set(row.inviteId, row);
          }
          if (changed.length < STAFF_INVITATION_PAGE_SIZE) break;
          tail = changed.at(-1);
        } while (tail && tail.changedAt <= version.changedAt);
        if (complete) through = [...current.keys()].sort().at(-1);
      }

      let fetched = false;
      while (current.size < Math.min(limit, version.count)) {
        const next = await readRows([orderByKey(), ...(through ? [startAfter(through)] : [])]);
        fetched = true;
        for (const row of next) current.set(row.inviteId, row);
        if (next.length < STAFF_INVITATION_PAGE_SIZE) break;
        through = next.at(-1)?.inviteId;
      }
      if (current.size === version.count) through = [...current.keys()].sort().at(-1);

      // 取得途中で版が変わった本文は採用しない。認可の照合は省略しない。
      if ((fetched || !unmodified && cached) && (await head()).revision !== version.revision) continue;
      requireValue(current.size >= Math.min(limit, version.count), 'INVITATION_LIST_INCOMPLETE');
      cached = { actor, head: version, rows: current, through };
      const sorted = [...current.keys()].sort().slice(0, limit).map((id) => current.get(id)!);
      return { rows: sorted, hasMore: version.count > sorted.length, serverNow, staffDeadline: snapshot.staffDeadline };
    }

    throw new Error('INVITATION_LIST_CHANGED');
  }

  /** 新しいリンクと管理用の行・照合先を同時保存し、平文は結果を返す間だけ保持する。 */
  async function issue(input: StaffInvitationInput, previous?: StaffInvitationRow) {
    const { snapshot, serverNow } = await manager(context);
    const email = input.email.trim().toLowerCase();
    requireValue(email.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(email), 'INVALID_INVITATION_EMAIL');
    requireValue(input.role === 'receptionist' || input.role === 'temporary', 'INVALID_INVITATION_ROLE');
    requireValue([input.startsAt, input.endsAt, input.expiresAt].every(Number.isSafeInteger)
      && input.startsAt >= 0 && input.startsAt < input.endsAt
      && serverNow < input.expiresAt && input.expiresAt <= input.endsAt, 'INVALID_INVITATION_PERIOD');
    requireValue(input.endsAt <= snapshot.staffDeadline, 'INVITATION_STAFF_DEADLINE_EXCEEDED');
    requireValue(!previous || (isId(previous.inviteId) && previous.performanceId === context.scope.performanceId
      && previous.status !== 'accepted'), 'INVALID_INVITATION_REISSUE');

    // 追加端末リンクと同じ乱数長・SHA-256方式を使い、保存先とURLの入口で用途を区別する。
    const { token, digest } = await createOwnerDeviceToken();
    const link: StaffInvitationLink = {
      performanceId: context.scope.performanceId,
      inviteId: previous?.inviteId ?? crypto.randomUUID(),
      revision: (previous?.revision ?? 0) + 1,
      role: input.role, startsAt: input.startsAt, endsAt: input.endsAt, expiresAt: input.expiresAt,
    };
    const rowPath = `${rows}/${link.inviteId}`;
    const keyPath = `${performance}/staffInvitationKeys/${link.inviteId}`;

    try {
      await update(ref(context.database, environment), {
        [`staffInvitationLinks/${digest}`]: link,
        [rowPath]: { ...link, email, status: 'pending', issuedAt: serverTimestamp(), issuedBy: snapshot.role.humanUid,
          changedAt: serverTimestamp(), acceptedUid: '' },
        [keyPath]: digest,
        [headPath]: invitationHeadUpdate(link.inviteId, !previous),
      });
    } catch (error) {
      // 応答が不明なときは同じ照合先を確認する。新しい操作として再発行しない。
      const stored = await get(ref(context.database, `${environment}/${keyPath}`));
      if (stored.val() !== digest) throw error;
    }

    return { token, inviteId: link.inviteId, revision: link.revision };
  }

  /** 現在行を使って招待を取り消す。同時に変更された行はRulesが拒否する。 */
  async function cancel(row: StaffInvitationRow) {
    requireValue(row.performanceId === context.scope.performanceId && isId(row.inviteId)
      && row.status === 'pending', 'INVALID_INVITATION_CANCELLATION');
    await manager(context);
    await update(ref(context.database, environment), {
      [`${rows}/${row.inviteId}`]: { ...row, status: 'cancelled', changedAt: serverTimestamp() },
      [headPath]: invitationHeadUpdate(row.inviteId),
    });
  }

  return { list, directory, issue, cancel };
}

/** 担当公演の割当前から使える、確認済み本人専用の招待窓口を作る。 */
export function createStaffInvitationAcceptancePort(context: InviteeContext) {
  requireValue(isId(context.environmentId), 'INVALID_ENVIRONMENT_ID');
  const environment = `environments/${context.environmentId}`;

  /** 招待を処理できる確認済みの本人を、現在の認証情報から取得する。 */
  async function confirmedHuman() {
    const human = await context.verify();
    requireValue(human.emailVerified && human.provider === 'password', 'INVITATION_EMAIL_VERIFICATION_REQUIRED');
    return human;
  }

  /** リンクの照合先から、本人が受諾に必要とする項目だけ取得する。 */
  async function open(token: string): Promise<StaffInvitationLink | null> {
    await confirmedHuman();
    const digest = await ownerDeviceLinkDigest(token);
    return (await get(ref(context.database, `${environment}/staffInvitationLinks/${digest}`))).val();
  }

  /** 同じリンクで既に成功した受諾の結果を、元の本人だけが取得する。 */
  async function receipt(token: string): Promise<StaffInvitationReceipt | null> {
    await confirmedHuman();
    const digest = await ownerDeviceLinkDigest(token);
    return (await get(ref(context.database, `${environment}/staffInvitationReceipts/${digest}`))).val();
  }

  /** 確認済みの招待と役割・受諾結果を同時に更新し、同じ本人の確定結果を返す。 */
  async function accept(token: string, link: StaffInvitationLink): Promise<StaffInvitationReceipt> {
    const human = await confirmedHuman();
    requireValue(isId(link.performanceId) && isId(link.inviteId)
      && (link.role === 'receptionist' || link.role === 'temporary'), 'INVALID_INVITATION_LINK');
    const digest = await ownerDeviceLinkDigest(token);
    const performance = `performances/${link.performanceId}`;
    const resultPath = `staffInvitationReceipts/${digest}`;
    const role: RoleGrant = {
      environmentId: context.environmentId, performanceId: link.performanceId,
      humanUid: human.uid, role: link.role, active: true, revision: 1,
      startsAt: link.startsAt, endsAt: link.endsAt, lastOperationId: link.inviteId,
    };
    const writes: Record<string, unknown> = {
      [`${performance}/staffInvitations/${link.inviteId}/status`]: 'accepted',
      [`${performance}/staffInvitations/${link.inviteId}/acceptedUid`]: human.uid,
      [`${performance}/staffInvitations/${link.inviteId}/changedAt`]: serverTimestamp(),
      [`${performance}/staffInvitationHead`]: invitationHeadUpdate(link.inviteId),
      [`${performance}/roles/${human.uid}`]: role,
      [resultPath]: {
        performanceId: link.performanceId, inviteId: link.inviteId, revision: link.revision,
        humanUid: human.uid, roleRevision: role.revision, acceptedAt: serverTimestamp(),
      },
    };
    if (role.role === 'temporary') {
      const profile: TemporaryProfile = {
        schemaVersion: 1, humanUid: human.uid, roleVersion: role.revision, status: 'active',
        validFrom: role.startsAt, validUntil: role.endsAt,
        permissions: Object.fromEntries(TEMPORARY_PERMISSIONS.map((key) => [key, true])) as TemporaryProfile['permissions'],
      };
      writes[`${performance}/temporaryPermissionProfiles/${human.uid}/${role.revision}`] = profile;
    }

    let writeError: unknown;
    try {
      await update(ref(context.database, environment), writes);
    } catch (error) {
      // 別の端末で先に受諾した場合や応答が途切れた場合も、同じ結果だけを照会する。
      writeError = error;
    }

    const result = await get(ref(context.database, `${environment}/${resultPath}`))
      .then((snapshot) => snapshot.val() as StaffInvitationReceipt | null)
      .catch((error) => { throw writeError ?? error; });
    if (!result && writeError) throw writeError;
    requireValue(result?.humanUid === human.uid && result.inviteId === link.inviteId
      && result.performanceId === link.performanceId && result.revision === link.revision
      && result.roleRevision === role.revision && Number.isSafeInteger(result.acceptedAt), 'INVITATION_RESULT_MISMATCH');
    return result;
  }

  return { open, receipt, accept };
}
