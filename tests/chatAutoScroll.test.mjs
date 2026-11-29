import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/chat/useChatAutoScroll.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function harness() {
  const listeners = new Map();
  const cleanups = [];
  const container = {
    scrollTop: 600, scrollHeight: 1000, clientHeight: 400, children: [],
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: name => listeners.delete(name),
  };
  const react = {
    useRef: current => ({ current }),
    useState: initial => [initial, () => {}],
    useCallback: callback => callback,
    useLayoutEffect: () => {},
    useEffect: callback => cleanups.push(callback()),
  };
  class Observer { observe() {} disconnect() {} }
  const exports = {};
  new Function("require", "exports", "ResizeObserver", "MutationObserver", "cancelAnimationFrame", code)(
    () => react, exports, Observer, Observer, () => {},
  );
  const hook = exports.useChatAutoScroll({ current: container }, [], false);
  return { container, hook, listeners, cleanup: () => cleanups.forEach(callback => callback()) };
}

test("代码块内部输入与滚动不关闭对话跟随，外层实际向上滚动才关闭", () => {
  const h = harness();
  const codeBlock = {};
  for (const [name, event] of [
    ["wheel", { deltaY: -100 }],
    ["touchmove", { touches: [{ clientY: 100 }] }],
    ["keydown", { key: "PageUp" }],
    ["scroll", {}],
  ]) {
    h.listeners.get(name)?.({ ...event, target: codeBlock });
    assert.equal(h.hook.conversationScroll.current.atBottom, true);
  }
  h.container.scrollTop = 400;
  h.listeners.get("scroll")({ target: h.container });
  assert.equal(h.hook.conversationScroll.current.atBottom, false);
  h.container.scrollTop = 600;
  h.listeners.get("scroll")({ target: h.container });
  assert.equal(h.hook.conversationScroll.current.atBottom, true);
  h.cleanup();
  assert.equal(h.listeners.size, 0);
});
