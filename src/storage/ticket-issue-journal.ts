// 発券の送信案を端末鍵で暗号化し、再開時も固定した資格と操作IDを使用する。

import { checkScope, requireValue } from '../domain/seats/validation.ts';
import type { planTicketIssue } from '../domain/seats/ticket-issue.ts';
import type { DeviceKeyScope } from './device-vault.ts';
import { createAuthorizationOperationJournal } from './authorization-operations.ts';

type TicketIssuePlan = ReturnType<typeof planTicketIssue>;

/** 公演・本人・端末に限定して発券・再発行の固定操作を保持する。 */
export function createTicketIssueJournal(scope: DeviceKeyScope, assertAuthorized: () => void) {
  const journal = createAuthorizationOperationJournal(scope, 'ticket-issue-operation');

  /** 資格を作り直さず、同じ操作IDでの異内容を拒否する。 */
  async function save(plan: TicketIssuePlan): Promise<void> {
    checkScope(plan.candidate, scope);
    await journal.save(plan.operationId, plan, assertAuthorized);
  }

  /** 再開する操作IDの固定内容を端末から読み戻す。 */
  async function read(operationId: string): Promise<TicketIssuePlan | null> {
    const plan = await journal.read(operationId, assertAuthorized) as TicketIssuePlan | null;
    if (!plan) return null;

    requireValue(plan.operationId === operationId && plan.candidate, 'TICKET_ISSUE_OPERATION_MISMATCH');
    checkScope(plan.candidate, scope);
    return plan;
  }

  return { save, read };
}
