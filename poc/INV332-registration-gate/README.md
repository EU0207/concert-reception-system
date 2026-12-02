# 初回登録の招待判定を確認する試作

| 項目 | 内容 |
|---|---|
| 状態 | Draft |
| 関連 | [#332](https://github.com/EU0207/concert-reception-system/issues/332)、[初回登録の設計案](../../docs/development/decisions/staff-account-verification-proposal.md) |
| 対象 | 招待の有効性、メール受信の確認値、アカウント作成の順序 |

この試作はメール受信を確認する方式の比較記録である。[依頼者が承認した運用](../../docs/development/decisions/staff-account-verification-proposal.md#承認済みの運用条件)では、初回登録時のメール確認を省き、個別招待と端末承認時の本人確認を使う。招待の競合・取消しや表示名の保存に関する検証結果は、承認済みの方式での追加検証に引き継ぐ。

## 実行

リポジトリのルートで実行する。Node.jsの標準機能と架空データを使用する。

    node --test poc/INV332-registration-gate/registration-gate.test.mjs

RTDBとAuthの接続確認には、環境変数 FIREBASE_CLI_PATH に既存の firebase-tools 15.28.2 の CLI ファイルを指定して実行する。試験専用のローカル接続だけを使う。

    node $env:FIREBASE_CLI_PATH emulators:exec --project demo-inv332-registration --only auth,database --config poc/INV332-registration-gate/firebase.json 'node --test poc/INV332-registration-gate/registration-gate.emulator.test.mjs'

## 確認した範囲

- 招待がない場合や期限切れの場合に、フォームとメール送信を許可しない。
- 確認値は招待先へ送り、照合時はハッシュを使う。確認値の不一致、再利用および再送前の値を拒否する。
- メール送信後に招待を取り消した場合、アカウント作成の要求が認証サービスへ届かない。
- 同時の作成要求や作成結果が不明な場合にも、新しいアカウント作成を繰り返さない。

## 残る検証

単体試験では保存と認証をメモリー上の代替実装に置き換えた。接続試験ではRTDBとAuthの両エミュレーターに接続した。同じ版の招待に対する3件の要求から確認済みアカウントが1件だけ作成され、ログインしたUIDがRTDBに保存されたUIDと一致した。先に取り消した招待のアドレスには、Authにアカウントが作成されなかった。

本番の招待保存形式との接続や、認証サービスへの要求が中断された際に処理を回復する手順は、別途設計と試験を行う。取消しと作成開始が競合したときは、作成前に確定した取消しを優先し、作成開始後は結果を照合して対応する。

承認済みの方式でのクラウドへの配備、管理者の初期設定、アプリの画面接続は別途検証する。この試作からメールは送信しない。
## Google Apps Scriptの確認結果

最初の実環境検証では、非公開の検証用スクリプトを1件用意し、[送信枠を確認するコード](apps-script-mail-quota.gs)をApps Scriptエディターで実行する。Googleの仕様上、この読取りにもメール送信の権限が必要である。実行後はログに表示された残り件数だけを記録する。

この検証の対象は、課金設定なしで実行できること、メール送信の権限だけで必要な残り件数を読めること、実行者の初期設定の手順である。公開配備、本番Firebaseへの接続、実メール送信は後続の検証で扱う。

検証では、コードの保存後に実行を試みた。Googleの権限確認で警告が表示されたため中止した。メール送信の権限は許可しておらず、残り件数も取得していない。

[MailAppの送信枠と権限](https://developers.google.com/apps-script/reference/mail/mail-app#getremainingdailyquota)
