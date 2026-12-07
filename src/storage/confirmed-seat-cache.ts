// 確定座席の最新版を公演・本人・端末に結び付けて暗号化保存する。

import type { SectionModel } from '../domain/seats/types.ts';
import { validateLayout } from '../domain/seats/validation.ts';
import { openDeviceDatabase } from './device-database.ts';
import { decryptRecord, encryptRecord } from './device-vault.ts';
import type { DeviceKeyScope, EncryptedRecord, RecordIdentity } from './device-vault.ts';

interface LayoutVersion {
  generation: string;
  layoutRevision: number;
}

/** 既存の座席保存領域に、固定操作と別のキーで端末ごとの最新版を保持する。 */
export function createConfirmedSeatCache(scope: DeviceKeyScope, assertAuthorized: () => void) {
  const key = JSON.stringify(['confirmed-seat-layout', scope.environmentId, scope.performanceId, scope.deviceUid]);

  /** 版と構成世代を暗号文へ結び付ける。 */
  function identity(version: LayoutVersion): RecordIdentity {
    return { ...scope, recordKind: 'confirmed-seat-layout', schemaVersion: 1,
      recordId: version.generation, dataRevision: version.layoutRevision };
  }

  /** 現在の確定版と一致する暗号文を読み、基準座席を復元する。 */
  async function read(version: LayoutVersion): Promise<SectionModel[] | null> {
    assertAuthorized();
    const database = await openDeviceDatabase();
    let record: EncryptedRecord | null;
    try {
      record = await new Promise((resolve, reject) => {
        const transaction = database.transaction('seatDrafts', 'readonly');
        const request = transaction.objectStore('seatDrafts').get(key);
        transaction.oncomplete = () => resolve(request.result ?? null);
        transaction.onabort = () => reject(new Error('CONFIRMED_SEAT_CACHE_READ_FAILED'));
      });
    } finally {
      database.close();
    }
    assertAuthorized();
    if (!record || record.recordId !== version.generation || record.dataRevision !== version.layoutRevision ||
      record.storageEpoch !== scope.storageEpoch || record.humanUid !== scope.humanUid) return null;

    const bytes = await decryptRecord(identity(version), record, assertAuthorized);
    try {
      const sections = JSON.parse(new TextDecoder().decode(bytes)) as SectionModel[];

      return validateLayout({ environmentId: scope.environmentId, performanceId: scope.performanceId,
        sections, assignments: [], ticketProtections: [] }).sections;
    } finally {
      bytes.fill(0);
    }
  }

  /** 保存済みの新しい版を巻き戻さず、同じ端末には一つの暗号文だけを置く。 */
  async function write(version: LayoutVersion, sections: SectionModel[]): Promise<void> {
    const bytes = new TextEncoder().encode(JSON.stringify(sections));
    let encrypted: EncryptedRecord;
    try {
      encrypted = await encryptRecord(identity(version), bytes, assertAuthorized);
    } finally {
      bytes.fill(0);
    }

    const database = await openDeviceDatabase();
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction('seatDrafts', 'readwrite', { durability: 'strict' });
        const store = transaction.objectStore('seatDrafts');
        const request = store.get(key);
        request.onsuccess = () => {
          try {
            assertAuthorized();
            const previous = request.result as EncryptedRecord | undefined;
            if (previous?.storageEpoch === scope.storageEpoch && previous.humanUid === scope.humanUid &&
              previous.dataRevision > version.layoutRevision) return;

            store.put(encrypted, key);
          } catch {
            transaction.abort();
          }
        };
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(new Error('CONFIRMED_SEAT_CACHE_SAVE_FAILED'));
      });
    } finally {
      database.close();
    }
    assertAuthorized();
  }

  return { read, write };
}
