import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import assert from "node:assert/strict";

const source = fs.readFileSync(new URL("../src/features/codex/utils/codexExport.ts", import.meta.url), "utf8");
function load(invoke) {
  const context = { exports: {}, require: () => ({ invoke }) };
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  return context.exports.exportCodexMarkdown;
}

test("Markdown export awaits Rust and forwards the retained snapshot and correlations", async () => {
  const items = [{ id: -1000000000001, requestMessage: "snapshot" }];
  const operations = { "-1000000000001": { timeMs: 42 } };
  const exportMarkdown = load(async (command, args) => {
    assert.equal(command, "codex_export_markdown");
    assert.equal(args.items, items);
    assert.equal(args.operations, operations);
    return { content: "# Codex 请求记录\n", warnings: [] };
  });
  assert.deepEqual(await exportMarkdown(items, operations), { content: "# Codex 请求记录\n", warnings: [] });
});

test("Rust export errors propagate to the export UI", async () => {
  const exportMarkdown = load(async () => { throw new Error("导出失败"); });
  await assert.rejects(exportMarkdown([]), /导出失败/);
});
