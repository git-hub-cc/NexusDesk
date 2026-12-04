import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const tsc = require.resolve("typescript/bin/tsc");
const vite = join(dirname(require.resolve("vite/package.json")), "bin", "vite.js");

// 直接启动 CLI，避免 Windows 批处理在 Ctrl+C 后等待终止确认。
for (const args of [[tsc], [vite, "build", ...process.argv.slice(2)]]) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    break;
  }
}
