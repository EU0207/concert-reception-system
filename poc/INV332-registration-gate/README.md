# 初回登録の招待判定を確認する試作

| 項目 | 内容 |
|---|---|
| 状態 | Draft |
| 関連 | [#332](https://github.com/EU0207/concert-reception-system/issues/332)、[初回登録の設計案](../../docs/development/decisions/staff-account-verification-proposal.md) |
| 対象 | 招待の有効性、メール受信の確認値、アカウント作成の順序 |

## 実行

リポジトリのルートで実行する。Node.jsの標準機能と架空データを使用する。

    node --test poc/INV332-registration-gate/registration-gate.test.mjs

RTDBの確認には、環境変数 FIREBASE_CLI_PATH に既存の firebase-tools 15.28.2 の CLI ファイルを指定して実行する。試験専用のローカル接続だけを使う。

    node $env:FIREBASE_CLI_PATH emulators:exec --project demo-inv332-registration --only database --config poc/INV332-registration-gate/firebase.json 'node --test poc/INV332-registration-gate/registration-gate.rtdb.test.mjs'

## 確認した範囲

- 招待がない場合や期限切れの場合に、フォームとメール送信を許可しない。
- 確認値は招待先へ送り、照合時はハッシュを使う。確認値の不一致、再利用および再送前の値を拒否する。
- メール送信後に招待を取り消した場合、アカウント作成の要求が認証サービスへ届かない。
- 同時の作成要求や作成結果が不明な場合にも、新しいアカウント作成を繰り返さない。

## 残る検証

単体試験では保存と認証をメモリー上の代替実装に置き換えた。RTDBエミュレーターでは同じ版の招待に対する3件の要求で競合が2件発生し、アカウント作成への要求が1件になった。先に確定した取消しも有効な確認値で覆せなかった。本番の招待保存形式との接続や、認証サービスへの要求が中断された際に処理を回復する手順は、別途設計と試験を行う。取消しと作成開始が競合したときは、作成前に確定した取消しを優先し、作成開始後は結果を照合して対応する。

メール配信、クラウドへの配備、管理者の初期設定、アプリの画面接続は別途検証する。この試作からメールは送信しない。
