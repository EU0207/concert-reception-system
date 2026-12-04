// 準備済み管理端末の役割一覧から、臨時・代理の操作を同じ画面で扱う。

import type { createAuthorizationPort } from '../adapters/firebase/authorization-port.ts';
import { createDeputyManagerPort } from '../adapters/firebase/deputy-handoff-ui-port.ts';
import { createStaffRoleUiPort } from '../adapters/firebase/staff-role-ui-port.ts';
import type { DeviceKeyScope } from '../storage/device-vault.ts';
import { createStaffRoleScreen } from './staff-role-screen.ts';

/** 公演の現在認可と、同じ端末の変更用ポートを統合画面へ接続する。 */
export function createStaffRoleManagement(
  authorization: Awaited<ReturnType<typeof createAuthorizationPort>>, binding: DeviceKeyScope, performanceName: string,
) {
  return createStaffRoleScreen(createStaffRoleUiPort(authorization, binding, true), false, {
    port: createDeputyManagerPort(authorization, binding), performanceName,
  });
}
