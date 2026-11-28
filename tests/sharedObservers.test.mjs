import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

function load(path, names, globals = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(/^import .*;\r?$/gm, "").replace(/^export /gm, "");
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(globals), `${code}\nreturn { ${names} };`)(...Object.values(globals));
}

test("navigation updates invalidate pending loads and unsubscribe cleanly", async () => {
  const window = new EventTarget();
  const { navigationDataRequest, subscribeNavigationData, NAVIGATION_DATA_CHANGED } = load(
    "../src/components/navigation/navigationEvents.ts",
    "navigationDataRequest, subscribeNavigationData, NAVIGATION_DATA_CHANGED", { window });
  const request = navigationDataRequest();
  const applied = [];
  const unsubscribe = subscribeNavigationData(data => { request.changed(); applied.push(data); });
  let resolve;
  const pending = request.load(() => new Promise(done => { resolve = done; }), data => applied.push(data));
  const event = new Event(NAVIGATION_DATA_CHANGED);
  event.detail = "latest";
  window.dispatchEvent(event);
  resolve("stale");
  await pending;
  assert.deepEqual(applied, ["latest"]);
  unsubscribe();
  window.dispatchEvent(event);
  request.dispose();
  await request.load(async () => "unmounted", data => applied.push(data));
  assert.deepEqual(applied, ["latest"]);
});

test("only the latest navigation load applies", async () => {
  const { navigationDataRequest } = load("../src/components/navigation/navigationEvents.ts", "navigationDataRequest");
  const request = navigationDataRequest();
  const applied = [];
  let resolve;
  const pending = request.load(() => new Promise(done => { resolve = done; }), value => applied.push(value));
  await request.load(async () => "new", value => applied.push(value));
  resolve("old");
  await pending;
  assert.deepEqual(applied, ["new"]);
});

test("size observation preserves content/client measurements and disconnects", () => {
  const observers = [];
  class ResizeObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(element) { this.element = element; }
    disconnect() { this.disconnected = true; }
  }
  const { observeElementSize } = load("../src/utils/elementSize.ts", "observeElementSize", { ResizeObserver });
  const element = { clientWidth: 120, clientHeight: 80 };
  const content = [], client = [];
  const stopContent = observeElementSize(element, size => content.push(size));
  const stopClient = observeElementSize(element, size => client.push(size), { box: "client", measureImmediately: true });
  assert.deepEqual(content, []);
  assert.deepEqual(client, [{ width: 120, height: 80 }]);
  for (const observer of observers) observer.callback([{ contentRect: { width: 100, height: 60 } }]);
  assert.deepEqual(content, [{ width: 100, height: 60 }]);
  assert.deepEqual(client[1], { width: 120, height: 80 });
  stopContent(); stopClient();
  assert.ok(observers.every(observer => observer.disconnected));
});

test("horizontal overflow responds to content changes and releases both observers", () => {
  const observers = [];
  class Observer {
    constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
    observe(element) { this.targets.push(element); }
    disconnect() { this.disconnected = true; }
  }
  let overflow, cleanup;
  const { useHorizontalOverflow } = load("../src/hooks/useHorizontalOverflow.ts", "useHorizontalOverflow", {
    ResizeObserver: Observer, MutationObserver: Observer,
    useState: () => [false, value => { overflow = value; }],
    useLayoutEffect: effect => { cleanup = effect(); },
  });
  const element = { scrollWidth: 101, clientWidth: 100, parentElement: {} };
  useHorizontalOverflow(element);
  assert.equal(overflow, false);
  assert.deepEqual(observers[0].targets, [element, element.parentElement]);
  element.scrollWidth = 150;
  observers[1].callback();
  assert.equal(overflow, true);
  element.clientWidth = 160;
  observers[0].callback();
  assert.equal(overflow, false);
  cleanup();
  assert.ok(observers.every(observer => observer.disconnected));
});
