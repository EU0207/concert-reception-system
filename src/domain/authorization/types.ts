// 本人・端末・役割の認可契約。トークン本体やパスワードは保持しない。

import type { Scope } from '../seats/types.ts';

// # 型定義と操作名

export type StaffRole = 'owner' | 'deputy' | 'temporary' | 'receptionist';
export type StaffParticipationState = 'active' | 'suspended' | 'removed';
export type StaffParticipationAction = 'suspend' | 'resume' | 'remove';
export type HumanProvider = 'google.com' | 'password';
export type PerformanceState = 'preparing' | 'operating' | 'stopped' | 'ended' | 'closed';

/** オンラインはSDK、オフラインは検証済みの準備結果から本人の確認値を得る。 */
export interface HumanIdentity {
  uid: string;
  emailVerified: boolean;
  provider: HumanProvider;
  displayName?: string;
  /** 本人がログイン・再認証した時刻。トークン更新時刻とは異なる。単位はミリ秒。 */
  authenticatedAt: number;
}

/** サーバーが保持する現在の役割。revisionが設計上の役割版に相当する。 */
export interface RoleGrant extends Scope {
  humanUid: string;
  /** 公演内のスタッフ表示に使う。本人の識別にはUIDを使う。 */
  displayName?: string;
  /** 代理管理者候補として参加したときに使用した招待のID。 */
  candidateInviteId?: string;
  /** 任命を含む招待から参加した場合に、参加後の導線を復元するID。 */
  invitedDeputyInviteId?: string;
  /** 初回参加の既存データでは省略し、再参加から招待IDを記録する。 */
  participationId?: string;
  participationState?: StaffParticipationState;
  participationRevision?: number;
  participationOperationId?: string;
  role: StaffRole;
  /** 新規公演の初期管理権限を、環境の現在割当と照合する。 */
  environmentRole?: 'representative' | 'manager';
  environmentRoleRevision?: number;
  active: boolean;
  /** 役割と臨時権限に共通する版。変更前に読んだ版との照合に使う。 */
  revision: number;
  startsAt: number;
  endsAt: number;
  /** 変更結果と監査を一体確定した操作。初期割当では未設定。 */
  lastOperationId?: string;
}

/** 準備済みの役割は、検証済みの端末準備結果から確定する。 */
export interface DeviceGrant extends Scope {
  schemaVersion: 2;
  deviceUid: string;
  humanUid: string;
  active: boolean;
  approved: boolean;
  retired: boolean;
  participationId?: string;
  /** 端末登録時に固定する保存領域の識別子。旧記録との混同を防ぐ。 */
  storageEpoch: string;
  preparedRole: StaffRole | null;
  /** この端末で準備を終えた役割版。0は未準備を表す。 */
  preparedRoleRevision: number;
  revision?: number;
  lastOperationId?: string;
}

/** 本人Authだけが発行・失効する、端末別の期限付き証跡。 */
export interface PersonSession extends Scope {
  schemaVersion: 2;
  deviceUid: string;
  humanUid: string;
  active: boolean;
  emailVerified: boolean;
  authProvider: HumanProvider;
  roleRevision: number;
  revision: number;
  issuedAt: number;
  expiresAt: number;
  humanAuthTime: number;
}

/** DD-98で固定された9項目。未知のキーは許可項目に加えない。 */
export const TEMPORARY_PERMISSIONS = [
  'exceptionManage',
  'manualReception',
  'arrivalCorrection',
  'seatDisplayNameEdit',
  'receptionConflictResolve',
  'rereadManagementMemo',
  'dayManagementRead',
  'staffNoticeManage',
  'dayAuditRead',
] as const;

export type TemporaryPermission = (typeof TEMPORARY_PERMISSIONS)[number];

export interface TemporaryProfile {
  schemaVersion: 1;
  humanUid: string;
  roleVersion: number;
  status: 'active' | 'revoked';
  validFrom: number;
  validUntil: number;
  permissions: Record<TemporaryPermission, boolean>;
}

export const COMMON_OPERATIONS = [
  'qrReception',
  'receptionRead',
  'ownResultRead',
  'exceptionRead',
  'exceptionPropose',
  'exceptionStatusUpdate',
  'ownRereadMemo',
  'staffNoticeRead',
  'ownNoticeAcknowledge',
] as const;

export const MANAGEMENT_OPERATIONS = [
  'editSeatLayout',
  'editAssignments',
  'manageCustomers',
  'manageTickets',
  'exportManagement',
  'manageCustomFields',
  'controlReception',
  'closePerformance',
  'manageRoles',
  'manageTemporaryPermissions',
  'manageDevices',
  'backupRestore',
  'authAuditRead',
  'quarantineDecide',
  'correctClosedActuals',
  'handoverOwner',
] as const;

export type AuthorizedOperation =
  | (typeof COMMON_OPERATIONS)[number]
  | TemporaryPermission
  | (typeof MANAGEMENT_OPERATIONS)[number];

/** 要求本文の自己申告ではなく、保存層が現在値を取得して組み立てる。 */
export interface AuthorizationSnapshot extends Scope {
  deviceAuthUid: string;
  role: RoleGrant;
  device: DeviceGrant;
  session: PersonSession;
  state: PerformanceState;
  staffDeadline: number;
  temporaryProfile?: TemporaryProfile;
}

/** オフライン準備が完了した端末だけに保存する許可。 */
export interface OfflinePermission extends Scope {
  deviceUid: string;
  humanUid: string;
  storageEpoch: string;
  roleRevision: number;
  issuedAt: number;
  expiresAt: number;
  appVersion: string;
  dataRevision: number;
}
