import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
import assert from "node:assert/strict";

const source = fs.readFileSync(new URL("../src/utils/logging.ts", import.meta.url), "utf8");
const script = ts.transpileModule(source.replaceAll("import.meta.env.APP_DEBUG", "false"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

test("diagnostic export waits for an existing console write and drains every pending batch", async () => {
  const timers = new Map();
  let nextTimer = 0;
  const writes = [];
  let finishFirst;
  const console = Object.fromEntries(["log", "info", "warn", "error", "debug", "trace"].map(level => [level, () => {}]));
  const context = {
    exports: {}, console,
    performance: { now: () => 0 },
    document: { visibilityState: "visible" },
    window: {
      location: { href: "tauri://localhost", pathname: "/" },
      addEventListener() {},
      setInterval() { assert.fail("空闲时不应有固定定时器"); },
      setTimeout(callback, delay) {
        assert.equal(delay, 250);
        const id = ++nextTimer;
        timers.set(id, callback);
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
    },
    require: () => ({
      isTauri: () => true,
      invoke: (command, args) => {
        assert.equal(command, "write_console_logs");
        writes.push(args.entries);
        return writes.length === 1 ? new Promise(resolve => { finishFirst = resolve; }) : Promise.resolve();
      },
    }),
  };
  vm.runInNewContext(script, context);
  for (let index = 0; index < 150; index++) console.info(`entry ${index}`);
  assert.equal(timers.size, 1);
  [...timers.values()][0]();
  let completed = false;
  const exporting = context.exports.flushConsoleLogs().then(() => { completed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  finishFirst();
  await exporting;
  assert.equal(writes.length, 2);
  assert.equal(writes.flat().length, 151);
  assert.ok(writes.every(batch => batch.length <= 100));
  assert.equal(writes.flat().at(-1).message, "entry 149");
  assert.equal(timers.size, 0);
  console.info("next batch");
  assert.equal(timers.size, 1);
});

test("browser log export flush does not invoke desktop commands", async () => {
  const context = { exports: {}, require: () => ({ isTauri: () => false, invoke: () => assert.fail() }) };
  vm.runInNewContext(script, context);
  await context.exports.flushConsoleLogs();
});
