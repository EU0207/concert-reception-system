// Firebaseの現在認可を取得・監視する。本人証跡と役割・端末管理の保存窓口を提供する。

import {
  connectDatabaseEmulator,
  get,
  getDatabase,
  onValue,
  ref,
  serverTimestamp,
  set,
  update,
} from 'firebase/database';
import type { Database } from 'firebase/database';
import { initializeAppCheck, getToken, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import type { AppCheck } from 'firebase/app-check';
import { onIdTokenChanged } from 'firebase/auth';
import type { Scope } from '../../domain/seats/types.ts';
import { checkScope, isId, nonnegative, positive, requireValue, text } from '../../domain/seats/validation.ts';
import { authorizeOnline, createPersonSession, requireRecentAuthentication, validUid } from '../../domain/authorization/policy.ts';
import type { ReceptionPreparationBasis } from '../../domain/authorization/reception-control.ts';
import { planReceptionControl } from '../../domain/authorization/reception-control.ts';
import { ownerDeviceLinkDigest } from '../../domain/authorization/device-registration.ts';
import { validatePerformanceCalendar } from '../../domain/authorization/performance-calendar.ts';
import type { PerformanceCalendar } from '../../domain/authorization/performance-calendar.ts';
import { createVenueImagePort } from './venue-image-port.ts';
import { createSharedSeatPort } from './shared-seat-port.ts';
import type {
  AuthorizationSnapshot,
  DeviceGrant,
  HumanIdentity,
  PersonSession,
  RoleGrant,
  TemporaryProfile,
} from '../../domain/authorization/types.ts';
import type { AuthorizationPort } from '../../security/authorization-controller.ts';
import type { FirebasePrincipals } from './principals.ts';
import { selectPerformanceDevicePrincipals } from './principals.ts';
import { ensureDeviceIdentity, readHumanIdentity } from './principals.ts';
import { createRoleManagementPort } from './role-management-port.ts';
import { createOwnerHandoverPort } from './owner-handover-port.ts';
import { createDeviceManagementPort } from './device-management-port.ts';
import { createStaffParticipationPort } from './staff-participation-port.ts';
import { createDeviceReenrollmentPort } from './device-reenrollment-port.ts';
import { createDeviceRegistrationPort } from './device-registration-port.ts';
import { createOwnerDeviceLinkPort } from './owner-device-link-port.ts';
import { createStaffInvitationAcceptancePort, createStaffInvitationManagerPort } from './staff-invitation-port.ts';
import { createEnvironmentPerformancePort } from './environment-performance-port.ts';
import { prepareRoleDeviceData, readRolePreparationManifest, rolePreparationHash } from '../../storage/role-device-preparation.ts';
import type { RolePreparationManifest } from '../../storage/role-device-preparation.ts';
import { ensureDeviceKey } from '../../storage/device-vault.ts';

interface UnpublishedDeputyAppointment {
  invitationId: string;
  invitationRevision: number;
  roleRevision: number;
  startsAt: number;
  endsAt: number;
}

interface DeputyActivationResult extends Scope {
  preparationId: string;
  appointmentId: string;
  invitationRevision: number;
  humanUid: string;
  deviceUid: string;
  storageEpoch: string;
  roleRevision: number;
  calendarRevision: number;
}

interface ConnectionOptions {
  appCheckSiteKey?: string;
  /** エミュレーター接続はdemo-プロジェクトの評価環境でだけ呼ぶ。 */
  emulatorDatabasePort?: number;
}

interface ReceptionStopResult extends Scope {
  operationId: string;
  humanUid: string;
  deviceUid: string;
  previousState: 'operating';
  state: 'stopped';
  controlRevision: number;
  firstReceptionStartedAt: number;
  occurredAt: number;
}

interface PerformanceVenue extends Scope {
  revision: number;
  name: string;
  address: string;
  updatedAt: number;
  sourcePerformanceId?: string;
  sourceRevision?: number;
}

const appChecks = new Map<string, { siteKey: string; instance: AppCheck }>();
const emulatorConnections = new WeakMap<Database, number>();

/** ローカルAuthと組になるdemo用DBのポートを検査する。 */
function validateEmulator(principals: FirebasePrincipals, port: number) {
  requireValue(principals.humanApp.options.projectId?.startsWith('demo-')
    && principals.humanAuth.emulatorConfig?.host === '127.0.0.1'
    && principals.deviceAuth.emulatorConfig?.host === '127.0.0.1'
    && Number.isSafeInteger(port) && port >= 1024 && port <= 65535, 'INVALID_EMULATOR_CONFIGURATION');
}

/** 同じdemo用DBを異なるポートに切り替えないよう接続を設定する。 */
function connectLocalDatabase(database: Database, port: number) {
  const previous = emulatorConnections.get(database);
  if (previous === undefined) {
    connectDatabaseEmulator(database, '127.0.0.1', port);
    emulatorConnections.set(database, port);
    return;
  }

  requireValue(previous === port, 'FIREBASE_CONNECTION_MODE_MISMATCH');
}

/** 指定したFirebase AppのApp Checkを初期化・再利用する。 */
function appCheckFor(app: FirebasePrincipals['humanApp'], siteKey: string): AppCheck {
  const prior = appChecks.get(app.name);

  if (prior) {
    requireValue(prior.siteKey === siteKey, 'APP_CHECK_CONFIGURATION_MISMATCH');

    return prior.instance;
  }

  const instance = initializeAppCheck(app, {
    provider: new ReCaptchaEnterpriseProvider(siteKey),
    isTokenAutoRefreshEnabled: true,
  });

  appChecks.set(app.name, { siteKey, instance });

  return instance;
}

/** 初回登録の送信時に、RTDBの現在時刻で有効な招待1件だけを確認する。 */
export async function verifyStaffInvitationForRegistration(
  principals: FirebasePrincipals,
  environmentId: string,
  options: ConnectionOptions,
  token: string,
) {
  requireValue(isId(environmentId) && principals.humanApp.name === `concert:${environmentId}:human`, 'FIREBASE_ENVIRONMENT_MISMATCH');
  const digest = await ownerDeviceLinkDigest(token);
  const databaseUrl = new URL(principals.humanApp.options.databaseURL!);
  const headers = new Headers();
  const port = options.emulatorDatabasePort;
  if (port !== undefined) {
    validateEmulator(principals, port);
    const namespace = databaseUrl.hostname.split('.')[0];
    databaseUrl.href = `http://127.0.0.1:${port}/?ns=${namespace}`;
  } else {
    requireValue(!principals.humanAuth.emulatorConfig, 'FIREBASE_CONNECTION_MODE_MISMATCH');
    const key = options.appCheckSiteKey;
    requireValue(key, 'APP_CHECK_REQUIRED');
    const appCheck = await getToken(appCheckFor(principals.humanApp, key));
    headers.set('X-Firebase-AppCheck', appCheck.token);
  }
  databaseUrl.pathname = `/environments/${environmentId}/staffInvitationLinks/${digest}/expiresAt.json`;

  // SDKのキャッシュで登録を許可しないよう、送信ごとにサーバーへ照会する。
  const response = await fetch(databaseUrl, { headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (response.status === 401 || response.status === 403) throw Error('INVITATION_NOT_AVAILABLE');
  requireValue(response.ok, 'INVITATION_CHECK_FAILED');
  requireValue(Number.isSafeInteger(await response.json()), 'INVITATION_NOT_AVAILABLE');
}

/** 公演の割当前に、ログインしたスタッフが使用できる招待の入口を開く。 */
export async function createFirebaseInvitationAcceptance(
  principals: FirebasePrincipals,
  environmentId: string,
  options: ConnectionOptions,
) {
  requireValue(isId(environmentId) && principals.humanApp.name === `concert:${environmentId}:human`, 'FIREBASE_ENVIRONMENT_MISMATCH');

  /** 招待の確認・受諾の直前に、現在の本人とApp Checkを確認する。 */
  async function verify() {
    const human = await readHumanIdentity(principals);
    requireValue(human.provider === 'password', 'INVITATION_PASSWORD_IDENTITY_REQUIRED');
    if (options.emulatorDatabasePort === undefined) {
      const key = options.appCheckSiteKey;
      requireValue(key, 'APP_CHECK_REQUIRED');
      await getToken(appCheckFor(principals.humanApp, key));
    }

    const account = principals.humanAuth.currentUser;
    requireValue(account?.uid === human.uid && account.email, 'INVITATION_PASSWORD_IDENTITY_REQUIRED');
    return { ...human, email: account.email };
  }

  const port = options.emulatorDatabasePort;
  if (port !== undefined) validateEmulator(principals, port);
  else requireValue(!principals.humanAuth.emulatorConfig, 'FIREBASE_CONNECTION_MODE_MISMATCH');
  await verify();
  const database = getDatabase(principals.humanApp);
  if (port !== undefined) connectLocalDatabase(database, port);

  return createStaffInvitationAcceptancePort({ environmentId, database, verify });
}

/** 公演を選ぶ前に、現在の環境で管理者本人の公演作成窓口を開く。 */
export async function createFirebasePerformanceDirectory(
  principals: FirebasePrincipals, environmentId: string, options: ConnectionOptions,
) {
  requireValue(isId(environmentId) && principals.humanApp.name === `concert:${environmentId}:human`, 'FIREBASE_ENVIRONMENT_MISMATCH');
  let appCheck: AppCheck | undefined;
  if (options.emulatorDatabasePort !== undefined) {
    validateEmulator(principals, options.emulatorDatabasePort);
  } else {
    requireValue(!principals.humanAuth.emulatorConfig && options.appCheckSiteKey, 'APP_CHECK_REQUIRED');
    appCheck = appCheckFor(principals.humanApp, options.appCheckSiteKey);
  }
  const database = getDatabase(principals.humanApp);
  if (options.emulatorDatabasePort !== undefined) connectLocalDatabase(database, options.emulatorDatabasePort);
  return createEnvironmentPerformancePort({
    database, environmentId,

    /** 本人の資格とApp Checkを、現在の環境で検査する。 */
    async verify() {
      const person = await readHumanIdentity(principals);
      if (appCheck) await getToken(appCheck);
      return person;
    },
  });
}

/** 本人・端末用の接続と、現在認可・本人証跡の操作窓口を作る。 */
export async function createAuthorizationPort(
  principals: FirebasePrincipals,
  scope: Scope,
  options: ConnectionOptions,
): Promise<
  AuthorizationPort & {
    initializePerformanceControl(): Promise<void>;
    initializePerformanceBusiness(expectedControlRevision: number): Promise<void>;
    readReceptionPreparationBasis(): Promise<ReceptionPreparationBasis>;
    prepareUnpublishedDeputyDevice(preparationId: string): Promise<RolePreparationManifest>;
    activateUnpublishedInvitedDeputy(preparationId: string): Promise<DeputyActivationResult>;
    ensureInvitedDeputySession(): Promise<void>;
    confirmReceptionPreparation(basis: ReceptionPreparationBasis): Promise<void>;
    stopReception(expectedControlRevision: number, operationId: string): Promise<void>;
    readReceptionStopResult(operationId: string): Promise<ReceptionStopResult | null>;
    readPerformanceVenue(performanceId: string): Promise<PerformanceVenue | null>;
    savePerformanceVenue(expectedRevision: number, name: string, address: string): Promise<void>;
    copyPerformanceVenue(source: PerformanceVenue): Promise<void>;
    issueSession(expiresAt: number): Promise<PersonSession>;
    revokeSession(): Promise<void>;
    dispose(): void;
    roles: ReturnType<typeof createRoleManagementPort>;
    ownerHandover: ReturnType<typeof createOwnerHandoverPort>;
    devices: ReturnType<typeof createDeviceManagementPort>;
    deviceReenrollment: ReturnType<typeof createDeviceReenrollmentPort>;
    registration: ReturnType<typeof createDeviceRegistrationPort>;
    ownerDeviceLinks: ReturnType<typeof createOwnerDeviceLinkPort>;
    staffParticipation: ReturnType<typeof createStaffParticipationPort>;
    staffInvitations: ReturnType<typeof createStaffInvitationManagerPort>;
    images: ReturnType<typeof createVenueImagePort>;
    sharedSeats: ReturnType<typeof createSharedSeatPort>;
  }
> {
  requireValue(
    isId(scope.environmentId) && isId(scope.performanceId),
    'INVALID_AUTHORIZATION_SCOPE',
  );
  requireValue(
    principals.humanApp.name === `concert:${scope.environmentId}:human` &&
      (principals.deviceApp.name === `concert:${scope.environmentId}:device`
        || (principals.reenrollment?.performanceId === scope.performanceId &&
          principals.deviceApp.name === `concert:${scope.environmentId}:device:${scope.performanceId}:${principals.reenrollment.permitId}`)),
    'FIREBASE_ENVIRONMENT_MISMATCH',
  );

  let identity: HumanIdentity | null = await readHumanIdentity(principals);
  principals = selectPerformanceDevicePrincipals(principals, scope.performanceId);

  requireValue(identity.provider === 'password' || identity.emailVerified, 'VERIFIED_HUMAN_REQUIRED');

  await principals.deviceAuth.authStateReady();
  requireValue(!principals.reenrollment || principals.deviceAuth.currentUser, 'REENROLLMENT_DEVICE_IDENTITY_MISSING');
  const deviceUid = await ensureDeviceIdentity(principals);
  const emulator = options.emulatorDatabasePort !== undefined;
  let checks: AppCheck[] = [];

  if (emulator) {
    validateEmulator(principals, options.emulatorDatabasePort!);
  } else {
    requireValue(
      typeof options.appCheckSiteKey === 'string' && options.appCheckSiteKey.length > 0,
      'APP_CHECK_REQUIRED',
    );
    checks = [
      appCheckFor(principals.humanApp, options.appCheckSiteKey),
      appCheckFor(principals.deviceApp, options.appCheckSiteKey),
    ];
  }

  const humanDatabase = getDatabase(principals.humanApp),
    deviceDatabase = getDatabase(principals.deviceApp);

  if (emulator) {
    connectLocalDatabase(humanDatabase, options.emulatorDatabasePort!);
    connectLocalDatabase(deviceDatabase, options.emulatorDatabasePort!);
  }

  const root = `environments/${scope.environmentId}/performances/${scope.performanceId}`;
  const listeners = new Set<(reason?: 'authorization' | 'network' | 'identity') => void>();
  const disposers: (() => void)[] = [];
  let disposed = false;

  /** 認可の再確認が必要になった理由を、登録した処理へ通知する。 */
  const invalidate = (reason: 'authorization' | 'network' | 'identity' = 'authorization') => {
    for (const listener of listeners) listener(reason);
  };

  /** 台帳の現在値を購読し、初回値の一致と以後の変更を監視する。 */
  const watch = (database: Database, path: string, expectedInitial?: unknown) => {
    let initial = true;
    let finishInitial!: () => void;
    const state = {
      value: undefined as unknown,
      error: undefined as unknown,
      ready: new Promise<void>((resolve) => {
        finishInitial = resolve;
      }),
    };

    disposers.push(
      onValue(
        ref(database, path),
        (value) => {
          state.value = value.val();

          if (initial) {
            initial = false;
            finishInitial();

            if (
              expectedInitial !== undefined &&
              JSON.stringify(value.val()) !== JSON.stringify(expectedInitial)
            )
              invalidate();

            return;
          }

          invalidate();
        },
        (error) => {
          state.error = error;
          finishInitial();
          invalidate();
        },
      ),
    );

    return state;
  };

  /** 本人・端末の認証資格の変更を監視する。 */
  const watchAuth = (auth: FirebasePrincipals['humanAuth']) => {
    let initial = true;

    disposers.push(
      onIdTokenChanged(auth, () => {
        if (initial) {
          initial = false;

          return;
        }

        identity = null;
        invalidate('identity');
      }),
    );
  };

  watchAuth(principals.humanAuth);
  watchAuth(principals.deviceAuth);

  const metadataWatches = [
    watch(humanDatabase, `${root}/roles/${identity.uid}`),
    watch(deviceDatabase, `${root}/devices/${deviceUid}`),
    watch(deviceDatabase, `${root}/sessions/${deviceUid}`),
  ];
  let connectedOnce = false;
  let markFirstConnection!: () => void;
  const firstConnection = new Promise<void>((resolve) => { markFirstConnection = resolve; });

  disposers.push(
    onValue(ref(deviceDatabase, '.info/connected'), (value) => {
      if (value.val() === true) {
        connectedOnce = true;
        markFirstConnection();
      }
      else if (connectedOnce) invalidate('network');
    }),
  );

  /** 画面を開き直した直後は、既存の監視が最初の接続を通知するまで短時間だけ待つ。 */
  async function waitForFirstConnection(): Promise<void> {
    if (connectedOnce) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([firstConnection, new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); })]);
      requireValue(connectedOnce && !disposed, 'NETWORK_RECONFIRMATION_REQUIRED');
    } finally {
      clearTimeout(timer);
    }
  }

  let controlWatched = false;

  /** App Checkと本人・端末の資格を確認し、本人の確認値を返す。 */
  const verified = async () => {
    requireValue(!disposed, 'AUTHORIZATION_PORT_DISPOSED');
    // 本人確認が失敗した後に、前回の成功値で操作を続けないよう先に無効にする。
    identity = null;
    identity = await readHumanIdentity(principals);
    requireValue(
      (identity.provider === 'password' || identity.emailVerified) && principals.deviceAuth.currentUser?.uid === deviceUid,
      'CURRENT_IDENTITY_MISMATCH',
    );

    for (const check of checks) await getToken(check, false);

    return identity;
  };

  /** 指定したDBの公演内パスから現在値を取得する。 */
  const read = async (database: Database, path: string) =>
    (await get(ref(database, `${root}/${path}`))).val() as unknown;

  /** 接続状態と時刻差を確認し、サーバー時刻の推定値を返す。 */
  const serverNow = async () => {
    const connected = await new Promise<unknown>((resolve, reject) => {
      onValue(ref(deviceDatabase, '.info/connected'), (value) => resolve(value.val()), reject, {
        onlyOnce: true,
      });
    });

    requireValue(connected === true, 'NETWORK_RECONFIRMATION_REQUIRED');

    // .infoはDB本文ではないため、サーバーへのgetではなくSDKの通知から取得する。
    const offset = await new Promise<unknown>((resolve, reject) => {
      onValue(
        ref(deviceDatabase, '.info/serverTimeOffset'),
        (value) => resolve(value.val()),
        reject,
        { onlyOnce: true },
      );
    });

    requireValue(typeof offset === 'number' && Number.isFinite(offset), 'SERVER_TIME_UNAVAILABLE');

    return Math.floor(Date.now() + offset);
  };

  /** 本人・端末と役割の現在値を取得し、購読値との一致を確認する。 */
  async function fetchCurrent() {
    const human = await verified();

    // 新しい画面ではSDKの初回接続を待ってから、現在の接続状態を確認する。
    await waitForFirstConnection();
    // 切断中のgetは応答待ちになり得るため、キャッシュ照合より先に接続を確かめる。
    await serverNow();
    // 初回通知を読み飛ばしたまま有効化すると、その間の停止を見落とすため先に待つ。
    await Promise.all(metadataWatches.map((state) => state.ready));

    for (const state of metadataWatches) if (state.error) throw state.error;

    const currentDevice = (await read(
      deviceDatabase,
      `devices/${deviceUid}`,
    )) as DeviceGrant | null;

    requireValue(
      currentDevice &&
        currentDevice.active === true &&
        currentDevice.approved === true &&
        currentDevice.retired === false,
      'DEVICE_UNAVAILABLE',
    );

    const paths = [
      `roles/${human.uid}`,
      `devices/${deviceUid}`,
      `sessions/${deviceUid}`,
      'control',
    ];

    /** 役割・端末・本人証跡と公演状態をまとめて取得する。 */
    const readAll = () =>
      Promise.all(
        paths.map((path, index) => read(index === 0 ? humanDatabase : deviceDatabase, path)),
      );

    const first = await readAll(),
      second = await readAll();

    requireValue(JSON.stringify(first) === JSON.stringify(second), 'AUTHORIZATION_CHANGED');
    requireValue(
      metadataWatches.every(
        (state, index) => JSON.stringify(state.value) === JSON.stringify(second[index]),
      ),
      'AUTHORIZATION_CHANGED',
    );

    const [role, device, session, control] = second as [
      RoleGrant,
      DeviceGrant,
      PersonSession,
      { state: AuthorizationSnapshot['state']; staffDeadline: number },
    ];

    requireValue(role && device && session && control, 'AUTHORIZATION_RECORD_MISSING');

    const snapshot: AuthorizationSnapshot = {
      ...scope,
      deviceAuthUid: deviceUid,
      role,
      device,
      session,
      state: control.state,
      staffDeadline: control.staffDeadline,
    };

    if (role.role === 'temporary') {
      const profile = (await read(
        deviceDatabase,
        `temporaryPermissionProfiles/${human.uid}/${role.revision}`,
      )) as TemporaryProfile | null;

      if (profile) snapshot.temporaryProfile = profile;
    }

    // serverTimeOffsetは推定値。Rulesが確定した発行時刻より前へは戻さない。
    const currentTime = Math.max(await serverNow(), session.issuedAt);

    if (!controlWatched) {
      watch(deviceDatabase, `${root}/control`, control);
      controlWatched = true;
    }

    return { snapshot, serverNow: currentTime };
  }

  /** 確認済みの本人Authで、対象端末の期限付き証跡を発行する。 */
  async function issueSession(expiresAt: number): Promise<PersonSession> {
    const human = await verified();
    const [role, device, prior] = (await Promise.all([
      read(humanDatabase, `roles/${human.uid}`),
      read(humanDatabase, `devices/${deviceUid}`),
      read(humanDatabase, `sessions/${deviceUid}`),
    ])) as [RoleGrant, DeviceGrant, PersonSession | null];

    requireValue(role && device, 'AUTHORIZATION_RECORD_MISSING');

    const now = await serverNow();
    const next = createPersonSession({ ...scope, role, device }, human, now, expiresAt, prior);

    await set(ref(humanDatabase, `${root}/sessions/${deviceUid}`), {
      ...next,
      issuedAt: serverTimestamp(),
    });

    const stored = (await read(humanDatabase, `sessions/${deviceUid}`)) as PersonSession;

    requireValue(
      stored &&
        stored.revision === next.revision &&
        stored.humanUid === human.uid &&
        stored.deviceUid === deviceUid &&
        stored.active === true,
      'SESSION_RESULT_MISMATCH',
    );

    return stored;
  }

  /** 本人Authで、対象端末の現在の証跡を失効させる。 */
  async function revokeSession(): Promise<void> {
    const human = await verified();
    const prior = (await read(humanDatabase, `sessions/${deviceUid}`)) as PersonSession | null;

    if (!prior) return;

    requireValue(
      prior.humanUid === human.uid && prior.deviceUid === deviceUid && validUid(human.uid),
      'PRINCIPAL_MISMATCH',
    );
    await set(ref(humanDatabase, `${root}/sessions/${deviceUid}`), {
      ...prior,
      active: false,
      revision: prior.revision + 1,
    });
    invalidate();
  }

  /** 明示割当済みの管理者として、公演の管理版と形式版を一体で初期化する。 */
  async function initializePerformanceControl(): Promise<void> {
    const { snapshot, serverNow: confirmedTime } = await fetchCurrent();
    authorizeOnline(snapshot, 'controlReception', confirmedTime);
    requireValue(snapshot.role.role === 'owner' && snapshot.state === 'preparing', 'OWNER_REQUIRED');
    const calendar = await readValidatedCalendar();

    await update(ref(deviceDatabase, `${root}/control`), {
      controlRevision: 1,
      businessSchemaVersion: 3,
      layoutSchemaVersion: 2,
      initializedAt: serverTimestamp(),
      calendarInitializedFromRevision: calendar.calendarRevision,
    });
  }

  /** 確認した公演管理版で、業務確定版と空名簿を一体で初期化する。 */
  async function initializePerformanceBusiness(expectedControlRevision: number): Promise<void> {
    requireValue(positive(expectedControlRevision), 'STALE_PERFORMANCE_CONTROL');
    const { snapshot, serverNow: confirmedTime } = await fetchCurrent();
    authorizeOnline(snapshot, 'controlReception', confirmedTime);
    requireValue(snapshot.state === 'preparing', 'PERFORMANCE_NOT_PREPARING');
    await readValidatedCalendar();

    await update(ref(deviceDatabase, root), {
      'control/businessInitializedFromRevision': expectedControlRevision,
      'event/commit': { revision: 1, operationId: 'initialize' },
      'event/roster/count': 0,
      'event/reception/0000000000': 1,
    });
  }

  /** 環境所有者が登録した会場暦の実在日とUTC境界を、製品側でも再検証する。 */
  async function readValidatedCalendar(): Promise<PerformanceCalendar> {
    const calendar = await read(deviceDatabase, 'control/calendar') as PerformanceCalendar;
    validatePerformanceCalendar(calendar, scope);

    return calendar;
  }

  /** 準備確認で表示する、対象公演の管理・暦と確定済みデータ版を取得する。 */
  async function readReceptionPreparationBasis(): Promise<ReceptionPreparationBasis> {
    const { snapshot, serverNow: confirmedTime } = await fetchCurrent();
    authorizeOnline(snapshot, 'controlReception', confirmedTime);

    const [controlRevision, commitRevision, layoutRevision, viewRevision, calendar] = await Promise.all([
      read(deviceDatabase, 'control/controlRevision'),
      read(deviceDatabase, 'event/commit/revision'),
      read(deviceDatabase, 'head/revision'),
      read(deviceDatabase, 'head/viewRevision'),
      readValidatedCalendar(),
    ]);
    const calendarRevision = calendar.calendarRevision;
    requireValue(
      positive(controlRevision) && nonnegative(commitRevision) &&
        positive(layoutRevision) && nonnegative(viewRevision) && positive(calendarRevision),
      'RECEPTION_DATA_NOT_PUBLISHED',
    );

    return { controlRevision, dataVersion: { commitRevision, layoutRevision, viewRevision, calendarRevision } };
  }

  /** 現行認可のRulesで、対象者の未確定任命を1件だけ取得する。 */
  async function readUnpublishedDeputyAppointment(humanUid: string): Promise<UnpublishedDeputyAppointment> {
    const appointment = await read(deviceDatabase, `invitedDeputyAppointments/${humanUid}`) as UnpublishedDeputyAppointment | null;
    requireValue(appointment && isId(appointment.invitationId) && positive(appointment.invitationRevision)
      && positive(appointment.roleRevision) && nonnegative(appointment.startsAt)
      && positive(appointment.endsAt) && appointment.startsAt < appointment.endsAt, 'INVITED_DEPUTY_APPOINTMENT_REQUIRED');
    return appointment;
  }

  /** 承認済み端末へ未公開公演の概要と暦を暗号化保存する。 */
  async function loadUnpublishedDeputyPreparation(preparationId: string) {
    requireValue(isId(preparationId), 'INVALID_OPERATION_ID');
    const human = await verified();
    requireValue(human.provider === 'password', 'PASSWORD_IDENTITY_REQUIRED');
    await serverNow();
    const humanUid = human.uid;
    let invalidated = false;
    const invalidatePreparation = () => { invalidated = true; };
    listeners.add(invalidatePreparation);
    try {
      const deviceState = metadataWatches[1]!;
      await deviceState.ready;
      if (deviceState.error) throw deviceState.error;
      const device = deviceState.value as DeviceGrant | null;
      requireValue(device && device.humanUid === humanUid && device.deviceUid === deviceUid
        && device.active && device.approved && !device.retired, 'DEVICE_UNAVAILABLE');
      checkScope(device, scope);
      const binding = { ...scope, deviceUid, humanUid: device.humanUid, storageEpoch: device.storageEpoch };

      /** 認可通知と現在の本人・端末を、鍵と保存の操作前にも確認する。 */
      function assertCurrent() {
        requireValue(!invalidated && !disposed && principals.humanAuth.currentUser?.uid === humanUid
          && principals.deviceAuth.currentUser?.uid === deviceUid, 'AUTHORIZATION_RECHECK_REQUIRED');
      }

      assertCurrent();
      const saved = await readRolePreparationManifest(binding, preparationId, assertCurrent);
      if (saved) {
        const [appointment, calendarRevision] = await Promise.all([
          readUnpublishedDeputyAppointment(humanUid),
          read(deviceDatabase, 'control/calendar/calendarRevision'),
        ]);
        requireValue(saved.appointmentId === appointment.invitationId
          && saved.invitationRevision === appointment.invitationRevision && saved.roleRevision === appointment.roleRevision,
        'ROLE_PREPARATION_BINDING_MISMATCH');
        requireValue(saved.dataVersion.calendarRevision === calendarRevision, 'ROLE_PREPARATION_CALENDAR_CHANGED');

        /** 本文の再取得が必要になった場合は、呼出し側から新しい準備として明示的に始める。 */
        async function missingLocalData(): Promise<never> {
          throw new Error('ROLE_PREPARATION_LOCAL_DATA_MISSING');
        }

        const manifest = await prepareRoleDeviceData(binding, saved, missingLocalData, assertCurrent);
        return { manifest, appointment };
      }

      const [appointment, performanceName, calendar] = await Promise.all([
        readUnpublishedDeputyAppointment(humanUid),
        read(deviceDatabase, 'summary/name'),
        read(deviceDatabase, 'control/calendar') as Promise<PerformanceCalendar>,
      ]);
      text(performanceName, 120, 'INVITATION_PERFORMANCE_REQUIRED');
      validatePerformanceCalendar(calendar, scope);
      assertCurrent();
      await ensureDeviceKey(binding, device.preparedRoleRevision === 0);
      const payload = JSON.stringify([{ name: performanceName }, calendar]);
      const bytes = new TextEncoder().encode(payload);
      try {
        const sha256 = await rolePreparationHash(bytes);
        // 未公開データの版は0とし、公開済みの受付用データとは混同しない。
        const manifest = await prepareRoleDeviceData(binding, {
          ...binding, preparationId, appointmentId: appointment.invitationId,
          invitationRevision: appointment.invitationRevision, roleRevision: appointment.roleRevision,
          dataVersion: { commitRevision: 0, layoutRevision: 0, viewRevision: 0, calendarRevision: calendar.calendarRevision },
          recordCount: 2, byteLength: bytes.byteLength, sha256,
        }, async () => payload, assertCurrent);
        return { manifest, appointment };
      } finally {
        bytes.fill(0);
      }
    } finally {
      listeners.delete(invalidatePreparation);
    }
  }

  /** 追加準備だけを行い、この時点では役割を切り替えない。 */
  async function prepareUnpublishedDeputyDevice(preparationId: string): Promise<RolePreparationManifest> {
    return (await loadUnpublishedDeputyPreparation(preparationId)).manifest;
  }

  /** 本人の明示操作で、現在有効な証跡を再利用し、必要な場合だけ発行する。 */
  async function ensureInvitedDeputySession(): Promise<void> {
    const human = await verified();
    requireValue(human.provider === 'password', 'PASSWORD_IDENTITY_REQUIRED');
    const now = await serverNow();
    requireRecentAuthentication(human.authenticatedAt, now);
    await Promise.all(metadataWatches.map(state => state.ready));
    for (const state of metadataWatches) if (state.error) throw state.error;
    const [role, device, session] = metadataWatches.map(state => state.value) as [RoleGrant | null, DeviceGrant | null, PersonSession | null];
    requireValue(role?.active && role.humanUid === human.uid && device?.active && device.approved && !device.retired
      && device.humanUid === human.uid && device.deviceUid === deviceUid, 'DEVICE_UNAVAILABLE');
    if (session?.active && session.humanUid === human.uid && session.roleRevision === role.revision
      && session.authProvider === 'password' && session.humanAuthTime === human.authenticatedAt && now < session.expiresAt) return;
    await issueSession(Math.min(role.endsAt, now + 15 * 60_000));
  }

  /** 端末保存後、任命・端末・本人証跡と結果を一体確定し、応答喪失は同じIDで回復する。 */
  async function activateUnpublishedInvitedDeputy(preparationId: string): Promise<DeputyActivationResult> {
    requireValue(isId(preparationId), 'INVALID_OPERATION_ID');
    const humanUid = principals.humanAuth.currentUser?.uid;
    requireValue(humanUid, 'PASSWORD_IDENTITY_REQUIRED');
    const path = `invitedDeputyActivationResults/${preparationId}`;

    /** オンラインで同じ本人・端末に対応する確定結果だけを受け取る。 */
    async function recover(cause: unknown): Promise<DeputyActivationResult> {
      await serverNow().catch(() => { throw cause; });
      const result = await read(deviceDatabase, path).catch(() => null) as (DeputyActivationResult & { committedAt: number }) | null;
      if (!result || result.preparationId !== preparationId || result.deviceUid !== deviceUid || result.humanUid !== humanUid
        || principals.humanAuth.currentUser?.uid !== humanUid || principals.deviceAuth.currentUser?.uid !== deviceUid) throw cause;
      checkScope(result, scope);
      const { committedAt: _, ...activation } = result;
      return activation;
    }

    const ownRoleState = metadataWatches[0]!;
    await ownRoleState.ready;
    const currentRole = ownRoleState.value as RoleGrant | null;
    if (currentRole?.role === 'deputy' && currentRole.lastOperationId === preparationId) {
      return recover(new Error('DEPUTY_ACTIVATION_RESULT_UNAVAILABLE'));
    }

    try {
      const { manifest, appointment } = await loadUnpublishedDeputyPreparation(preparationId);
      await Promise.all(metadataWatches.map(watchState => watchState.ready));
      for (const state of metadataWatches) if (state.error) throw state.error;
      const [role, device, session] = metadataWatches.map(state => state.value) as [RoleGrant, DeviceGrant, PersonSession];
      const now = await serverNow();
      requireValue(appointment.startsAt <= now, 'DEPUTY_APPOINTMENT_NOT_STARTED');
      requireValue(role?.revision === manifest.roleRevision && role.humanUid === humanUid
        && session?.roleRevision === role.revision && session.humanUid === humanUid
        && device?.storageEpoch === manifest.storageEpoch && positive(device.revision)
        && !disposed && principals.humanAuth.currentUser?.uid === humanUid
        && principals.deviceAuth.currentUser?.uid === deviceUid, 'AUTHORIZATION_RECHECK_REQUIRED');
      const roleRevision = role.revision + 1;
      const result: DeputyActivationResult = { ...scope, preparationId, appointmentId: manifest.appointmentId,
        invitationRevision: manifest.invitationRevision, humanUid, deviceUid, storageEpoch: device.storageEpoch,
        roleRevision, calendarRevision: manifest.dataVersion.calendarRevision };

      await update(ref(deviceDatabase, root), {
        [`roles/${humanUid}`]: { ...role, role: 'deputy', revision: roleRevision, lastOperationId: preparationId,
          startsAt: appointment.startsAt, endsAt: appointment.endsAt },
        [`devices/${deviceUid}`]: { ...device, revision: device.revision + 1, lastOperationId: preparationId,
          preparedRole: 'deputy', preparedRoleRevision: roleRevision },
        [`sessions/${deviceUid}`]: { ...session, revision: session.revision + 1, roleRevision,
          expiresAt: Math.min(session.expiresAt, appointment.endsAt) },
        [`invitedDeputyAppointments/${humanUid}`]: null,
        [path]: { ...result, committedAt: serverTimestamp() },
      });
      return result;
    } catch (cause) {
      return recover(cause);
    }
  }

  /** 管理者が確認した版を保存する。確認中に版が変わればRulesが拒否する。 */
  async function confirmReceptionPreparation(basis: ReceptionPreparationBasis): Promise<void> {
    const { snapshot, serverNow: confirmedTime } = await fetchCurrent();
    authorizeOnline(snapshot, 'controlReception', confirmedTime);

    await set(ref(deviceDatabase, `${root}/receptionPreparation`), {
      ...scope,
      controlRevision: basis.controlRevision,
      dataVersion: basis.dataVersion,
      humanUid: snapshot.role.humanUid,
      deviceUid,
      confirmedAt: serverTimestamp(),
    });
  }

  /** 管理者の停止操作を、期待版と監査を含む1回の書き込みで確定する。 */
  async function stopReception(expectedControlRevision: number, operationId: string): Promise<void> {
    requireValue(isId(operationId), 'INVALID_OPERATION_ID');
    const { snapshot, serverNow: confirmedTime } = await fetchCurrent();
    const control = (await read(deviceDatabase, 'control')) as {
      controlRevision: number;
      state: AuthorizationSnapshot['state'];
      firstReceptionStartedAt?: number;
    } | null;
    requireValue(control, 'AUTHORIZATION_RECORD_MISSING');

    const { next, audit } = planReceptionControl(
      { ...scope, ...control, firstReceptionStartedAt: control.firstReceptionStartedAt ?? null },
      { ...scope, expectedControlRevision, action: 'stop' },
      { authorization: snapshot, serverTime: confirmedTime, currentDataVersion: null, preparation: null },
    );
    await update(ref(deviceDatabase, root), {
      'control/state': next.state,
      'control/controlRevision': next.controlRevision,
      'control/lastReceptionOperationId': operationId,
      [`receptionStopAudits/${operationId}`]: {
        ...audit,
        operationId,
        firstReceptionStartedAt: next.firstReceptionStartedAt,
        occurredAt: serverTimestamp(),
      },
    });
  }

  /** 応答が不明な場合に、同じ操作IDで確定済みの停止結果を取得する。 */
  async function readReceptionStopResult(operationId: string): Promise<ReceptionStopResult | null> {
    requireValue(isId(operationId), 'INVALID_OPERATION_ID');
    await verified();
    await serverNow();

    return (await read(deviceDatabase, `receptionStopAudits/${operationId}`)) as ReceptionStopResult | null;
  }

  /** 管理権限を持つ公演の会場情報と版を読み取る。 */
  async function readPerformanceVenue(performanceId: string): Promise<PerformanceVenue | null> {
    requireValue(isId(performanceId), 'INVALID_PERFORMANCE_ID');
    await verified();
    await serverNow();

    const path = `environments/${scope.environmentId}/performances/${performanceId}/performanceVenue`;
    const venue = (await get(ref(deviceDatabase, path))).val() as PerformanceVenue | null;
    if (venue) checkScope(venue, { environmentId: scope.environmentId, performanceId });

    return venue;
  }

  /** 準備中の公演に、編集開始時の版を照合して会場情報を保存する。 */
  async function savePerformanceVenue(expectedRevision: number, name: string, address: string): Promise<void> {
    requireValue(nonnegative(expectedRevision) && positive(expectedRevision + 1), 'INVALID_VENUE_REVISION');
    text(name, 200, 'INVALID_VENUE_NAME');
    text(address, 500, 'INVALID_VENUE_ADDRESS');
    await verified();
    await serverNow();

    // 差分更新なら、コピー元を示す既存の項目をそのまま保持できる。
    await update(ref(deviceDatabase, `${root}/performanceVenue`), {
      ...scope,
      revision: expectedRevision + 1,
      name: name.trim(),
      address: address.trim(),
      updatedAt: serverTimestamp(),
    });
  }

  /** 確認したコピー元の会場情報を、新しい公演の初回会場情報として保存する。 */
  async function copyPerformanceVenue(source: PerformanceVenue): Promise<void> {
    requireValue(
      source.environmentId === scope.environmentId && isId(source.performanceId) &&
        source.performanceId !== scope.performanceId && positive(source.revision),
      'INVALID_VENUE_COPY_SOURCE',
    );
    await verified();
    await serverNow();

    await set(ref(deviceDatabase, `${root}/performanceVenue`), {
      ...scope,
      revision: 1,
      name: source.name,
      address: source.address,
      sourcePerformanceId: source.performanceId,
      sourceRevision: source.revision,
      updatedAt: serverTimestamp(),
    });
  }

  const registration = createDeviceRegistrationPort({
    humanDatabase,
    deviceDatabase,
    scope,
    deviceUid,
    root,
    verify: verified,
    serverNow,
  });
  const sharedSeats = createSharedSeatPort({ scope, root, deviceDatabase, fetchCurrent, waitForFirstConnection });
  listeners.add((reason) => sharedSeats.invalidateConfirmedLayout(reason === 'network'));

  return {
    devices: createDeviceManagementPort({ deviceDatabase, root, verify: verified, fetchCurrent }),
    deviceReenrollment: createDeviceReenrollmentPort({ deviceDatabase, root, deviceUid, verify: verified, serverNow, fetchCurrent }),
    registration,
    staffParticipation: createStaffParticipationPort({ database: deviceDatabase, root, fetchCurrent }),
    staffInvitations: createStaffInvitationManagerPort({ scope, database: deviceDatabase, fetchCurrent }),
    ownerDeviceLinks: createOwnerDeviceLinkPort({
      deviceDatabase,
      deviceUid,
      root,
      verify: verified,
      fetchCurrent,
      serverNow,

      /** 対象端末の仮登録と、本人Authによる登録証明を更新する。 */
      refreshProof: async () => {
        await registration.request();
        await registration.bindHuman();
      },
    }),
    ownerHandover: createOwnerHandoverPort({
      humanDatabase,
      deviceDatabase,
      root,
      verify: verified,
      fetchCurrent,
      serverNow,
    }),
    roles: createRoleManagementPort({
      humanDatabase,
      deviceDatabase,
      root,
      scope,
      verify: verified,
      fetchCurrent,
      serverNow,
    }),
    images: createVenueImagePort({ scope, root, deviceDatabase, fetchCurrent }),
    sharedSeats,
    fetchCurrent,
    initializePerformanceControl,
    initializePerformanceBusiness,
    readReceptionPreparationBasis,
    prepareUnpublishedDeputyDevice,
    activateUnpublishedInvitedDeputy,
    ensureInvitedDeputySession,
    confirmReceptionPreparation,
    stopReception,
    readReceptionStopResult,
    readPerformanceVenue,
    savePerformanceVenue,
    copyPerformanceVenue,
    issueSession,
    revokeSession,

    /** 最後に確認した本人と、SDKの現在の端末UIDを返す。 */
    identity: () => ({
      human: identity,
      deviceUid: principals.deviceAuth.currentUser?.uid ?? null,
    }),

    /** 認可の失効通知を受け取る処理を登録し、解除用の関数を返す。 */
    onInvalidate: (listener) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },

    /** 認証・台帳の監視を停止し、取得済みの本人確認値を破棄する。 */
    dispose: () => {
      disposed = true;
      sharedSeats.invalidateConfirmedLayout();

      for (const dispose of disposers) dispose();

      listeners.clear();
      identity = null;
    },
  };
}
