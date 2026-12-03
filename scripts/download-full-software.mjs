import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { parse } from "yaml";

const root = process.env.NEXUSDESK_SOURCE_ROOT || fileURLToPath(new URL("../", import.meta.url));
const lockPath = join(root, "release/software-lock.json");
const cache = join(process.env.RUNNER_TEMP || join(root, "release"), "software-cache");
const packages = [
  { name: "adb", id: "Google.PlatformTools", entry: "adb.exe", type: "zip" },
  { name: "scrcpy", id: "Genymobile.scrcpy", entry: "scrcpy.exe", type: "zip" },
  { name: "ffmpeg", id: "yt-dlp.FFmpeg", entry: "bin/ffmpeg.exe", type: "zip" },
  { name: "yt-dlp", id: "yt-dlp.yt-dlp", entry: "yt-dlp.exe", type: "portable" },
  { name: "libreoffice", id: "TheDocumentFoundation.LibreOffice", entry: "libreoffice.msi", type: "msi" },
];
const codexVersion = "0.173.0";
const codexTag = `rust-v${codexVersion}`;
const codexRelease = `https://github.com/openai/codex/releases/tag/${codexTag}`;
const codexPackage = {
  name: "codex",
  id: "OpenAI.Codex",
  entry: "bin/codex.exe",
  type: "tar.zst",
  version: codexVersion,
  url: `https://github.com/openai/codex/releases/download/${codexTag}/codex-package-x86_64-pc-windows-msvc.tar.zst`,
  sha256: "8f26052c4bd12f052ea444fb024ebcfacb7f17f9ae1e66ca40c7c9402b03ba6c",
  manifest: codexRelease,
};

export async function request(url, json = false, accept = "application/vnd.github+json") {
  const isGitHubApi = new URL(url).hostname === "api.github.com";
  const headers = { "User-Agent": "NexusDesk-release", Accept: isGitHubApi ? accept : "*/*" };
  if (isGitHubApi && process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    let delay = 1000 * 2 ** attempt;
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(20 * 60 * 1000) });
      if (!response.ok) {
        const rateLimited = response.status === 429 || (response.status === 403
          && (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0"));
        if (rateLimited) {
          const retryAfter = response.headers.get("retry-after");
          const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000 - Date.now();
          const retryDelay = retryAfter === null ? NaN
            : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
          delay = Math.max(delay, Number.isFinite(retryDelay) ? retryDelay : reset > 0 ? reset : 60000);
        }
        await response.body?.cancel();
        const error = new Error(`HTTP ${response.status}: ${url}`);
        if (!rateLimited && response.status < 500) throw Object.assign(error, { retryable: false });
        throw error;
      }
      return json ? await response.json() : response;
    } catch (error) {
      if (attempt === 2 || error.retryable === false) throw error;
      console.warn(`请求失败，${Math.ceil(delay / 1000)} 秒后重试：${url}`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export function selectInstaller(manifest, type) {
  const installers = manifest.Installers.map(item => ({ ...manifest, ...item }));
  const selected = installers.find(item => item.Architecture === "x64" && item.InstallerType === type)
    || installers.find(item => item.Architecture === "neutral" && item.InstallerType === type);
  if (!selected || !/^[a-f\d]{64}$/i.test(selected.InstallerSha256)
      || !selected.InstallerUrl.startsWith("https://")) {
    throw new Error(`${manifest.PackageIdentifier} 缺少可校验的 Windows x64 ${type} 发行包`);
  }
  return selected;
}

async function resolvePackages() {
  const snapshot = await request("https://api.github.com/repos/microsoft/winget-pkgs/commits/HEAD", true);
  const resolved = [];
  for (const pkg of packages) {
    const path = `manifests/${pkg.id[0].toLowerCase()}/${pkg.id.replaceAll(".", "/")}`;
    const base = `https://api.github.com/repos/microsoft/winget-pkgs/contents/${path}`;
    const versions = (await request(`${base}?ref=${snapshot.sha}`, true))
      .filter(item => item.type === "dir" && /^(?:\d+(?:\.\d+)*|N-\d+-g[a-f\d]+-\d{8})$/.test(item.name))
      .sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }));
    if (!versions.length) throw new Error(`${pkg.id} 没有正式发行版本`);
    const files = await request(`${base}/${encodeURIComponent(versions[0].name)}?ref=${snapshot.sha}`, true);
    const installerFile = files.find(item => item.name.endsWith(".installer.yaml"));
    if (!installerFile) throw new Error(`${pkg.id} 缺少安装清单`);
    const manifestUrl = `${base}/${encodeURIComponent(versions[0].name)}/${encodeURIComponent(installerFile.name)}?ref=${snapshot.sha}`;
    const manifest = parse(await (await request(manifestUrl, false, "application/vnd.github.raw+json")).text());
    const installer = selectInstaller(manifest, pkg.type);
    resolved.push({ ...pkg, version: String(manifest.PackageVersion), url: installer.InstallerUrl,
      sha256: installer.InstallerSha256.toLowerCase(), manifest: installerFile.html_url });
  }
  const git = await request("https://api.github.com/repos/git-for-windows/git/releases/latest", true);
  const asset = git.assets.find(item => /^PortableGit-.*-64-bit\.7z\.exe$/.test(item.name));
  if (!asset || !/^sha256:[a-f\d]{64}$/i.test(asset.digest || "")) {
    throw new Error("Git 最新发行缺少带 SHA256 的 x64 PortableGit 资产");
  }
  resolved.push({ name: "git", id: "Git.Git", entry: "cmd/git.exe", type: "7z",
    version: git.tag_name, url: asset.browser_download_url, sha256: asset.digest.slice(7).toLowerCase(),
    manifest: git.html_url });
  // 手动补发使用当前下载脚本，安装包仍按目标标签的目录结构构建。
  const packaging = await readFile(join(root, "scripts/package-windows.mjs"), "utf8")
    .catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  if (packaging?.includes("codex/codex-x86_64-pc-windows-msvc.exe")) {
    resolved.push({
      ...codexPackage,
      entry: "codex-x86_64-pc-windows-msvc.exe",
      type: "zip",
      url: `https://github.com/openai/codex/releases/download/${codexTag}/codex-x86_64-pc-windows-msvc.exe.zip`,
      sha256: "ed468a3dd2e32167bfe9b15908bd7d1ca1644ea6ba75dea033cd0aafc535b664",
    });
  } else if (packaging === null || packaging.includes("codex/bin/codex.exe")) {
    resolved.push(codexPackage);
  }
  await mkdir(dirname(lockPath), { recursive: true });
  await writeFile(lockPath, JSON.stringify({ wingetCommit: snapshot.sha, packages: resolved }, null, 2) + "\n", "utf8");
  if (process.env.GITHUB_OUTPUT) {
    const key = createHash("sha256").update(resolved.map(pkg => pkg.sha256).join("\n")).digest("hex");
    await appendFile(process.env.GITHUB_OUTPUT, `cache-key=${key}\n`, "utf8");
  }
  console.log(resolved.map(pkg => `${pkg.name}: ${pkg.version}`).join("\n"));
}

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function findEntries(directory, entry) {
  const matches = [];
  if (await stat(join(directory, entry)).then(item => item.isFile()).catch(() => false)) matches.push(directory);
  for (const child of await readdir(directory, { withFileTypes: true })) {
    if (child.isDirectory()) matches.push(...await findEntries(join(directory, child.name), entry));
  }
  return matches;
}

