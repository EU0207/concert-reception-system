// 任命のために取得したデータを検証し、端末専用の準備領域へ一体保存する。

import { isId, nonnegative, positive, requireValue } from '../domain/seats/validation.ts';
import type { ConfirmedDataVersion } from '../domain/authorization/reception-control.ts';
import { createRolePreparationJournal } from './authorization-operations.ts';
import type { DeviceKeyScope } from './device-vault.ts';

/** サーバーから照合した、取得対象の版と内容。ハッシュは取得したUTF-8本文全体に対する値。 */
export interface RolePreparationManifest extends DeviceKeyScope {
  preparationId: string;
  appointmentId: string;
  invitationRevision: number;
  roleRevision: number;
  dataVersion: ConfirmedDataVersion;
  recordCount: number;
  byteLength: number;
  sha256: string;
}

interface StoredRolePreparation {
  binding: unknown;
  payload?: unknown;
  manifest?: RolePreparationManifest;
}

/** 取得したUTF-8のバイト列から、照合用のSHA-256を生成する。 */
export async function rolePreparationHash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** 取得し直す前に、端末の暗号化済み準備結果から前回の版を確認する。 */
export async function readRolePreparationManifest(
  scope: DeviceKeyScope,
  preparationId: string,
  assertAuthorized: () => void,
): Promise<RolePreparationManifest | null> {
  const saved = await createRolePreparationJournal(scope).read(preparationId, assertAuthorized) as StoredRolePreparation | null;
  return saved?.manifest ?? null;
}

/** 取得内容の長さとハッシュを確かめ、JSON配列の件数も照合する。 */
async function validatePayload(payload: string, manifest: RolePreparationManifest): Promise<void> {
  const bytes = new TextEncoder().encode(payload);
  try {
    requireValue(bytes.byteLength === manifest.byteLength, 'ROLE_PREPARATION_CONTENT_MISMATCH');
    requireValue(await rolePreparationHash(bytes) === manifest.sha256, 'ROLE_PREPARATION_CONTENT_MISMATCH');
    const records: unknown = JSON.parse(payload);
    requireValue(Array.isArray(records) && records.length === manifest.recordCount, 'ROLE_PREPARATION_CONTENT_MISMATCH');
  } finally {
    bytes.fill(0);
  }
}

/** 認可中だけ差分を取得・保存し、永続化された内容を確認してから準備結果を返す。 */
export async function prepareRoleDeviceData(
  scope: DeviceKeyScope,
  manifest: RolePreparationManifest,
  fetchPayload: () => Promise<string>,
  assertAuthorized: () => void,
): Promise<RolePreparationManifest> {
  assertAuthorized();
  const expected = structuredClone(manifest);
  const { preparationId, appointmentId, invitationRevision, roleRevision, dataVersion, recordCount, byteLength, sha256 } = expected;
  requireValue(expected.environmentId === scope.environmentId && expected.performanceId === scope.performanceId
    && expected.humanUid === scope.humanUid && expected.deviceUid === scope.deviceUid && expected.storageEpoch === scope.storageEpoch
    && isId(preparationId) && isId(appointmentId) && positive(invitationRevision) && positive(roleRevision)
    && nonnegative(dataVersion?.commitRevision) && nonnegative(dataVersion?.layoutRevision)
    && nonnegative(dataVersion?.viewRevision) && positive(dataVersion?.calendarRevision)
    && nonnegative(recordCount) && positive(byteLength) && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256),
  'INVALID_ROLE_PREPARATION');

  // 固定の順で版を照合し、同じ準備IDを別の任命やデータ版に流用させない。
  const binding = [appointmentId, invitationRevision, roleRevision, dataVersion.commitRevision,
    dataVersion.layoutRevision, dataVersion.viewRevision, dataVersion.calendarRevision, recordCount, byteLength, sha256];
  const journal = createRolePreparationJournal(scope);
  let saved = await journal.read(preparationId, assertAuthorized) as StoredRolePreparation | null;
  if (!saved) {
    const payload = await fetchPayload();
    assertAuthorized();
    await validatePayload(payload, expected);
    await journal.save(preparationId, { binding, payload, manifest: expected }, assertAuthorized);
    saved = await journal.read(preparationId, assertAuthorized) as StoredRolePreparation | null;
  }
  requireValue(saved && JSON.stringify(saved.binding) === JSON.stringify(binding)
    && typeof saved.payload === 'string', 'ROLE_PREPARATION_BINDING_MISMATCH');
  await validatePayload(saved.payload, expected);
  assertAuthorized();
  return expected;
}
