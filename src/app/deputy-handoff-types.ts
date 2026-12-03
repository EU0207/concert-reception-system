// 代理管理者への変更案を、本人と管理者の画面から扱うための窓口を定義する。

import type { RoleGrant } from '../domain/authorization/types.ts';
import type { RoleChangeRequest } from '../domain/authorization/role-management.ts';

export type DeputyChange = Pick<RoleChangeRequest, 'operationId' | 'expectedRevision' | 'startsAt' | 'endsAt'>;
export type DeputyStatus = { request: DeputyChange; confirmed: boolean };
export type DeputyOutcome = 'committed' | 'cancelled';

export interface DeputyManagerPort {
  load(): Promise<{ targets: RoleGrant[]; now: number; staffDeadline: number }>;
  status(uid: string): Promise<DeputyStatus | null>;
  publish(uid: string, proposal: DeputyChange): Promise<DeputyStatus>;
  result(uid: string, operationId: string): Promise<DeputyOutcome | null>;
  finish(uid: string, operationId: string, action: 'commit' | 'cancel'): Promise<DeputyOutcome>;
  onInvalidate(listener: () => void): () => void;
}

export interface DeputyStaffPort {
  watch(receive: (proposal: DeputyChange | null) => void, fail: () => void): () => void;
  hasGoogle(): boolean;
  linkGoogle(): Promise<void>;
  confirmGoogle(proposal: DeputyChange): Promise<void>;
}
