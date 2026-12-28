import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

const [programArg, mode, ...extraArgs] = process.argv.slice(2);
assert(programArg && (!mode || mode === '--headless') && extraArgs.length === 0,
  '用法：npm run test:cli -- <待测程序路径> [--headless]');
const program = realpathSync(programArg);
const env = { ...process.env };
if (mode === '--headless') {
  delete env.NEXUSDESK_CLI_ENDPOINT;
  delete env.NEXUSDESK_CLI_WINDOW;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function run(args, expectedExit) {
  const result = spawnSync(program, args, { env, windowsHide: true, timeout: 40000 });
  if (result.error) throw result.error;
  const stdout = utf8.decode(result.stdout);
  const stderr = utf8.decode(result.stderr);
  const label = args.join(' ');
  assert.equal(result.status, expectedExit, `${label}\n${stderr}`);
  assert(!stdout.startsWith('\uFEFF') && !stderr.startsWith('\uFEFF'), `${label} 写入了 UTF-8 BOM`);
  if (expectedExit === 0) {
    assert.equal(stderr, '', label);
    assert(stdout.trim(), `${label} 缺少标准输出`);
    return stdout;
  }
  assert.equal(stdout, '', label);
  const error = JSON.parse(stderr);
  assert.equal(error.ok, false, label);
  return error.error.code;
}

const helpCases = [
  [[], ['music', 'video', 'job']],
  [['music'], ['library', 'import']],
  [['music', '--action', 'import'], ['--paths <!path[]>']],
  [['video'], ['library-list']],
  [['video', '--action', 'library-list'], ['--limit <uint=50>']],
  [['job'], ['get', 'wait']],
  [['job', '--action', 'wait'], ['--job-id <!str>', '--wait-ms <uint=30000>']],
];
for (const [args, markers] of helpCases) {
  const help = run([...args, '--help'], 0);
  for (const marker of markers) assert(help.includes(marker), `${args.join(' ')} 帮助缺少 ${marker}`);
}
console.log('CLI-01 通过：7 条根命令、模块和操作帮助');

if (mode === '--headless') {
  assert.equal(run(['music', '--action', 'player-list', '--json'], 3), 'DESKTOP_REQUIRED',
    '请在无桌面会话的独立测试账号中运行');
}
const list = ['video', '--action', 'library-list', '--limit'];
run([...list, '1'], 0);
const result = JSON.parse(run([...list, '1', '--json'], 0));
assert.equal(result.ok, true);
assert(Array.isArray(result.data.items) && result.data.items.length <= 1);
assert.deepEqual(JSON.parse(run([...list, '1', '--select', '/data/items'], 0)), result.data.items);
assert.equal(run([...list, 'abc', '--json'], 2), 'INVALID_ARGUMENT');
assert.equal(run([...list, '1', '--select', '/data/~2'], 2), 'INVALID_ARGUMENT');
assert.equal(run([...list, '1', '--select', '/data/nexusdeskRegressionMissing'], 1), 'NOT_FOUND');
console.log('CLI-02 通过：6 条输出协议与错误码检查');
