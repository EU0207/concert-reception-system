// 廃止端末の再申請に必要なRTDB照合を、ローカルViteとエミュレーターで確認する。
import base from '../../tests/emulator/playwright.config.mjs';

export default {
  ...base,
  testDir: '.',
  testMatch: 'reapplication.spec.mjs',
};
