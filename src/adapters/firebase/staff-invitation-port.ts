// スタッフ招待の発行・取消しと、ログインした本人による公演の割当を通常SDKで扱う。

import { get, increment, limitToFirst, orderByKey, query, ref, serverTimestamp, startAfter, update } from 'firebase/database';
import type { Database, QueryConstraint } from 'firebase/database';
import type { Scope } from '../../domain/seats/types.ts';
import { checkScope, isId, requireValue } from '../../domain/seats/validation.ts';
import { createOwnerDeviceToken, ownerDeviceLinkDigest } from '../../domain/authorization/device-registration.ts';
import { staffInvitationRecipientKey } from '../../domain/authorization/staff-invitation-recipient.ts';
import { authorizeOnline, RECENT_AUTH_WINDOW, validUid } from '../../domain/authorization/policy.ts';
import { TEMPORARY_PERMISSIONS } from '../../domain/authorization/types.ts';
import type { AuthorizationSnapshot, HumanIdentity, RoleGrant, TemporaryProfile } from '../../domain/authorization/types.ts';

export const STAFF_INVITATION_PAGE_SIZE = 30;

export interface StaffInvitationInput {
  email: string;
  role: 'receptionist' | 'temporary';
  purpose?: 'deputyCandidate' | 'deputyAppointment';
  appointmentStartsAt?: number;
  appointmentEndsAt?: number;
  startsAt: number;
  endsAt: number;
  expiresAt: number;
}

export interface StaffInvitationLink extends Omit<StaffInvitationInput, 'email'> {
  performanceId: string;
  inviteId: string;
  revision: number;
  issuedAt?: number;
  performanceName?: string;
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
  humanUid: string;
  roleRevision: number;
  participationId?: string;
  deputyAppointment?: { preparationId?: string };
}

interface InvitedDeputyAppointment {
  invitationId: string;
  invitationRevision: number;
  roleRevision: number;
  startsAt: number;
  endsAt: number;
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
  verify(): Promise<HumanIdentity & { email: string }>;
}

interface InvitationHead {
  inviteId?: string;
  revision: number;
  changedAt: number;
  count: number;
}

interface InvitationRecipient {
  inviteId: string;
  expiresAt: number;
  acceptedUid: string;
}

/** 同じ公演で、招待発行中と参加済みを判定する宛先索引を指す。 */
function recipientPath(performance: string, email: string) {
  return `${performance}/staffInvitationRecipients/${staffInvitationRecipientKey(email)}`;
}

