import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { rustEnvironment } from '../scripts/rust-toolchain.mjs';

test('Rust compiler and Cargo subcommands use the project toolchain', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const channel = readFileSync(path.join(root, 'rust-toolchain.toml'), 'utf8')
    .match(/^channel\s*=\s*"([^"]+)"/m)[1];
  const env = rustEnvironment();
  for (const [command, args] of [
    ['rustc', ['--version']],
    ['cargo', ['--version']],
    ['cargo', ['clippy', '--version']],
    ['cargo', ['fmt', '--version']],
  ]) {
    const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const name = args[0] === 'clippy' ? 'cargo-clippy' : args[0] === 'fmt' ? 'rustfmt' : command;
    const executable = path.join(path.dirname(env.RUSTC), `${name}${process.platform === 'win32' ? '.exe' : ''}`);
    const expected = spawnSync(executable, ['--version'], { env, encoding: 'utf8', windowsHide: true });
    assert.ifError(expected.error);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(result.stdout.trim(), expected.stdout.trim());
  }
  assert.equal(env.RUSTUP_TOOLCHAIN, channel);
  assert.equal(env.CARGO_TARGET_DIR, path.join(root, 'src-tauri', 'target', `rust-${channel}`));
});
