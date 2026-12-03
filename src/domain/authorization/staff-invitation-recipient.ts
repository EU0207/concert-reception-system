// 公演の招待先をRTDBで単件照合するためのキーを作る。

/** 正規化した宛先から、同じ符号化を使うRTDB Rulesと共通のキーを作る。 */
export function staffInvitationRecipientKey(email: string): string {
  return email.trim().toLowerCase().replace(/[%.#$\[\]\/]/g, character =>
    '%' + character.charCodeAt(0).toString(16).toUpperCase());
}
