# 廃止した端末の再申請に必要な認可の検証

状態は In Review。対象は[ADR-028](../../docs/development/decisions/ADR-028-retired-device-reenrollment.md)の新旧端末の照合と一体承認。結果は[技術検証記録](../../docs/development/technical-validation/environment-performance-results.md#廃止端末の再登録に向けた資格分離の確認371)に記載する。

Firebase Emulatorだけを使う。製品のルールに検証専用のパスを加え、起動設定とルールの生成物はGit管理外の `tests/emulator/artifacts/` に出す。検証用のパス、形式、コードを製品の互換契約にしない。

## 実行

既存のローカルFirebase CLI 15.28.2を使用する。WindowsではPowerShell 7から実行する。`$env:FIREBASE_CLI_PATH` には既存のローカルCLIのファイルを指定する。

```powershell
node poc/device-reenrollment/rules.mjs
node $env:FIREBASE_CLI_PATH emulators:exec --project demo-concert-reception-product --config tests/emulator/artifacts/device-reenrollment-trial.firebase.json --only auth,database 'pnpm exec playwright test --config poc/device-reenrollment/playwright.config.mjs'
```

通常の認可試験とは別プロセスで実行する。既に9291・9100ポートでエミュレーターが動作している場合は、試験に先立って対象を確認する。