/** この変更を一覧の版へ結び付ける。版と件数は別端末との並行変更にも対応する。 */
function invitationHeadUpdate(inviteId: string, countChange: -1 | 0 | 1) {
  return { inviteId, revision: increment(1), changedAt: serverTimestamp(), count: increment(countChange) };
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
  let performanceNameRead: Promise<string> | undefined;

  /** 公演作成時に固定した名前を、認可確認後の発行で共有する。 */
  function readPerformanceName(): Promise<string> {
    performanceNameRead ??= get(ref(context.database, `${environment}/${performance}/summary/name`)).then(snapshot => {
      const name: unknown = snapshot.val();
      requireValue(typeof name === 'string' && name.length > 0, 'INVITATION_PERFORMANCE_REQUIRED');
      return name;
    }).catch(cause => {
      performanceNameRead = undefined;
      throw cause;
    });
    return performanceNameRead;
  }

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
    const result = await readRows([orderByKey(), ...(after ? [startAfter(after)] : [])]);
    return result.filter(row => row.status === 'pending');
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
    let cleanupAttempted = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      const version = await head();
      const unmodified = cached?.head.revision === version.revision;
      const singleChange = cached && version.revision === cached.head.revision + 1 && isId(version.inviteId);
      const previous = unmodified || singleChange ? cached : undefined;
      const current = new Map(previous?.rows);
      let through = previous?.through;

      if (singleChange && version.inviteId) {
        const id = version.inviteId;
        if (current.size === cached?.head.count || (through && id <= through)) {
          const row = (await get(ref(context.database, `${environment}/${rows}/${id}`))).val() as StaffInvitationRow | null;
          measure('delta', row, Number(row !== null));
          if (row) current.set(id, row);
          else current.delete(id);
          if (current.size === version.count) through = [...current.keys()].sort().at(-1);
        }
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
      const sorted = [...current.keys()].sort().slice(0, limit);
      const pending = sorted.map((id) => current.get(id)!).filter(row => row.status === 'pending');
      const expired = pending.find(row => row.expiresAt <= serverNow
        && (!row.purpose || snapshot.role.role === 'owner'));
      if (expired && !cleanupAttempted && serverNow - snapshot.session.humanAuthTime <= RECENT_AUTH_WINDOW) {
        // 管理者の一覧操作につき1件だけ整理し、期限切れを探す全件取得や定期処理は追加しない。
        cleanupAttempted = true;
        if (await removePending(expired).then(() => true, () => false)) continue;
      }
      return { rows: pending.filter(row => row.expiresAt > serverNow),
        hasMore: version.count > sorted.length, serverNow, staffDeadline: snapshot.staffDeadline,
        canInviteCandidate: snapshot.role.role === 'owner' };
    }

    throw new Error('INVITATION_LIST_CHANGED');
  }

  /** 新しいリンクと管理用の行・照合先を同時保存し、平文は結果を返す間だけ保持する。 */
  async function issue(input: StaffInvitationInput, previous?: StaffInvitationRow) {
    const { snapshot, serverNow } = await manager(context);
    const email = input.email.trim().toLowerCase();
    requireValue(email.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(email), 'INVALID_INVITATION_EMAIL');
    requireValue(input.role === 'receptionist' || input.role === 'temporary', 'INVALID_INVITATION_ROLE');
    const appointment = input.purpose === 'deputyAppointment';
    requireValue(input.purpose === undefined || ((input.purpose === 'deputyCandidate' || appointment)
      && input.role === 'receptionist' && snapshot.role.role === 'owner'), 'INVALID_INVITATION_PURPOSE');
    requireValue([input.startsAt, input.endsAt, input.expiresAt].every(Number.isSafeInteger)
      && input.startsAt >= 0 && input.startsAt < input.endsAt
      && serverNow < input.expiresAt && input.expiresAt <= input.endsAt, 'INVALID_INVITATION_PERIOD');
    requireValue(input.endsAt <= snapshot.staffDeadline, 'INVITATION_STAFF_DEADLINE_EXCEEDED');
    if (appointment) {
      const { appointmentStartsAt, appointmentEndsAt } = input;
      requireValue(appointmentStartsAt !== undefined && appointmentEndsAt !== undefined
        && [appointmentStartsAt, appointmentEndsAt].every(Number.isSafeInteger)
        && appointmentStartsAt >= 0 && appointmentStartsAt < appointmentEndsAt
        && input.expiresAt <= appointmentEndsAt && appointmentEndsAt <= snapshot.staffDeadline,
      'INVALID_INVITATION_PERIOD');
    }
    requireValue(!previous || (isId(previous.inviteId) && previous.performanceId === context.scope.performanceId
      && previous.status !== 'accepted' && email === previous.email && input.purpose === previous.purpose),
    'INVALID_INVITATION_REISSUE');

    // 追加端末リンクと同じ乱数長・SHA-256方式を使い、保存先とURLの入口で用途を区別する。
    const { token, digest } = await createOwnerDeviceToken();
    const link: StaffInvitationLink = {
      performanceId: context.scope.performanceId,
      inviteId: previous?.inviteId ?? crypto.randomUUID(),
      revision: (previous?.revision ?? 0) + 1,
      role: input.role, startsAt: input.startsAt, endsAt: input.endsAt, expiresAt: input.expiresAt,
      ...(input.purpose && { purpose: input.purpose }),
    };
    const rowPath = `${rows}/${link.inviteId}`;
    const keyPath = `${performance}/staffInvitationKeys/${link.inviteId}`;
    const recipient = recipientPath(performance, email);
    const [oldDigest, existingRecipient, performanceName] = await Promise.all([
      previous ? activeDigest(keyPath) : undefined,
      readRecipient(email),
      appointment ? previous?.performanceName ?? readPerformanceName() : undefined,
    ]);
    const storedLink = appointment ? {
      ...link, startsAt: serverTimestamp(), issuedAt: serverTimestamp(), performanceName,
      appointmentStartsAt: input.appointmentStartsAt, appointmentEndsAt: input.appointmentEndsAt,
    } : link;

    try {
      await update(ref(context.database, environment), {
        [`staffInvitationLinks/${digest}`]: storedLink,
        [rowPath]: { ...storedLink, email, status: 'pending', issuedAt: serverTimestamp(), issuedBy: snapshot.role.humanUid,
          changedAt: serverTimestamp(), acceptedUid: '' },
        [keyPath]: digest,
        [recipient]: { inviteId: link.inviteId, expiresAt: link.expiresAt, acceptedUid: existingRecipient?.acceptedUid ?? '' },
        [headPath]: invitationHeadUpdate(link.inviteId, previous ? 0 : 1),
        ...(oldDigest ? { [`staffInvitationLinks/${oldDigest}`]: null } : {}),
      });
    } catch (error) {
      // 応答が不明なときは同じ照合先を確認する。新しい操作として再発行しない。
      const stored = await get(ref(context.database, `${environment}/${keyPath}`));
      if (stored.val() !== digest) {
        // 通常は追加読取りせず、競合した場合だけ対象宛先を1件照会して理由を知らせる。
        const existing = await readRecipient(email);
        requireValue(!existing || existing.inviteId === link.inviteId || existing.expiresAt <= serverNow,
          'STAFF_INVITATION_RECIPIENT_PENDING');
        requireValue(!existing?.acceptedUid || existing.expiresAt !== 0, 'STAFF_INVITATION_RECIPIENT_JOINED');
        throw error;
      }
    }

    return { token, inviteId: link.inviteId, revision: link.revision };
  }

  /** 管理者が選んだ発行行の現行の照合値を取得する。 */
  async function activeDigest(keyPath: string): Promise<string> {
    const digest: unknown = (await get(ref(context.database, `${environment}/${keyPath}`))).val();
    requireValue(typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest), 'INVITATION_NOT_AVAILABLE');
    return digest;
  }

  /** 操作対象の宛先の現在の索引だけを取得する。 */
  async function readRecipient(email: string): Promise<InvitationRecipient | null> {
    return (await get(ref(context.database, `${environment}/${recipientPath(performance, email)}`))).val();
  }

  /** 現在の版を取り消す。同時に変更された行はRulesが拒否する。 */
  async function removePending(row: StaffInvitationRow) {
    requireValue(row.performanceId === context.scope.performanceId && isId(row.inviteId)
      && row.status === 'pending', 'INVALID_INVITATION_CANCELLATION');
    const keyPath = `${performance}/staffInvitationKeys/${row.inviteId}`;
    const digest = await activeDigest(keyPath);
    const [snapshot, recipient] = await Promise.all([
      get(ref(context.database, `${environment}/${rows}/${row.inviteId}`)),
      readRecipient(row.email),
    ]);
    const current = snapshot.val() as StaffInvitationRow | null;
    requireValue(current?.revision === row.revision, 'INVITATION_NOT_AVAILABLE');
    await update(ref(context.database, environment), {
      [`${rows}/${row.inviteId}`]: null,
      [keyPath]: null,
      [`staffInvitationLinks/${digest}`]: null,
      ...(recipient?.inviteId === row.inviteId ? {
        [recipientPath(performance, row.email)]: recipient.acceptedUid ? { ...recipient, expiresAt: 0 } : null,
      } : {}),
      [headPath]: invitationHeadUpdate(row.inviteId, -1),
    });
  }

  /** 管理者の明示操作で、現在発行中のリンクを取り消す。 */
  async function cancel(row: StaffInvitationRow) {
    const { snapshot } = await manager(context);
    requireValue(!row.purpose || snapshot.role.role === 'owner', 'INVALID_INVITATION_PURPOSE');
    return removePending(row);
  }

  /** 任命の詳細を開いた対象スタッフについて、受理済みの招待だけを1件照会する。 */
  async function appointmentFor(humanUid: string): Promise<InvitedDeputyAppointment | null> {
    requireValue(validUid(humanUid), 'INVALID_INVITATION_RECIPIENT');
    const result = await get(ref(context.database, `${environment}/${performance}/invitedDeputyAppointments/${humanUid}`));
    return result.val() as InvitedDeputyAppointment | null;
  }

  /** 受理済みの未確定任命を取り消し、一般受付として参加した結果を保持する。 */
  async function cancelAppointment(humanUid: string, invitationId: string) {
    const { snapshot } = await manager(context);
    requireValue(snapshot.role.role === 'owner' && isId(invitationId), 'INVALID_INVITATION_CANCELLATION');
    const appointment = await appointmentFor(humanUid);
    requireValue(appointment?.invitationId === invitationId, 'INVITATION_NOT_AVAILABLE');
    try {
      await update(ref(context.database, `${environment}/${performance}`), { [`invitedDeputyAppointments/${humanUid}`]: null });
    } catch (cause) {
      // 結果が不明な場合だけ同じ対象を照会し、未確定の任命が残っていないことを確認する。
      if (await appointmentFor(humanUid).catch(() => { throw cause; })) throw cause;
    }
  }

  return { list, directory, issue, cancel, appointmentFor, cancelAppointment };
}

