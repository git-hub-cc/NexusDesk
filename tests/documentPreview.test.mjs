import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/editor/documents/DocumentPreview.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source.replace("function PdfPreview(", "export function PdfPreview("), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function setup() {
  const slots = [];
  let cursor = 0;
  let pending = [];
  let reads = 0;
  let destroyed = 0;
  const document = { numPages: 3 };
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useEffect(effect, dependencies) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
        pending.push(() => {
          previous?.cleanup?.();
          slots[index] = { dependencies, cleanup: effect() };
        });
      }
    },
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@tauri-apps/api/core": { invoke: async () => {} },
    "@tauri-apps/plugin-opener": { openPath: async () => {} },
    "lucide-react": {},
    "@/utils/api": { fsApi: { readBinaryFile: async () => { reads++; return [37, 80, 68, 70]; } } },
    "@/features/workspace/utils/remote": { isRemotePath: path => path.startsWith("sftp://") },
    "@/utils/elementSize": {},
    "@/features/documents/utils/pdfPreview": {},
    "@/features/documents/utils/spreadsheetPreview": {},
    "@/hooks/usePersistentState": {},
    "@/stores/workspaceStore": { useWorkspaceStore: selector => selector({ rootPath: "project" }) },
    "@/utils/paths": {},
    "pdfjs-dist": { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve(document), destroy: async () => { destroyed++; } }) },
    "pdfjs-dist/build/pdf.worker.min.mjs?url": { default: "worker.mjs" },
    "@e965/xlsx": { read: () => ({ SheetNames: ["Sheet1"], Sheets: { Sheet1: {} } }) },
  };
  const exports = {};
  new Function("require", "exports", compiled)(name => {
    assert.ok(name in modules, `Unexpected module: ${name}`);
    return modules[name];
  }, exports);
  return {
    render(path, active) {
      cursor = 0;
      const tree = exports.DocumentPreview({ path, active });
      const effects = pending;
      pending = [];
      effects.forEach(effect => effect());
      return tree;
    },
    close() { slots.forEach(slot => slot?.cleanup?.()); },
    get reads() { return reads; },
    get destroyed() { return destroyed; },
  };
}

function flatten(node) {
  if (Array.isArray(node)) return node.flatMap(flatten);
  return node && typeof node === "object" ? [node, ...flatten(node.props?.children)] : [];
}

test("切换标签保留同一 PDF 预览资源，后台暂停渲染，关闭时才释放", async () => {
  const preview = setup();
  preview.render("test.pdf", true);
  await new Promise(resolve => setImmediate(resolve));
  const findPdf = tree => flatten(tree).find(node => node.type?.name === "PdfPreview");
  const initial = findPdf(preview.render("test.pdf", true));
  assert.ok(initial);
  const inactive = findPdf(preview.render("test.pdf", false));
  assert.equal(inactive.props.resource, initial.props.resource);
  assert.equal(inactive.props.active, false);
  const restored = findPdf(preview.render("test.pdf", true));
  assert.equal(restored.props.resource, initial.props.resource);
  assert.equal(restored.props.active, true);
  assert.equal(preview.reads, 1);
  assert.equal(preview.destroyed, 0);
  assert.equal(initial.props.resource.signal.aborted, false);
  preview.close();
  assert.equal(preview.destroyed, 1);
  assert.equal(initial.props.resource.signal.aborted, true);
});

test("远程 PDF 和 XLSX 提示保存到本地，不发起二进制读取", async () => {
  for (const path of ["sftp://server/report.pdf", "sftp://server/report.xlsx"]) {
    const preview = setup();
    preview.render(path, true);
    await new Promise(resolve => setImmediate(resolve));
    const tree = preview.render(path, true);
    const alert = flatten(tree).find(node => node.props?.role === "alert");
    assert.ok(alert);
    assert.match(JSON.stringify(alert), /请先将文档保存到本地/);
    assert.equal(preview.reads, 0);
    preview.close();
  }
});

test("切换标签保留同一工作簿和表格组件，重新加载才替换资源", async () => {
  const preview = setup();
  preview.render("test.xlsx", true);
  await new Promise(resolve => setImmediate(resolve));
  const findSheet = tree => flatten(tree).find(node => node.type?.name === "SpreadsheetPreview");
  const initial = findSheet(preview.render("test.xlsx", true));
  assert.ok(initial);
  assert.equal(findSheet(preview.render("test.xlsx", false)).props.workbook, initial.props.workbook);
  const restored = preview.render("test.xlsx", true);
  assert.equal(findSheet(restored).props.workbook, initial.props.workbook);
  assert.equal(preview.reads, 1);
  const reload = flatten(restored).find(node => node.type === "button" && node.props.children?.includes?.("重新加载"));
  assert.ok(reload);
  reload.props.onClick();
  preview.render("test.xlsx", true);
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(findSheet(preview.render("test.xlsx", true)).props.workbook, initial.props.workbook);
  assert.equal(preview.reads, 2);
  preview.close();
});

