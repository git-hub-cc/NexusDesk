import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

async function loadShortcuts(testName) {
  const source = readFileSync(new URL("../src/hooks/useShortcuts.ts", import.meta.url), "utf8").replace(/^import .*;$/gm, "");
  const compiled = ts.transpileModule("const { useEffect, useWorkspaceStore, flushPendingWrites, navigator, window, Element } = globalThis.__shortcutTest;\n" + source,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}#${testName}`);
}

test("save shortcut prevents native saving on Windows and macOS and ignores composition", async () => {
  let handler;
  let saves = 0;
  let platform = "Win32";
  const focused = {};
  globalThis.__shortcutTest = {
    useEffect: fn => fn(),
    useWorkspaceStore: { getState() { throw new Error("Save must not navigate"); } },
    flushPendingWrites: async () => { saves++; },
    navigator: { get platform() { return platform; } },
    window: { addEventListener: (name, fn, capture) => { if (name === "keydown" && !capture) handler = fn; } },
  };
  try {
    const { useShortcuts } = await loadShortcuts("save");
    useShortcuts(() => {}, () => {});
    for (const mac of [false, true]) {
      platform = mac ? "MacIntel" : "Win32";
      let prevented = false;
      handler({ key: "s", ctrlKey: !mac, metaKey: mac, preventDefault() { prevented = true; }, target: focused });
      assert.equal(prevented, true);
    }
    assert.equal(saves, 2);
    handler({ key: "s", ctrlKey: true, isComposing: true });
    assert.equal(saves, 2);
  } finally {
    delete globalThis.__shortcutTest;
  }
});

test("double Shift works before a terminal consumes keyboard events", async () => {
  const captureListeners = new Map();
  const otherListeners = new Map();
  let searches = 0;
  let timeStamp = 0;
  class Target {
    closest(selector) {
      assert.equal(selector, ".dialog-shell:not([data-allow-double-shift])");
      return this.dialog && !this.allowDoubleShift ? this : null;
    }
  }
  const target = new Target();
  globalThis.__shortcutTest = {
    useEffect: fn => fn(),
    Element: Target,
    window: {
      addEventListener(name, fn, capture) { (capture ? captureListeners : otherListeners).set(name, fn); },
    },
  };

  try {
    const { useShortcuts } = await loadShortcuts("search");
    useShortcuts(() => searches++, () => {});
    const key = (type, options = {}) => {
      timeStamp += 60;
      captureListeners.get(type)({ type, key: "Shift", code: "ShiftLeft", timeStamp, target, preventDefault() {}, ...options });
    };
    const tap = options => { key("keydown", options); key("keyup", options); };
    tap(); tap();
    assert.equal(searches, 1);

    for (const interrupt of [
      () => { key("keydown"); key("keydown", { key: "A" }); key("keyup"); },
      () => { key("keydown"); key("keydown", { repeat: true }); timeStamp += 300; key("keyup"); },
      () => tap({ metaKey: true }),
      () => tap({ isComposing: true }),
      () => { captureListeners.get("compositionstart")(); },
      () => { otherListeners.get("blur")(); },
      () => { target.dialog = true; tap(); target.dialog = false; },
    ]) {
      otherListeners.get("blur")();
      tap();
      interrupt();
      tap();
      assert.equal(searches, 1);
    }

    otherListeners.get("blur")();
    target.dialog = true;
    tap(); tap();
    assert.equal(searches, 1);
    target.allowDoubleShift = true;
    tap(); tap();
    assert.equal(searches, 2);
  } finally {
    delete globalThis.__shortcutTest;
  }
});
