import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rustEnvironment } from './rust-toolchain.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const production = path.join(root, 'src-tauri');
const project = path.join(production, 'target', 'test-host', 'project');
const host = path.join(project, 'src-tauri');

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) {
    fs.writeFileSync(file, content, 'utf8');
  }
}

function linkDirectory(source, destination) {
  if (!fs.existsSync(destination)) {
    fs.symlinkSync(source, destination, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

function copyDirectory(source, destination) {
  fs.mkdirSync(destination, { recursive: true });
  const names = new Set(fs.readdirSync(source));
  // 仅清理生成目录中已从原始源码删除的文件，避免留下过期模块。
  for (const name of fs.readdirSync(destination)) {
    if (!names.has(name)) fs.rmSync(path.join(destination, name), { recursive: true });
  }
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyDirectory(from, to);
    else if (!fs.existsSync(to) || !fs.readFileSync(from).equals(fs.readFileSync(to))) {
      fs.copyFileSync(from, to);
    }
  }
}

fs.mkdirSync(host, { recursive: true });
copyDirectory(path.join(production, 'src'), path.join(host, 'src'));
copyDirectory(path.join(production, 'tests'), path.join(host, 'tests'));
for (const entry of fs.readdirSync(production, { withFileTypes: true })) {
  if (['src', 'tests', 'target', 'gen'].includes(entry.name)) continue;
  const from = path.join(production, entry.name);
  const to = path.join(host, entry.name);
  if (entry.isDirectory()) linkDirectory(from, to);
  else fs.copyFileSync(from, to);
}
linkDirectory(path.join(root, 'src'), path.join(project, 'src'));
const fixtures = path.join(project, 'tests');
// 只链接夹具，避免 Node 测试发现器重复扫描仓库的脚本测试。
if (fs.existsSync(fixtures) && fs.lstatSync(fixtures).isSymbolicLink()) {
  fs.unlinkSync(fixtures);
}
fs.mkdirSync(fixtures, { recursive: true });
linkDirectory(path.join(root, 'tests', 'fixtures'), path.join(fixtures, 'fixtures'));
if (fs.existsSync(path.join(root, 'dist'))) {
  linkDirectory(path.join(root, 'dist'), path.join(project, 'dist'));
}

const mappings = JSON.parse(fs.readFileSync(path.join(production, 'tests', 'host.json'), 'utf8'));
for (const entry of mappings) {
  const file = entry.integration
    ? path.join(host, 'tests', 'generated', entry.source)
    : path.join(host, 'src', entry.source);
  let source = fs.readFileSync(path.join(host, 'src', entry.source), 'utf8');
  if (!entry.integration) source = fs.readFileSync(file, 'utf8');
  let addition;
  if (entry.helper) {
    addition = `\n${fs.readFileSync(path.join(production, entry.helper), 'utf8')}\n`;
  } else {
    const test = path.join(production, entry.test).replaceAll('\\', '/');
    if (!fs.existsSync(test)) throw new Error(`测试文件不存在：${test}`);
    addition = `\n#[cfg(${entry.windows ? 'all(test, windows)' : 'test'})]\n#[path = ${JSON.stringify(test)}]\nmod ${entry.module};\n`;
  }
  if (entry.scope) {
    // 当前唯一内联宿主位于 windows_impl，按下一顶层命令边界定位，避免解析 Rust 函数体。
    const boundary = '\n}\n\n#[tauri::command]';
    const offset = source.indexOf(boundary, source.indexOf(`mod ${entry.scope} {`));
    if (offset < 0) throw new Error(`找不到测试宿主模块边界：${entry.source}`);
    source = source.slice(0, offset) + addition + source.slice(offset);
  } else {
    source += addition;
  }
  write(file, source);
  if (entry.integration) {
    const integration = path.join(host, entry.integration);
    write(integration, `${fs.readFileSync(integration, 'utf8')}\n#[path = ${JSON.stringify(file.replaceAll('\\', '/'))}]\nmod browser_native;\n`);
  }
}

// 此函数在生产环境只用于 Windows，测试宿主还需在其他平台验证路径推导。
const document = path.join(host, 'src/commands/document_cmds.rs');
write(document, fs.readFileSync(document, 'utf8').replace(
  /#\[cfg\(windows\)\]\r?\nfn scoop_libreoffice_paths/,
  '#[cfg(any(windows, test))]\nfn scoop_libreoffice_paths',
));

const args = process.argv.slice(2);
if (!args.includes('--generate-only')) {
  const result = spawnSync('cargo', [
    'test', '--manifest-path', path.join(host, 'Cargo.toml'), ...args,
  ], { cwd: host, env: rustEnvironment(), stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