test("PDF 恢复页内位置并支持输入页码跳转", () => {
  const slots = [];
  const values = new Map([["pdf.page:test.pdf", 5]]);
  let cursor = 0;
  let pending = [];
  let resize;
  let panelDrag;
  let scrollCallback;
  const scrolls = [];
  const host = {
    clientWidth: 800,
    scrollTop: 0,
    closest: () => null,
    scrollTo({ top }) { this.scrollTop = Math.min(top, 8500); scrolls.push(top); },
  };
  const effect = (callback, dependencies) => {
    const index = cursor++;
    const previous = slots[index];
    if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
      pending.push(() => {
        previous?.cleanup?.();
        slots[index] = { dependencies, cleanup: callback() };
      });
    }
  };
  const react = {
    useRef(initial) {
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useLayoutEffect: effect,
    useEffect: effect,
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@/hooks/usePersistentState": {
      storedNumber: (value, fallback) => value ?? fallback,
      useProjectUIState(_root, key, normalize) {
        return [normalize(values.get(key)), action => {
          values.set(key, typeof action === "function" ? action(normalize(values.get(key))) : action);
        }];
      },
    },
    "@/utils/paths": { pathKey: path => path },
    "@/features/documents/utils/pdfPreview": { pdfPageAtScrollOffset: (_pages, offset) => Math.floor((offset - 24) / 1000) + 1 },
  };
  const exports = {};
  class ResizeObserver {
    constructor(callback) { resize = callback; }
    observe() {}
    disconnect() {}
  }
  class IntersectionObserver {
    observe() {}
    disconnect() {}
  }
  const requestAnimationFrame = callback => { scrollCallback = callback; return 1; };
  const window = { addEventListener(_type, listener) { panelDrag = listener; }, removeEventListener() {} };
  new Function("require", "exports", "ResizeObserver", "IntersectionObserver", "requestAnimationFrame", "window", compiled)(
    name => modules[name] ?? {}, exports, ResizeObserver, IntersectionObserver,
    requestAnimationFrame, window,
  );
  const resource = { document: { numPages: 10 } };
  const render = active => {
    cursor = 0;
    const tree = exports.PdfPreview({ resource, active, root: "project", path: "test.pdf" });
    const getPageWidth = node => node.props.children.props.width;
    for (const node of flatten(tree)) {
      if (node.props?.["data-pdf-page"]) {
        const pageHeight = getPageWidth(node) === 1000 ? 1250 : 1000;
        node.props.ref({ offsetTop: 24 + (node.props["data-pdf-page"] - 1) * pageHeight, offsetHeight: pageHeight });
      }
      else if (node.props?.ref) node.props.ref.current = host;
    }
    const effects = pending;
    pending = [];
    effects.forEach(callback => callback());
    return tree;
  };
  render(false);
  assert.deepEqual(scrolls, []);
  render(true);
  assert.equal(host.scrollTop, 4000);
  host.scrollTop = 4400;
  render(false);
  render(true);
  assert.equal(host.scrollTop, 4400);
  const zoom = flatten(render(true)).find(node => node.props?.title === "放大");
  zoom.props.onClick();
  render(true);
  assert.equal(host.scrollTop, 4400);
  const firstPage = tree => flatten(tree).find(node => node.type?.name === "PdfPage").props;
  panelDrag({ detail: true });
  host.clientWidth = 1000;
  resize();
  const dragging = firstPage(render(true));
  assert.equal(dragging.width, 1000);
  assert.equal(dragging.renderWidth, 800);
  assert.equal(host.scrollTop, 5500);
  panelDrag({ detail: false });
  assert.equal(firstPage(render(true)).renderWidth, 1000);
  host.clientWidth = 800;
  resize();
  render(true);
  assert.equal(host.scrollTop, 4400);
  assert.deepEqual(scrolls, [4000, 5500, 4400]);

  const findInput = tree => flatten(tree).find(node => node.props?.["aria-label"] === "跳转页码");
  for (const input of ["", "0", "11", "2.5", "1e1", "10"]) {
    findInput(render(true)).props.onChange({ target: { value: input } });
    const form = flatten(render(true)).find(node => node.type === "form");
    form.props.onSubmit({ preventDefault() {} });
    assert.equal(findInput(render(true)).props.value, input === "10" ? 10 : 5);
  }
  assert.deepEqual(scrolls, [4000, 5500, 4400, 9000]);
  const scroll = flatten(render(true)).find(node => node.props?.onScroll).props.onScroll;
  scroll();
  scrollCallback();
  assert.equal(findInput(render(true)).props.value, 10);
  host.scrollTop = 7000;
  scroll();
  scrollCallback();
  assert.equal(findInput(render(true)).props.value, 8);
});
