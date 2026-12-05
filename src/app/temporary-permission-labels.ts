// 任命時の初期設定と権限編集で、同じ9項目の表示名を使用する。

import type { TemporaryPermission } from '../domain/authorization/types.ts';

export const temporaryPermissionLabels: Record<TemporaryPermission, string> = {
  exceptionManage: '例外の正式追加・編集・削除', manualReception: '手動受付', arrivalCorrection: '当日の来場状態訂正',
  seatDisplayNameEdit: '当日の座席表示名変更', receptionConflictResolve: '当日の受付競合の確認・解消',
  rereadManagementMemo: '管理用の再読取り理由・メモ', dayManagementRead: '当日の来場状況・管理画面の閲覧',
  staffNoticeManage: 'スタッフ連絡の投稿・訂正・取消し', dayAuditRead: '当日業務の履歴閲覧',
};

export const temporaryPermissionDescriptions: Record<TemporaryPermission, string> = {
  exceptionManage: '現場で生じた例外を正式な記録として追加・編集・削除できます。',
  manualReception: 'QRコードを読み取れない場合などに、対象者を確認して手動で受付を確定できます。',
  arrivalCorrection: '当日の来場・未着などの状態を、理由を記録したうえで訂正できます。',
  seatDisplayNameEdit: '当日の座席表に表示する名前を変更できます。席の移動や交換は別の操作です。',
  receptionConflictResolve: '複数の端末で受付結果が競合した場合に、内容を確認して採用する結果を決められます。',
  rereadManagementMemo: '再読取りが発生したときに、管理用の理由やメモを記録できます。',
  dayManagementRead: '当日の来場状況や集計を管理画面で確認できます。',
  staffNoticeManage: '公演スタッフへの連絡を投稿・訂正・取り消しできます。',
  dayAuditRead: '当日の受付や対応の履歴を確認できます。認証や役割変更の履歴は別の権限で管理します。',
};
