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

function monitor({ empty = false, path = "C:\\export.md", error = false } = {}) {
  const state = [];
  let cursor = 0;
  const writes = [];
  const dialogs = [];
  const items = empty ? [] : [{ id: 1, method: "POST", url: "/responses", startedAt: 1000, timeMs: 200, status: 200, requestBytes: 10, responseBytes: 20 }];
  const dependencies = {
    react: {
      useEffect() {},
      useState(initial) {
        const index = cursor++;
        if (!(index in state)) state[index] = index === 0 ? { items, operations: {} } : initial;
        return [state[index], value => { state[index] = typeof value === "function" ? value(state[index]) : value; }];
      },
    },
    "lucide-react": { Download: "svg", Trash2: "svg", X: "svg" },
    "@tauri-apps/plugin-dialog": { save: async options => { dialogs.push(options); return path; } },
    "@tauri-apps/api/core": { isTauri: () => true, invoke: async (command, args) => {
      if (error) throw new Error("磁盘写入失败");
      writes.push({ command, args });
    } },
    "@radix-ui/react-dialog": { Root: "div", Title: "h2", Close: "button", Description: "p" },
    "@/components/DialogShell": { DialogShell: "div" },
    "./NetworkInspector": { NetworkInspector: "div" },
    "@/utils/networkInspection": {},
    "./OperationTime": { OperationTime: "span" },
    "@/utils/codexProxy": {},
    "@/utils/codexExport": { exportCodexMarkdown: records => `# Codex 请求记录\n\n${records.length} 条请求\n` },
  };
  const context = { exports: {}, require: name => name in dependencies ? dependencies[name] : require(name) };
  vm.runInNewContext(js, context);
  const render = () => { cursor = 0; return context.exports.NetworkMonitor(); };
  function* nodes(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const item of node) yield* nodes(item); return; }
    yield node;
    yield* nodes(node.props?.children);
  }
  return {
    writes, dialogs,
    button: () => [...nodes(render())].find(node => node.props?.["aria-label"] === "导出请求"),
    status: () => [...nodes(render())].find(node => node.props?.role === "status" && typeof node.props.children === "string" && node.props.children)?.props.children,
    async export() {
      this.button().props.onClick();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test("export button disables empty capture and saves Markdown through the native save dialog", async () => {
  assert.equal(monitor({ empty: true }).button().props.disabled, true);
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
