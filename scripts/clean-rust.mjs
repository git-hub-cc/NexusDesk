import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rustTargetDirectory } from './rust-toolchain.mjs';

function directorySize(directory) {
  let bytes = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) bytes += directorySize(file);
    else if (entry.isFile()) bytes += lstatSync(file).size;
  }
  return bytes;
}

function clean() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const names = args.filter(arg => arg !== '--apply');
  if (names.some(name => !/^[a-z0-9][a-z0-9._-]*$/i.test(name) || name.endsWith('.'))) {
    throw new Error('用法：npm run clean:rust -- [--apply] [target 下的目录名…]');
  }

  const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  const target = path.join(root, 'src-tauri', 'target');
  const current = path.basename(rustTargetDirectory());
  if (names.some(name => name.toLowerCase() === current.toLowerCase())) {
    throw new Error(`请保留当前工具链缓存 ${current}`);
  }
  if (!existsSync(target)) {
    console.log('没有 Rust 构建目录。');
    return;
  }
  if (!lstatSync(target).isDirectory() || realpathSync(target) !== target) {
    throw new Error(`Rust 构建目录不在项目的预期位置：${target}`);
  }

  const entries = readdirSync(target, { withFileTypes: true });
  const selected = names.length === 0
    ? entries.filter(entry => entry.isDirectory() && entry.name !== current &&
      /^rust-\d+\.\d+\.\d+$/.test(entry.name)).map(entry => entry.name)
    : [...new Set(names)];
  const directories = [];
  for (const name of selected) {
    const entry = entries.find(item => item.name === name);
    if (!entry) continue;
    const directory = path.join(target, name);
    if (!entry.isDirectory() || !lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) {
      throw new Error(`只支持清理 target 下的实体目录：${name}`);
    }
    directories.push(directory);
  }

  if (directories.length === 0) {
    console.log('没有匹配的 Rust 构建目录。');
    return;
  }
  for (const directory of directories) {
    const size = (directorySize(directory) / 1024 ** 3).toFixed(2);
    if (apply) rmSync(directory, { recursive: true, maxRetries: 3 });
    console.log(`${apply ? '已清理' : '可清理'} ${path.basename(directory)} (${size} GiB)`);
  }
}

try {
  clean();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
