import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [executable, ...args] = process.argv.slice(2);
const resources = fileURLToPath(new URL('../src-tauri/resources/', import.meta.url));
const executableDir = path.dirname(executable);

// 将运行库放在 Cargo 实际启动的测试程序旁，优先于 Windows 系统目录加载。
for (const relativePath of [
  'runtime/DirectML.dll',
  'stt-runtime/sherpa-onnx-c-api.dll',
  'stt-runtime/onnxruntime.dll',
  'stt-runtime/onnxruntime_providers_shared.dll',
  'conpty-runtime/conpty.dll',
  'conpty-runtime/OpenConsole.exe',
]) {
  const source = path.join(resources, relativePath);
  const destination = path.join(executableDir, path.basename(relativePath));
  if (!existsSync(destination) || !readFileSync(source).equals(readFileSync(destination))) {
    copyFileSync(source, destination);
  }
}

const result = spawnSync(executable, args, {
  stdio: 'inherit',
  windowsHide: true,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