async function downloadPackages() {
  if (process.platform !== "win32") throw new Error("软件准备步骤仅支持 Windows");
  const lock = JSON.parse(await readFile(lockPath, "utf8"));
  await mkdir(cache, { recursive: true });
  for (const pkg of lock.packages) {
    const archive = join(cache, `${pkg.sha256}.download`);
    if (await sha256(archive).catch(() => "") !== pkg.sha256) {
      console.log(`正在下载 ${pkg.name} ${pkg.version}`);
      const temporary = `${archive}.partial`;
      const response = await request(pkg.url);
      await pipeline(response.body, createWriteStream(temporary));
      if (await sha256(temporary) !== pkg.sha256) throw new Error(`${pkg.name} SHA256 校验失败`);
      await rename(temporary, archive);
    }
    const target = join(root, "src-tauri/resources/software", pkg.name);
    await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    if (pkg.type === "portable" || pkg.type === "msi") {
      await cp(archive, join(target, pkg.entry));
    } else {
      const unpacked = join(cache, `unpacked-${pkg.name}`);
      await rm(unpacked, { recursive: true, force: true });
      const options = { stdio: "inherit", windowsHide: true };
      let result;
      if (pkg.type === "tar.zst") {
        await mkdir(unpacked, { recursive: true });
        const tar = join(unpacked, "package.tar");
        await pipeline(createReadStream(archive), createZstdDecompress(), createWriteStream(tar));
        result = spawnSync("tar.exe", ["-xf", tar, "-C", unpacked], options);
      } else {
        result = spawnSync("7z", ["x", archive, `-o${unpacked}`, "-y"], options);
      }
      if (result.error || result.status !== 0) throw new Error(`${pkg.name} 解压失败：${result.error || result.status}`);
      const directories = await findEntries(unpacked, pkg.entry);
      if (directories.length !== 1) throw new Error(`${pkg.name} 目录结构不符合预期`);
      if (pkg.type === "tar.zst") await rm(join(unpacked, "package.tar"));
      await cp(directories[0], target, { recursive: true });
      await rm(unpacked, { recursive: true, force: true });
    }
    if (pkg.id === "OpenAI.Codex") {
      const ref = encodeURIComponent(`rust-v${pkg.version}`);
      for (const file of ["LICENSE", "NOTICE"]) {
        const url = `https://api.github.com/repos/openai/codex/contents/${file}?ref=${ref}`;
        const response = await request(url, false, "application/vnd.github.raw+json");
        await writeFile(join(target, file), await response.text(), "utf8");
      }
    }
    console.log(`已准备 ${pkg.name}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes("--resolve")) await resolvePackages();
    else await downloadPackages();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
