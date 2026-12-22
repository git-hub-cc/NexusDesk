const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

test('startup backgrounds match the application theme', () => {
  const read = file => fs.readFileSync(join(__dirname, '..', file), 'utf8');
  const theme = /--ide-bg:\s*#([\da-f]{6})\s*;/i.exec(read('src/base.css'))?.[1].toLowerCase();
  assert.ok(theme, 'base.css defines the IDE background');
  const htmlColor = /background-color:\s*#([\da-f]{6})\s*;/i.exec(read('index.html'))?.[1].toLowerCase();
  assert.equal(htmlColor, theme, 'the HTML startup background matches --ide-bg');
  const config = JSON.parse(read('src-tauri/tauri.conf.json'));
  const rgba = [...Buffer.from(theme, 'hex'), 255];
  assert.deepEqual(config.app.windows[0].backgroundColor, rgba, 'the Tauri window background matches --ide-bg');
  const nativeColor = /const\s+BACKGROUND:\s*u32\s*=\s*0x([\da-f]{6});/i.exec(read('src-tauri/src/commands/mod.rs'))?.[1].toLowerCase();
  assert.equal(nativeColor, theme, 'the Rust native palette background matches --ide-bg');
});

for (const scenario of ['frames', 'hidden', 'cancel']) {
  test(`window startup: ${scenario}`, () => {
    let id = 0, shown = 0;
    const frames = new Map(), timers = new Map();
    const context = {
      exports: {},
      requestAnimationFrame: fn => { frames.set(++id, fn); return id; },
      cancelAnimationFrame: id => frames.delete(id),
      setTimeout: fn => { timers.set(++id, fn); return id; },
      clearTimeout: id => timers.delete(id),
    };
    const source = fs.readFileSync(new URL('../src/utils/windowStartup.ts', `file://${__filename.replaceAll('\\', '/')}`), 'utf8');
    vm.runInNewContext(ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText, context);
    const cancel = context.exports.scheduleWindowReveal(() => shown++);
    const tick = () => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach(fn => fn());
    };
    assert.equal(shown, 0);
    if (scenario === 'frames') {
      tick();
      assert.equal(shown, 0);
      tick();
      assert.equal(shown, 1);
      assert.equal(timers.size, 0);
    } else if (scenario === 'hidden') {
      [...timers.values()][0]();
      assert.equal(shown, 1);
      assert.equal(frames.size, 0);
    } else {
      cancel();
      assert.equal(shown, 0);
      assert.equal(frames.size, 0);
      assert.equal(timers.size, 0);
    }
  });
}
