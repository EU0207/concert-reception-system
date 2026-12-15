// 端末管理画面と保存窓口の契約。認可・台帳と未完了の固定入力を扱う。

import type { AuthorizationSnapshot } from '../domain/authorization/types.ts';
import type { DeviceInventory, DeviceChangeInput } from '../domain/authorization/device-safety.ts';
import type { DeviceReenrollmentInventory, DeviceReenrollmentPermit } from '../domain/authorization/device-reenrollment.ts';

export interface DeviceManagementView {
  snapshot: AuthorizationSnapshot;
  serverNow: number;
  inventory: DeviceInventory & { reenrollment?: DeviceReenrollmentInventory };
  currentDisplayName?: string;
  deviceModels?: Record<string, string>;
  pending: DeviceChangeInput[];
  obsolete: DeviceChangeInput[];
}

export interface DeviceManagementUiPort {
  load(): Promise<DeviceManagementView>;
  prepare(input: DeviceChangeInput): Promise<void>;
  commit(operationId: string): Promise<void>;
  receipt(operationId: string): Promise<boolean>;
  onInvalidate(listener: () => void): () => void;
  reenrollment?: {
    begin(oldUid: string, permitId: string): Promise<void>;
    allow(oldUid: string, permitId: string, humanUid: string): Promise<void>;
    cancel(oldUid: string, permit: DeviceReenrollmentPermit): Promise<void>;
  };
  dispose(): void;
}
