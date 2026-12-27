import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import svgr from "vite-plugin-svgr";
import path from "path";
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;
const buildTimingWarningThresholdMs = 5000;

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  plugins: [react(), svgr()],
  define: {
    // Tauri 调试包也通过 vite build 生成前端。
    "import.meta.env.APP_DEBUG": JSON.stringify(command === "serve" || process.env.TAURI_ENV_DEBUG === "true"),
  },
  publicDir: false,
  build: {
    rolldownOptions: {
      input: {
        main: path.resolve(import.meta.dirname, "index.html"),
        nativeMenu: path.resolve(import.meta.dirname, "src/native-menu.html"),
      },
      onLog(level, log, defaultHandler) {
        if (
          level === "warn" &&
          log.code === "MODULE_LEVEL_DIRECTIVE" &&
          log.id?.replaceAll("\\", "/").endsWith("/node_modules/react-compiler-runtime/dist/index.js") &&
          log.message.includes('directive "use no memo"')
        ) {
          return;
        }
        if (level === "warn" && log.code === "PLUGIN_TIMINGS") {
          // Rolldown 在诊断文本中报告构建总耗时。
          const duration = log.message.match(/\bof this (\d+(?:\.\d+)?)(ms|s) build\b/);
          if (duration) {
            const buildTimeMs = Number(duration[1]) * (duration[2] === "s" ? 1000 : 1);
            if (buildTimeMs < buildTimingWarningThresholdMs) return;
          }
        }
        defaultHandler(level, log);
      },
    },
    // 桌面应用将资源打包在本地。
    chunkSizeWarningLimit: 5000,
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  // 为 Tauri 开发定制的 Vite 选项，仅在 `tauri dev` 或 `tauri build` 中生效。
  //
  // 1. 防止 Vite 遮盖 Rust 错误。
  clearScreen: false,
  // 2. Tauri 需要固定端口，端口不可用时直接失败。
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. 让 Vite 忽略监听 `src-tauri`。
      ignored: ["**/src-tauri/**"],
    },
  },
}));
