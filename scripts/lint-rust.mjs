import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rustEnvironment } from './rust-toolchain.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const result = spawnSync('cargo', [
  'clippy', '--manifest-path', 'src-tauri/Cargo.toml',
  '--workspace', '--all-targets', '--all-features', '--locked', ...process.argv.slice(2),
], { cwd: root, env: rustEnvironment(), stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
