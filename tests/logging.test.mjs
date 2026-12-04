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
  const intervals = new Map();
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
      setInterval(callback, interval) { intervals.set(interval, callback); },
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
  assert.deepEqual([...intervals.keys()], [250]);
  for (let index = 0; index < 150; index++) console.info(`entry ${index}`);
  intervals.get(250)();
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
});

test("browser log export flush does not invoke desktop commands", async () => {
  const context = { exports: {}, require: () => ({ isTauri: () => false, invoke: () => assert.fail() }) };
  vm.runInNewContext(script, context);
  await context.exports.flushConsoleLogs();
});
