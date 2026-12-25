import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { createRequire } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const source = fs.readFileSync(new URL("../src/components/NetworkMonitor.tsx", import.meta.url), "utf8");
const js = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

function monitor({ open = true, empty = false, path = "C:\\export.md", error = false, reportError = false } = {}) {
  const state = [];
  let cursor = 0;
  const writes = [];
  const dialogs = [];
  const items = empty ? [] : [{ id: 1, method: "POST", url: "/responses", startedAt: 1000, timeMs: 200, status: 200, requestBytes: 10, responseBytes: 20 }];
  const dependencies = {
    react: {
      useEffect() {},
      useLayoutEffect() {},
      useRef(initial) { return { current: initial }; },
      useState(initial) {
        const index = cursor++;
        if (!(index in state)) state[index] = index === 0 ? { items, operations: {} } : initial;
        return [state[index], value => { state[index] = typeof value === "function" ? value(state[index]) : value; }];
      },
    },
    "lucide-react": { FileDown: "file-down", LoaderCircle: "loader-circle", Trash2: "svg", X: "svg" },
    "@tauri-apps/plugin-dialog": { save: async options => { dialogs.push(options); return path; } },
    "@tauri-apps/api/core": { isTauri: () => true, invoke: async (command, args) => {
      if (error) throw new Error("磁盘写入失败");
      writes.push({ command, args });
      if (command === "codex_export_logs") return { fileCount: 8, sessionCount: 1, warnings: [] };
    } },
    "@radix-ui/react-dialog": { Root: "div", Title: "h2", Close: "button", Description: "p" },
    "@/components/DialogShell": { DialogShell: "div" },
    "./NetworkInspector": { NetworkInspector: "div" },
    "@/features/network/utils/networkInspection": { asRecord: value => value ?? {}, inspectMessage: () => ({ json: {} }), responseItems: () => [] },
    "./OperationTime": { OperationTime: "span" },
    "@/features/codex/utils/codexProxy": {},
    "@/utils/elementSize": { observeElementSize() { return () => {}; } },
    "@/utils/logging": { flushConsoleLogs: async () => {} },
    "@/features/codex/utils/codexExport": { exportCodexMarkdown: async records => {
      if (reportError) throw new Error("报告无法生成");
      return { content: `# Codex 请求记录\n\n${records.length} 条请求\n`, warnings: [] };
    } },
  };
  const context = { exports: {}, require: name => name in dependencies ? dependencies[name] : require(name) };
  vm.runInNewContext(js, context);
  const render = () => {
    cursor = 0;
    return context.exports.NetworkMonitor({ open, onToggle() {} });
  };
  function* nodes(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const item of node) yield* nodes(item); return; }
    yield node;
    yield* nodes(node.props?.children);
  }
  return {
    writes, dialogs,
    button: () => [...nodes(render())].find(node => node.props?.["aria-label"] === "导出请求"),
    logButton: () => [...nodes(render())].find(node => node.props?.["aria-label"] === "导出日志"),
    status: () => [...nodes(render())].find(node => node.props?.role === "status" && typeof node.props.children === "string" && node.props.children)?.props.children,
    async export() {
      this.button().props.onClick();
      await new Promise(resolve => setImmediate(resolve));
    },
    async exportLogs() {
      this.logButton().props.onClick();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test("only the active export shows a loading icon until it finishes", async () => {
  const view = monitor();
  const icons = () => [view.button(), view.logButton()].map(button => button.props.children[0].type);
  const request = view.export();
  assert.deepEqual(icons(), ["loader-circle", "file-down"]);
  await request;
  assert.deepEqual(icons(), ["file-down", "file-down"]);
  const logs = view.exportLogs();
  assert.deepEqual(icons(), ["file-down", "loader-circle"]);
  await logs;
  assert.deepEqual(icons(), ["file-down", "file-down"]);
});

test("request export saves Markdown through the native save dialog", async () => {
  const view = monitor();
  await view.export();
  assert.equal(view.dialogs[0].filters[0].extensions[0], "md");
  assert.match(view.dialogs[0].defaultPath, /^codex-requests-.*\.md$/);
  assert.equal(view.writes[0].command, "write_file");
  assert.equal(view.writes[0].args.path, "C:\\export.md");
  assert.match(view.writes[0].args.content, /^# Codex 请求记录/);
  assert.equal(view.status(), "已导出 1 条请求");
  assert.equal(view.button().props.disabled, false);
});

test("an empty panel hides request export and still exports logs as a ZIP", async () => {
  const view = monitor({ empty: true, path: "C:\\logs.zip" });
  assert.equal(view.button(), undefined);
  assert.equal(view.logButton().props.disabled, false);
  await view.exportLogs();
  assert.equal(view.dialogs[0].filters[0].extensions[0], "zip");
  assert.match(view.dialogs[0].defaultPath, /^codex-logs-.*\.zip$/);
  assert.equal(view.writes[0].command, "codex_export_logs");
  assert.equal(view.writes[0].args.context.startedAt, null);
  assert.equal(view.writes[0].args.path, "C:\\logs.zip");
  assert.match(view.status(), /8 个日志文件.*1 个 Codex 会话/);
});

test("log export cancellation and failure leave the button available", async () => {
  const canceled = monitor({ path: null });
  await canceled.exportLogs();
  assert.equal(canceled.writes.length, 0);
  assert.equal(canceled.logButton().props.disabled, false);
  const failed = monitor({ error: true });
  await failed.exportLogs();
  assert.match(failed.status(), /日志导出失败.*磁盘写入失败/);
  assert.equal(failed.logButton().props.disabled, false);
});

test("ZIP export continues when the Markdown report fails", async () => {
  const view = monitor({ reportError: true });
  await view.exportLogs();
  assert.equal(view.writes[0].command, "codex_export_logs");
  const { requestReport, requestReportWarnings } = view.writes[0].args.context;
  assert.match(requestReport, /报告生成失败/);
  assert.match(requestReportWarnings[0], /请求 ID 1.*报告无法生成/);
});

test("canceling export does not write and a write failure is visible and retryable", async () => {
  const canceled = monitor({ path: null });
  await canceled.export();
  assert.equal(canceled.writes.length, 0);
  assert.equal(canceled.status(), undefined);
  assert.equal(canceled.button().props.disabled, false);
  const failed = monitor({ error: true });
  await failed.export();
  assert.match(failed.status(), /导出失败.*磁盘写入失败/);
  assert.equal(failed.button().props.disabled, false);
});

test("the collapsed panel displays successful request and log export results", async () => {
  const view = monitor({ open: false });
  await view.export();
  assert.equal(view.status(), "已导出 1 条请求");
  await view.exportLogs();
  assert.match(view.status(), /8 个日志文件.*1 个 Codex 会话/);
});

test("the collapsed panel displays request and log export failures", async () => {
  const view = monitor({ open: false, error: true });
  await view.export();
  assert.match(view.status(), /导出失败.*磁盘写入失败/);
  await view.exportLogs();
  assert.match(view.status(), /日志导出失败.*磁盘写入失败/);
});
