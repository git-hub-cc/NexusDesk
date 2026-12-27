import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function rustChannel() {
  const config = readFileSync(path.join(root, 'rust-toolchain.toml'), 'utf8');
  const channel = config.match(/^channel\s*=\s*"([^"]+)"/m)?.[1];
  if (!channel) throw new Error('rust-toolchain.toml 缺少 channel');
  return channel;
}

export function rustTargetDirectory(channel = rustChannel()) {
  return path.join(root, 'src-tauri', 'target', `rust-${channel}`);
}

export function rustEnvironment() {
  const channel = rustChannel();
  const result = spawnSync('rustup', ['which', '--toolchain', channel, 'cargo'], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || '无法定位项目 Rust 工具链');
  const bin = path.dirname(result.stdout.trim());
  const env = { ...process.env };
  // Cargo 子命令也从 PATH 查找；仅使用 rustup run 不能阻止其他版本的 Clippy 抢先被找到。
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = `${bin}${path.delimiter}${env[pathKey] ?? ''}`;
  const executable = name => path.join(bin, `${name}${process.platform === 'win32' ? '.exe' : ''}`);
  env.RUSTC = executable('rustc');
  env.RUSTDOC = executable('rustdoc');
  env.RUSTUP_TOOLCHAIN = channel;
  // 与此前由系统工具链生成的缓存隔离，各项目脚本共享此目录。
  env.CARGO_TARGET_DIR = rustTargetDirectory(channel);
  return env;
}
