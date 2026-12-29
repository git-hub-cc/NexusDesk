import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const [suite, ...args] = process.argv.slice(2);
const cases = new Map([
  ['performance', ['profile_pin_pixels', 'save_cost_samples']],
  ['android', ['file_transfers_round_trip_binary_directories_and_special_names',
    'installed_scrcpy_streams_h264_and_pcm_and_releases_its_forward']],
  ['stt', ['hardware_transcription']],
]);
const tests = cases.get(suite);
if (!tests || (args.length && !(suite === 'performance' && args.length === 1 && args[0] === '--release'))) {
  throw new Error('用法：check-optional.mjs performance [--release] | android | stt');
}

function blocked(reason) {
  console.error('BLOCKED', reason);
  process.exit(2);
}

const env = { ...process.env };
if (suite === 'android' && !env.NEXUSDESK_MIRROR_TEST_SERIAL?.trim()) {
  blocked('请用 NEXUSDESK_MIRROR_TEST_SERIAL 指定已授权的 Android 设备。');
}
if (suite === 'stt') {
  env.NEXUSDESK_STT_MODEL = path.resolve(env.NEXUSDESK_STT_MODEL || 'src-tauri/resources/stt-model');
  for (const file of ['model.int8.onnx', 'tokens.txt']) {
    if (!existsSync(path.join(env.NEXUSDESK_STT_MODEL, file))) blocked('语音模型目录缺少 ' + file);
  }
  if (!env.NEXUSDESK_STT_AUDIO || !existsSync(env.NEXUSDESK_STT_AUDIO)) {
    blocked('请用 NEXUSDESK_STT_AUDIO 指定 16 kHz 单声道 f32le 样例。');
  }
  env.NEXUSDESK_STT_AUDIO = path.resolve(env.NEXUSDESK_STT_AUDIO);
  if (!env.NEXUSDESK_STT_EXPECT?.trim()) blocked('请用 NEXUSDESK_STT_EXPECT 指定预期文字。');
}

// 仅选中指定用例，避免直接运行依赖父进程的测试夹具。
const result = spawnSync(process.execPath, [
  'scripts/run-rust-tests.mjs', '--lib', ...args, '--', '--ignored', '--show-output',
  '--test-threads=1', ...tests,
], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
if (result.error) throw result.error;
process.stdout.write(result.stdout);
if (result.status !== 0) process.exit(result.status ?? 1);
if (!result.stdout.includes('test result: ok. ' + tests.length + ' passed;')) {
  throw new Error('专项测试通过数与预期不符');
}
for (const name of tests) {
  if (!result.stdout.includes('::' + name + ' ... ok')) throw new Error('未确认用例通过：' + name);
}