/** 担当公演の割当前から使える、本人専用の招待窓口を作る。 */
export function createStaffInvitationAcceptancePort(context: InviteeContext) {
  requireValue(isId(context.environmentId), 'INVALID_ENVIRONMENT_ID');
  const environment = `environments/${context.environmentId}`;

  /** 招待に使うスタッフ本人を、現在の認証情報から取得する。 */
  async function confirmedHuman() {
    const human = await context.verify();
    requireValue(human.provider === 'password', 'INVITATION_PASSWORD_IDENTITY_REQUIRED');
    return human;
  }

  /** リンクの照合先から、本人が受諾に必要とする項目だけ取得する。 */
  async function open(token: string): Promise<StaffInvitationLink | null> {
    await confirmedHuman();
    const digest = await ownerDeviceLinkDigest(token);
    return (await get(ref(context.database, `${environment}/staffInvitationLinks/${digest}`))).val();
  }

  /** 初回だけ表示名を案内するため、本人のスタッフ情報の有無を確認する。 */
  async function hasProfile(): Promise<boolean> {
    const human = await confirmedHuman();
    return (await get(ref(context.database, `${environment}/staffProfiles/${human.uid}`))).exists();
  }

  /** 端末状態を確認するときは、本人の最新の公演参加を単件で取得する。 */
  async function currentRole(performanceId: string): Promise<RoleGrant | null> {
    requireValue(isId(performanceId), 'INVALID_INVITATION_LINK');
    const human = await confirmedHuman();
    const role = (await get(ref(context.database, `${environment}/performances/${performanceId}/roles/${human.uid}`))).val() as RoleGrant | null;
    return role?.humanUid === human.uid ? role : null;
  }

  /** 本人の現行権限から、同じ操作が成立したことを復帰時に確認する。 */
  async function participation(performanceId: string, inviteId?: string): Promise<StaffInvitationReceipt | null> {
    requireValue(isId(performanceId) && (inviteId === undefined || isId(inviteId)), 'INVALID_INVITATION_LINK');
    const human = await confirmedHuman();
    const role = (await get(ref(context.database, `${environment}/performances/${performanceId}/roles/${human.uid}`))).val() as RoleGrant | null;
    if (!role?.active || role.humanUid !== human.uid) return null;
    const appointed = role.role === 'deputy' && isId(role.invitedDeputyInviteId);
    const recordedInviteId = role.participationId ?? (appointed ? role.invitedDeputyInviteId : role.lastOperationId);
    if (!isId(recordedInviteId) || (inviteId !== undefined && recordedInviteId !== inviteId)
      || (role.role !== 'receptionist' && role.role !== 'temporary' && !appointed && !role.participationId)) return null;
    const deputyAppointment = appointed && isId(role.lastOperationId) ? { preparationId: role.lastOperationId }
      : role.invitedDeputyInviteId === recordedInviteId ? {} : undefined;
    return { performanceId, inviteId: recordedInviteId, humanUid: human.uid, roleRevision: role.revision,
      ...(role.participationId && { participationId: role.participationId }), ...(deputyAppointment && { deputyAppointment }) };
  }

  /** 招待の消費、初回プロフィール、公演役割を同時に確定する。 */
  async function accept(token: string, link: StaffInvitationLink, displayName = ''): Promise<StaffInvitationReceipt> {
    const human = await confirmedHuman();
    requireValue(isId(link.performanceId) && isId(link.inviteId)
      && (link.role === 'receptionist' || link.role === 'temporary'), 'INVALID_INVITATION_LINK');
    const digest = await ownerDeviceLinkDigest(token);
    const performance = `performances/${link.performanceId}`;
    if (link.purpose === 'deputyAppointment') {
      // Firebaseの本人認証時刻は秒単位なので、既存の任命確認と同じ精度で照合する。
      requireValue(link.issuedAt !== undefined && human.authenticatedAt + 999 >= link.issuedAt
        && Date.now() - human.authenticatedAt <= RECENT_AUTH_WINDOW, 'INVITATION_RECENT_AUTH_REQUIRED');
    }
    const staffPath = `staffProfiles/${human.uid}`;
    const rolePath = `${performance}/roles/${human.uid}`;
    const [priorSnapshot, staffSnapshot] = await Promise.all([
      get(ref(context.database, `${environment}/${rolePath}`)),
      get(ref(context.database, `${environment}/${staffPath}`)),
    ]);
    const prior = priorSnapshot.val() as RoleGrant | null;
    const rejoining = prior?.participationState === 'removed';
    const role: RoleGrant = {
      environmentId: context.environmentId, performanceId: link.performanceId,
      humanUid: human.uid, role: link.role, active: true, revision: rejoining ? prior.revision + 1 : 1,
      ...(rejoining && { participationId: link.inviteId, participationState: 'active',
        participationRevision: (prior.participationRevision ?? 0) + 1 }),
      startsAt: link.startsAt, endsAt: link.endsAt, lastOperationId: link.inviteId,
      ...(link.purpose === 'deputyCandidate' && { candidateInviteId: link.inviteId }),
      ...(link.purpose === 'deputyAppointment' && { invitedDeputyInviteId: link.inviteId }),
    };
    const writes: Record<string, unknown> = {
      [`${performance}/staffInvitations/${link.inviteId}`]: null,
      [`${performance}/staffInvitationKeys/${link.inviteId}`]: null,
      [`staffInvitationLinks/${digest}`]: null,
      [recipientPath(performance, human.email)]: { inviteId: link.inviteId, expiresAt: 0, acceptedUid: human.uid },
      [`${performance}/staffInvitationHead`]: invitationHeadUpdate(link.inviteId, -1),
      [`${performance}/roles/${human.uid}`]: role,
    };
    if (link.purpose === 'deputyAppointment') {
      writes[`${performance}/invitedDeputyAppointments/${human.uid}`] = {
        invitationId: link.inviteId, invitationRevision: link.revision, roleRevision: role.revision,
        startsAt: link.appointmentStartsAt, endsAt: link.appointmentEndsAt, acceptedAt: serverTimestamp(),
      };
    }
    const existing = staffSnapshot.val() as { displayName: string } | null;
    const name = (existing?.displayName ?? (displayName || human.displayName || '')).trim();
    requireValue(name.length > 0 && name.length <= 80 && !/[\r\n]/.test(name), 'STAFF_DISPLAY_NAME_REQUIRED');
    role.displayName = name;
    if (!existing) {
      writes[staffPath] = { displayName: name, firstPerformanceId: link.performanceId, firstInvitationId: link.inviteId };
    }
    if (role.role === 'temporary') {
      const profile: TemporaryProfile = {
        schemaVersion: 1, humanUid: human.uid, roleVersion: role.revision, status: 'active',
        validFrom: role.startsAt, validUntil: role.endsAt,
        permissions: Object.fromEntries(TEMPORARY_PERMISSIONS.map((key) => [key, true])) as TemporaryProfile['permissions'],
      };
      writes[`${performance}/temporaryPermissionProfiles/${human.uid}/${role.revision}`] = profile;
    }

    try {
      await update(ref(context.database, environment), writes);
      return { performanceId: link.performanceId, inviteId: link.inviteId, humanUid: human.uid, roleRevision: role.revision,
        ...(role.participationId && { participationId: role.participationId }),
        ...(link.purpose === 'deputyAppointment' && { deputyAppointment: {} }) };
    } catch (error) {
      // 同時受諾や応答喪失は現行の本人権限だけを確認する。
      const result = await participation(link.performanceId, link.inviteId).catch(() => { throw error; });
      if (!result) throw error;
      return result;
    }
  }

  return { open, hasProfile, participation, currentRole, accept };
}
