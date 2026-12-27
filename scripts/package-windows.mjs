import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, copyFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { rustEnvironment } from "./rust-toolchain.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const tauriCli = require.resolve("@tauri-apps/cli/tauri.js");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const rustEnv = rustEnvironment();
const editions = process.argv.slice(2);
const requested = editions.length ? editions : ["base", "models", "online"];
const modelConfigs = [
  "src-tauri/tauri.ocr.conf.json",
  "src-tauri/tauri.model.conf.json",
];
const configs = new Map([
  ["base", ["src-tauri/tauri.base.conf.json"]],
  ["models", modelConfigs],
  ["online", [...modelConfigs, "src-tauri/tauri.online.conf.json"]],
  ["full", [...modelConfigs, "src-tauri/tauri.full.conf.json"]],
]);
const softwareDirectory = join(root, "src-tauri", "resources", "software");
const softwareFiles = [
  "adb/adb.exe", "adb/AdbWinApi.dll", "adb/AdbWinUsbApi.dll",
  "scrcpy/scrcpy.exe", "scrcpy/scrcpy-server",
  "ffmpeg/bin/ffmpeg.exe", "ffmpeg/bin/ffprobe.exe",
  "yt-dlp/yt-dlp.exe", "git/cmd/git.exe",
  "codex/bin/codex.exe", "codex/bin/codex-exec-server.exe", "codex/codex-package.json",
  "codex/codex-path/rg.exe", "codex/codex-resources/codex-command-runner.exe",
  "codex/codex-resources/codex-windows-sandbox-setup.exe", "codex/LICENSE", "codex/NOTICE",
];

function validateSoftware() {
  const missing = softwareFiles.filter(file => !existsSync(join(softwareDirectory, file)));
  if (missing.length) {
    throw new Error(`完整版本缺少软件文件：${missing.join("、")}。请按 README 将完整发行目录放入 ${softwareDirectory}`);
  }
}
const revision = "2365baeacb507f821a0c8120fcee3d484dba7a07";
const modelDirectory = join(root, "src-tauri", "resources", "stt-model");
const outputDirectory = join(root, "release");
const files = [
  { name: "model.int8.onnx", size: 239_233_841 },
  { name: "tokens.txt", size: 315_894 },
];

async function ensureModel() {
  mkdirSync(modelDirectory, { recursive: true });
  for (const file of files) {
    const destination = join(modelDirectory, file.name);
    if (existsSync(destination) && statSync(destination).size === file.size) continue;
    const url = `https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/${revision}/${file.name}`;
    let response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(30 * 60 * 1000) });
    } catch (error) {
      throw new Error(`无法连接 Hugging Face 下载 ${file.name}：${error.message}`, { cause: error });
    }
    if (!response.ok || !response.body) throw new Error(`下载 ${file.name} 失败：HTTP ${response.status}`);
    const temporary = `${destination}.partial`;
    try {
      await pipeline(response.body, createWriteStream(temporary));
      if (statSync(temporary).size !== file.size) throw new Error(`${file.name} 文件大小不符，下载未完成`);
      renameSync(temporary, destination);
    } catch (error) {
      if (existsSync(temporary)) require("node:fs").unlinkSync(temporary);
      throw error;
    }
  }
}

function runTauri(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tauriCli, ...args], { cwd: root, env: rustEnv, stdio: "inherit", windowsHide: true });
    child.on("error", reject);
    child.on("exit", code => code === 0 ? resolve() : reject(new Error(`tauri ${args.join(" ")} 退出，代码 ${code}`)));
  });
}

function copyInstaller(label) {
  const bundleDirectory = join(rustEnv.CARGO_TARGET_DIR, "release", "bundle", "nsis");
  const installer = readdirSync(bundleDirectory)
    .filter(name => name.endsWith("-setup.exe"))
    .sort((left, right) => statSync(join(bundleDirectory, right)).mtimeMs - statSync(join(bundleDirectory, left)).mtimeMs)[0];
  if (!installer) throw new Error("没有找到 Tauri NSIS 安装包");
  mkdirSync(outputDirectory, { recursive: true });
  const destination = join(outputDirectory, `NexusDesk-${version}-${label}.exe`);
  const source = join(bundleDirectory, installer);
  copyFileSync(source, destination);
  console.log(`已生成 ${destination}`);
}

try {
  if (requested.some(edition => !configs.has(edition))) {
    throw new Error("安装包类型必须为 base、models、online 或 full");
  }
  if (requested.includes("full")) {
    validateSoftware();
    await new Promise((resolve, reject) => {
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "prepare-full-software.ps1")], { cwd: root, stdio: "inherit", windowsHide: true });
      child.on("error", reject);
      child.on("exit", code => code === 0 ? resolve() : reject(new Error(`准备完整版本软件包失败：${code}`)));
    });
  }
  for (const edition of new Set(requested)) {
    if (edition !== "base") await ensureModel();
    await runTauri(["build", ...configs.get(edition).flatMap(config => ["--config", config])]);
    copyInstaller(edition);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
