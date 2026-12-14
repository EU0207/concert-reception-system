// 同じ公演のスタッフ招待と参加者一覧、対象者ごとの端末管理を接続する。

import type { createAuthorizationPort } from '../adapters/firebase/authorization-port.ts';
import { createDeviceManagementUiPort } from '../adapters/firebase/device-management-ui-port.ts';
import type { DeviceKeyScope } from '../storage/device-vault.ts';
import { createDeviceManagementScreen } from './device-management-screen.ts';
import { createPerformanceStaffScreen } from './performance-staff-screen.ts';
import { button, el } from './dom.ts';
import { createStaffInvitationManagerScreen } from './staff-invitation-manager-screen.ts';

/** 公演内の画面切替で以前の表示を解放し、一覧の取得済み版は同じ認可ポートで再利用する。 */
export function createStaffInvitationManagement(
  authorization: Awaited<ReturnType<typeof createAuthorizationPort>>,
  binding: DeviceKeyScope,
  publicUrl: string,
  renewVerification?: (password?: string) => Promise<void>,
  showCandidateInvitation = true,
  performanceName?: string,
) {
  const element = el('div', 'stack');
  let current: { dispose(): void } | undefined;

  /** 招待へ戻り、同じ公演の一覧を表示する。 */
  function openInvitations() {
    current?.dispose();
    const screen = createStaffInvitationManagerScreen({
      ...authorization.staffInvitations,
      /** 代理任命との一体運用を接続するまでは、通常導線で候補だけを発行しない。 */
      async directory(limit) {
        const page = await authorization.staffInvitations.directory(limit);
        return showCandidateInvitation ? page : { ...page, canInviteCandidate: false };
      },
      onInvalidate: authorization.onInvalidate,
      renewVerification,
    }, publicUrl, () => openDevices(), openStaff);
    current = screen;
    element.replaceChildren(screen.element);
  }

  /** この公演に参加済みのスタッフを表示し、対象者の端末管理へつなぐ。 */
  function openStaff() {
    current?.dispose();
    const screen = createPerformanceStaffScreen(authorization, openDevices);
    current = screen;
    element.replaceChildren(button('スタッフ招待に戻る', openInvitations, 'button secondary'), screen.element);
  }

  /** 公演全体または選択したスタッフの端末を、既存の端末管理で表示する。 */
  function openDevices(humanUid?: string) {
    current?.dispose();
    const devices = createDeviceManagementUiPort(authorization, binding);
    const screen = createDeviceManagementScreen(devices, false, humanUid, { ...(renewVerification ? { renewVerification } : {}), ...(performanceName ? { performanceName } : {}),
      passwordVerification: authorization.identity().human?.provider === 'password' });
    current = screen;
    const back = humanUid ? button('スタッフ管理に戻る', openStaff, 'button secondary') :
      button('スタッフ招待に戻る', openInvitations, 'button secondary');
    element.replaceChildren(back, screen.element);
  }

  /** 公演を離れる際に画面とその購読を解放する。 */
  function dispose() {
    current?.dispose();
    current = undefined;
    element.replaceChildren();
  }

  openInvitations();
  return { element, dispose };
}
