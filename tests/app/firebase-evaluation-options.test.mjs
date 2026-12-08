// 起動時のFirebase接続は明示されたローカル架空環境だけに限定する。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluationFirebasePorts } from '../../src/app/firebase-evaluation-options.ts';

test('APP258 評価用Firebaseは明示ポートのあるループバックだけで接続できる', () => {
  const firebase = { projectId: 'demo-concert-reception-product', authDomain: 'localhost',
    databaseURL: 'https://demo-concert-reception-product-default-rtdb.firebaseio.com/' };
  const config = { environmentType: 'evaluation-firebase', firebase };
  assert.deepEqual(evaluationFirebasePorts(config, '127.0.0.1', '9397', '9206'), {
    emulatorAuthPort: 9397, emulatorDatabasePort: 9206,
  });

  for (const [input, host, auth, database] of [
    [config, 'example.invalid', '9397', '9206'],
    [config, '127.0.0.1', undefined, '9206'],
    [config, '127.0.0.1', '9397', '9397'],
    [config, '127.0.0.1', '9397', '443'],
    [{ ...config, environmentType: 'production' }, '127.0.0.1', '9397', '9206'],
    [{ ...config, firebase: { ...firebase, projectId: 'real-project' } }, '127.0.0.1', '9397', '9206'],
    [{ ...config, firebase: { ...firebase, authDomain: 'example.invalid' } }, '127.0.0.1', '9397', '9206'],
  ]) assert.equal(evaluationFirebasePorts(input, host, auth, database), undefined);
});
