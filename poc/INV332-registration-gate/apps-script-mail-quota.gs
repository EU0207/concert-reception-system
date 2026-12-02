// Google Apps Scriptの実行者に残っているメール送信先数を確認する。

// Apps Scriptエディターで残りの送信枠を確認する。
function checkMailQuota() {
  console.log('メール送信枠の残り件数: ' + MailApp.getRemainingDailyQuota());
}
