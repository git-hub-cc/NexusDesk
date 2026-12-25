import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/editor/git/GitHistoryDialog.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function find(tree, predicate) {
  if (Array.isArray(tree)) return tree.map(child => find(child, predicate)).find(Boolean);
  if (!tree || typeof tree !== "object") return;
  return predicate(tree) ? tree : find(tree.props?.children, predicate);
}

async function historyDialog(directory = false) {
  const root = "C:/repo";
  const path = directory ? root : `${root}/b.md`;
  const commit = { id: "original", parents: [], message: "original", author: "test", time: 0 };
  const changes = ["a.md", "b.md"].map(path => ({ path, status: "修改" }));
  const states = [];
  const initialEffects = [];
  const reads = [];
  const writes = [];
  let index = 0;
  let mounted = false;
  const jsx = (type, props, key) => ({ type, props, key });
  const mocks = {
    react: {
      useState(initial) {
        const slot = index++;
        if (!(slot in states)) states[slot] = initial;
        return [states[slot], value => { states[slot] = typeof value === "function" ? value(states[slot]) : value; }];
      },
      useEffect(effect) { if (!mounted) initialEffects.push(effect); },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "./GitDiffEditor": { GitDiffEditor: "GitDiffEditor" },
    "@/utils/paths": { samePath: (left, right) => left === right, pathName: path => path.split("/").at(-1) },
    "@/utils/assets": { canReadAsText: () => true, isBinaryAsset: () => false },
    "@/utils/api": { gitApi: {
      pathHistory: async () => ({ root, entries: [{ commit, changes }] }),
      log: async () => [],
      revisionText: async (...args) => { reads.push(args); return "历史文本"; },
    } },
    "@/stores/workspaceStore": {
      async restoreLocalVersion(path, load) { writes.push([path, await load("gb18030")]); },
    },
  };
  const context = { exports: {}, require: name => mocks[name] ?? {} };
  vm.runInNewContext(compiled, context);
  const render = () => {
    index = 0;
    return context.exports.GitHistoryDialog({ path, directory, onClose() {} });
  };
  render();
  mounted = true;
  initialEffects.forEach(effect => effect());
  await new Promise(resolve => setImmediate(resolve));
  return { render, reads, writes, path, commit };
}

test("Git history can only restore the file opened from the tree while its diff is selected", async () => {
  const { render, reads, writes, path, commit } = await historyDialog();
  const diffButton = file => find(render(), node => node.type === "button" && node.key === file);
  const restore = () => find(render(), node => node.props.title === "恢复 b.md 到此版本");
  assert.equal(diffButton("b.md").props["aria-pressed"], true);
  assert.equal(restore().props.disabled, false);

  diffButton("a.md").props.onClick();
  assert.equal(restore().props.disabled, true);
  restore().props.onClick();
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);

  diffButton("b.md").props.onClick();
  restore().props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [["C:/repo", commit.id, "b.md", "gb18030"]]);
  assert.deepEqual(writes, [[path, "历史文本"]]);

  find(render(), node => node.type === "select").props.onChange({ target: { value: "utf16LeNoBom" } });
  restore().props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads[1], ["C:/repo", commit.id, "b.md", "utf16LeNoBom"]);
});

test("directory history shows diffs without offering to restore a file", async () => {
  const { render } = await historyDialog(true);
  const tree = render();
  assert.ok(find(tree, node => node.type === "GitDiffEditor"));
  assert.equal(find(tree, node => node.props.title?.endsWith("到此版本")), undefined);
  assert.equal(find(tree, node => node.type === "select"), undefined);
});
