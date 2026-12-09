// ローカルの架空環境に限ってFirebaseエミュレーターを選択する。

import type { AppConfig } from './config.ts';

interface LocalFirebasePorts {
  emulatorAuthPort: number;
  emulatorDatabasePort: number;
}

/** 起動設定と明示されたローカルポートが揃ったときだけ、評価用の接続先を返す。 */
export function evaluationFirebasePorts(
  config: AppConfig, hostname: string, authPort: string | undefined, databasePort: string | undefined,
): LocalFirebasePorts | undefined {
  const firebase = config.firebase;
  if (hostname !== '127.0.0.1' || config.environmentType !== 'evaluation-firebase' || !firebase
    || !firebase.projectId.startsWith('demo-') || firebase.authDomain !== 'localhost'
    || !new URL(firebase.databaseURL).hostname.startsWith(firebase.projectId + '-')) return;

  const emulatorAuthPort = Number(authPort), emulatorDatabasePort = Number(databasePort);
  if (![emulatorAuthPort, emulatorDatabasePort].every((port) => Number.isInteger(port) && port >= 1024 && port <= 65535)
    || emulatorAuthPort === emulatorDatabasePort) return;

  return { emulatorAuthPort, emulatorDatabasePort };
}
