// 代理管理者への変更案を、本人と管理者の画面から扱うための窓口を定義する。

import type { RoleChangeRequest } from '../domain/authorization/role-management.ts';
import type { TemporaryPermission } from '../domain/authorization/types.ts';

export type DeputyChange = Pick<RoleChangeRequest, 'operationId' | 'expectedRevision' | 'startsAt' | 'endsAt'> & {
  temporaryPermissions?: Record<TemporaryPermission, boolean>;
};
export type DeputyStatus = { request: DeputyChange; confirmed: boolean; acceptedInvitation?: true };
export type DeputyOutcome = 'committed' | 'cancelled';

export interface DeputyManagerPort {
  activationByStaff?: true;
  status(uid: string): Promise<DeputyStatus | null>;
  publish(uid: string, proposal: DeputyChange): Promise<DeputyStatus>;
  result(uid: string, operationId: string): Promise<DeputyOutcome | null>;
  finish(uid: string, operationId: string, action: 'commit' | 'cancel'): Promise<DeputyOutcome>;
  onInvalidate(listener: () => void): () => void;
}

export interface DeputyStaffPort {
  watch(receive: (proposal: DeputyChange | null) => void, fail: () => void): () => void;
  confirmPassword(proposal: DeputyChange, password: string): Promise<void>;
  preparation?: {
    acceptTemporary(proposal: DeputyChange): Promise<void>;
    accepted(operationId: string): boolean;
    complete(proposal: DeputyChange): Promise<void>;
  };
}
