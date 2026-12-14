// 廃止端末の再申請許可と、新旧の端末登録を結ぶ参照を定義する。

export interface DeviceReenrollmentPermit {
  permitId: string;
  humanUid: string;
  newDeviceUid: string;
  expiresAt: number;
  stage: 'allowed' | 'claimed' | 'cancelled' | 'approved';
  resultId: string;
}

export interface DeviceReenrollmentTarget {
  permitId: string;
  oldDeviceUid: string;
  humanUid: string;
}

export interface DeviceReenrollmentInventory {
  permits?: Record<string, DeviceReenrollmentPermit>;
  targets?: Record<string, DeviceReenrollmentTarget>;
}

/** 新しい端末の参照と、同じ許可がまだ台帳上で対応する行を返す。 */
export function matchingDeviceReenrollment(inventory: DeviceReenrollmentInventory | undefined, deviceUid: string) {
  const target = inventory?.targets?.[deviceUid];
  if (!target) return undefined;

  const permit = inventory?.permits?.[target.oldDeviceUid];
  return { target, permit: permit?.permitId === target.permitId && permit.newDeviceUid === deviceUid
    && permit.humanUid === target.humanUid ? permit : undefined };
}
