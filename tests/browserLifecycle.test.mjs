import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync('src/components/editor/browser/BrowserEditor.tsx', 'utf8');
const start = source.indexOf('    let disposed = false;');
const end = source.indexOf('  }, [tab.id', start);
const compiled = ts.transpileModule(`(() => {${source.slice(start, end)}})()`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText.replaceAll('import.meta.env.APP_DEBUG', 'false').replaceAll('export {};', '');

test('retrying a failed view closes it before scheduling its replacement', async () => {
  const start = source.indexOf('  const action = async');
  const end = source.indexOf('  const openNavigationUrl', start);
  const code = ts.transpileModule(`${source.slice(start, end)} action("reload");`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const historyEntries = { current: ['older', 'failed'] };
  const historyIndex = { current: 1 };
  const pendingView = {};
  const calls = [];
  await vm.runInNewContext(code, {
    ready: false, error: 'load failure', switching: { current: false },
    homeTransitioning: {}, movingHistory: {}, pendingView,
    viewPages: { current: new Map([['failed', { url: 'https://example.com/' }]]) },
    nativeStepsToHome: { current: new Map() },
    reserveBrowser: () => ({ label: 'replacement', warm: false }),
    labelRef: { current: 'failed' }, historyEntries, historyIndex,
    setError: () => {},
    invoke: (command, { label, action }) => {
      calls.push([command, label, action]);
      return Promise.resolve();
    },
    setViewGeneration: () => calls.push(['replace']),
  });
  assert.deepEqual(calls, [['browser_action', 'failed', 'close'], ['replace']]);
  assert.deepEqual(historyEntries.current, ['older']);
  assert.equal(historyIndex.current, 0);
  assert.equal(pendingView.current.index, 1);
  assert.equal(pendingView.current.url, 'https://example.com/');
});

const historyStart = source.indexOf('  const setTabPage');
const historyEnd = source.indexOf('  const openNavigationUrl', historyStart);
const historyActions = ts.transpileModule(`${source.slice(historyStart, historyEnd)} ({ action, showHome });`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function browserHistory(entries, index, label, native = {}) {
  const home = 'nexusdesk:nav';
  const pages = new Map([
    ['a', { url: 'https://a.example/', title: 'A' }],
    ['b', { url: 'https://b.example/', title: 'B' }],
  ]);
  let tab = { id: 'tab', title: pages.get(label).title, browser: { url: pages.get(label).url } };
  const calls = [];
  const historyIndex = { current: index };
  const labelRef = { current: label };
  const switching = { current: false };
  const pendingView = {};
  const context = {
    BROWSER_HOME: home, URL, pane: 'left', ready: true, tab, error: '',
    get isHome() { return tab.browser.url === home; },
    historyEntries: { current: entries }, historyIndex, viewPages: { current: pages },
    nativeStepsToHome: { current: new Map() }, currentUrl: { current: tab.browser.url },
    labelRef, pendingView, switching, movingHistory: {}, homeTransitioning: {},
    syncLayout: { current: () => {} }, refreshNativeHistory: { current: () => {} },
    setReady: () => {}, setAddress: () => {},
    setError: error => assert.equal(error, ''),
    hideBrowser: async label => calls.push([label, 'hide']),
    invoke: async (command, args) => {
      if (command === 'browser_history') return { back: native.back ?? false, forward: native.forward ?? false };
      calls.push([args.label, args.action]);
    },
    useWorkspaceStore: {
      setState: update => { [tab] = update({ leftTabs: [tab], rightTabs: [] }).leftTabs; },
    },
    reserveBrowser: () => ({ label: 'new', warm: false }),
    setViewGeneration: () => { switching.current = false; labelRef.current = pendingView.current.label; },
  };
  return { ...vm.runInNewContext(historyActions, context), get url() { return tab.browser.url; }, calls, pendingView };
}

test('back reaches the navigation page after the native website history is exhausted', async () => {
  const native = { back: true };
  const browser = browserHistory(['nexusdesk:nav', 'a'], 1, 'a', native);
  await browser.action('back');
  assert.deepEqual(browser.calls, [['a', 'back']]);
  native.back = false;
  await browser.action('back');
  assert.equal(browser.url, 'nexusdesk:nav');
  await browser.action('forward');
  assert.equal(browser.url, 'https://a.example/');
  assert.deepEqual(browser.calls, [['a', 'back'], ['a', 'hide']]);
});

test('the navigation page is a distinct history entry between two web views', async () => {
  const browser = browserHistory(['a', 'nexusdesk:nav', 'b'], 2, 'b', { forward: true });
  await browser.action('back');
  assert.equal(browser.url, 'nexusdesk:nav');
  await browser.action('back');
  assert.equal(browser.url, 'https://a.example/');
  await browser.action('forward');
  assert.equal(browser.url, 'nexusdesk:nav');
  await browser.action('forward');
  assert.equal(browser.url, 'https://b.example/');
  assert.deepEqual(browser.calls, [['b', 'hide'], ['a', 'hide']]);
});

test('opening a different site from the navigation page replaces its forward branch', async () => {
  const entries = ['a', 'nexusdesk:nav', 'b'];
  const browser = browserHistory(entries, 2, 'b');
  await browser.action('back');
  await browser.action('navigate', 'https://new.example/');
  assert.equal(browser.url, 'https://new.example/');
  assert.equal(browser.pendingView.current.url, 'https://new.example/');
  assert.deepEqual(entries, ['a', 'nexusdesk:nav']);
  assert.deepEqual(browser.calls, [['b', 'hide'], ['b', 'close']]);
});

test('the navigation button appends a home entry after the current web view', async () => {
  const entries = ['a', 'b'];
  const browser = browserHistory(entries, 0, 'a', { forward: true });
  await browser.showHome();
  assert.deepEqual(entries, ['a', 'nexusdesk:nav']);
  await browser.action('back');
  assert.equal(browser.url, 'https://a.example/');
  await browser.action('forward');
  assert.equal(browser.url, 'nexusdesk:nav');
  assert.deepEqual(browser.calls, [['a', 'hide'], ['b', 'close'], ['a', 'hide']]);
});

test('closing extension management during creation releases the late view', async () => {
  const normalized = source.replace(/\r\n/g, '\n');
  const start = normalized.indexOf('  useEffect(() => {\n    setExtensionsReady(false);');
  const end = normalized.indexOf('  }, [pane, browserRoot, extensionsRequested, extensionsGeneration]);', start);
  const code = ts.transpileModule(normalized.slice(start, end) + '  }, []);', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [], readiness = [];
  let cleanup, finish;
  const creation = new Promise(resolve => { finish = resolve; });
  vm.runInNewContext(code, {
    extensionsRequested: true, navigator: { userAgent: 'Windows' },
    extensionLabel: { current: '' },
    reserveBrowser: () => ({ label: 'extensions-view' }),
    setExtensionsReady: ready => readiness.push(ready),
    useEffect: effect => { cleanup = effect(); },
    invoke: (command, { label, action }) => {
      calls.push([command, label, action]);
      return command === 'create_browser' ? creation : Promise.resolve();
    },
  });
  cleanup();
  finish();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [
    ['create_browser', 'extensions-view', undefined],
    ['browser_action', 'extensions-view', 'close'],
  ]);
  assert.deepEqual(readiness, [false]);
});

test('only ready background pages schedule suspension and switching cancels the timer', () => {
  const normalized = source.replace(/\r\n/g, '\n');
  const timerStart = normalized.indexOf('  useEffect(() => {\n    if (!ready');
  const timerEnd = normalized.indexOf('  }, [ready, active, isHome, viewGeneration]);', timerStart);
  const code = ts.transpileModule(normalized.slice(timerStart, timerEnd) + '  }, []);', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const [ready, active, isHome, expected] of [
    [false, false, false, false], [true, true, false, false],
    [true, false, false, true], [true, true, true, true],
  ]) {
    let callback, cleanup, delay;
    const calls = [];
    const timers = new Map();
    vm.runInNewContext(code, {
      ready, active, isHome, labelRef: { current: 'page' }, console,
      useEffect: effect => { cleanup = effect(); },
      invoke: (command, args) => { calls.push({ command, ...args }); return Promise.resolve(); },
      window: {
        setTimeout: (fn, ms) => { callback = fn; delay = ms; timers.set(1, fn); return 1; },
        clearTimeout: id => timers.delete(id),
      },
    });
    assert.equal(Boolean(callback), expected);
    if (expected) {
      assert.equal(delay, 45_000);
      callback();
      assert.equal(calls[0].action, 'suspend');
      assert.equal(calls[0].label, 'page');
      cleanup();
      assert.equal(timers.size, 0);
    }
  }
});

for (const loaded of [false, true]) {
  test(`closing a tab during ${loaded ? 'history synchronization' : 'creation'} cannot install late observers`, async () => {
    let finish;
    const paused = new Promise(resolve => { finish = resolve; });
    const calls = [], ready = [], errors = [];
    const historyEntries = { current: [] };
    const context = {
      setReady: value => ready.push(value), pendingView: {}, historyEntries,
      historyIndex: {}, labelRef: {}, activeRef: { current: true }, isHome: false,
      BROWSER_HOME: 'nexusdesk:nav',
      viewPages: { current: new Map() },
      initialUrl: 'https://example.com', setNativeHistory: () => {}, refreshNativeHistory: { current: () => {} },
      performance: { now: () => 0 }, browserDiagnosticUrl: value => value,
      tab: { id: 'tab', browser: { root: 'project', url: 'https://example.com', openedFromNavigationHome: true } },
      codexProfile: undefined, gdMusicProfile: true, automation: undefined,
      finishBrowserOpen: () => assert.fail('launch completed after disposal'),
      reserveBrowser: () => ({ label: 'main-browser-test', warm: loaded, loaded }),
      browserOpenFocusOnCreate: () => undefined,
      getCurrentWindow: () => ({ listen: async () => () => {}, onFocusChanged: async () => () => {} }),
      host: { current: { getBoundingClientRect: () => ({ x: 0, y: 0, width: 800, height: 600 }) } },
      browserVisibility: () => ({ visible: true }),
      invoke: (command, args) => {
        calls.push({ command, ...args });
        return command === 'create_browser' || args.action === 'sync' ? paused : Promise.resolve();
      },
      switching: {}, setError: value => errors.push(value),
      ResizeObserver: class { constructor() { assert.fail('observer installed after disposal'); } },
    };
    const cleanup = vm.runInNewContext(compiled, context);
    await new Promise(setImmediate);
    assert.equal(calls.length, 1);
    if (!loaded) assert.equal(calls[0].profile, 'gdMusic');
    assert.deepEqual(historyEntries.current, ['nexusdesk:nav', 'main-browser-test']);
    historyEntries.current = []; // 组件卸载时先关闭其保留的原生视图。
    cleanup();
    finish();
    await new Promise(setImmediate);
    assert.equal(ready.includes(true), false);
    assert.equal(calls.some(call => call.command === 'browser_layout'), false);
    assert.deepEqual(errors, []);
  });
}

const pageUpdateStart = source.indexOf('function updateBrowserTabs');
const pageUpdateEnd = source.indexOf('export function BrowserEditor', pageUpdateStart);
const pageUpdate = ts.transpileModule(source.slice(pageUpdateStart, pageUpdateEnd), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const toolbarCanReload = source.match(/canReload=\{([^}]+)\}/)[1];

function browserRestore(url = 'https://saved.example/') {
  const creation = Promise.withResolvers();
  const listeners = new Map();
  const calls = [];
  const label = 'restored';
  let tab = { id: 'tab', title: 'Saved', browser: { url } };
  let address = url === 'about:blank' ? '' : url;
  const context = vm.createContext({
    URL, pane: 'left', ready: false, error: '', isHome: false, initialUrl: url, tab,
    BROWSER_HOME: 'nexusdesk:nav', codexProfile: undefined, gdMusicProfile: undefined, automation: undefined,
    switching: {}, homeTransitioning: {}, movingHistory: {}, pendingView: {},
    historyEntries: { current: [] }, historyIndex: {}, labelRef: {},
    viewPages: { current: new Map() }, nativeStepsToHome: { current: new Map() },
    currentUrl: { current: url }, editingRef: {}, syncLayout: {}, refreshNativeHistory: {}, host: {},
    reserveBrowser: () => ({ label, warm: false }),
    browserOpenFocusOnCreate: () => undefined,
    browserDiagnosticUrl: value => value, performance: { now: () => 0 },
    getCurrentWindow: () => ({
      listen: async (name, listener) => {
        listeners.set(name, listener);
        return () => listeners.delete(name);
      },
      onFocusChanged: async () => () => {},
    }),
    invoke: async (command, args) => {
      calls.push({ command, ...args });
      if (command === 'create_browser') await creation.promise;
    },
    setNativeHistory: () => {}, finishBrowserOpen: () => {}, hideBrowser: async () => {},
    setViewGeneration: () => {},
    setReady: value => { context.ready = value; },
    setError: value => { context.error = value; },
    setAddress: value => { address = value; },
    useWorkspaceStore: { setState: update => {
      [tab] = update({ leftTabs: [tab], rightTabs: [] }).leftTabs;
    } },
    window: { addEventListener() {}, removeEventListener() {}, setTimeout() {}, clearTimeout() {} },
    document: { addEventListener() {}, removeEventListener() {} },
    ResizeObserver: class { disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  });
  vm.runInContext(pageUpdate, context);
  const cleanup = vm.runInContext(compiled, context);
  const { action } = vm.runInContext(historyActions, context);
  return {
    action, cleanup,
    finishCreation: async () => { creation.resolve(); await new Promise(setImmediate); },
    failCreation: async () => { creation.reject(new Error('Create failed')); await new Promise(setImmediate); },
    emit: (name, payload) => listeners.get(`browser-${name}-${label}`)({ payload }),
    get canReload() { return vm.runInContext(toolbarCanReload, context); },
    get replacementUrl() { return context.pendingView.current?.url; },
    get address() { return address; },
    get tab() { return tab; },
    get error() { return context.error; },
    get actions() { return calls.filter(call => call.command === 'browser_action').map(({ action, url }) => [action, url]); },
  };
}

test('refresh during view creation retries the saved URL once and commits only a successful document', async t => {
  const original = 'https://saved.example/';
  const redirected = 'https://redirected.example/';
  const browser = browserRestore(original);
  t.after(browser.cleanup);
  await new Promise(setImmediate);
  await browser.action('reload');
  await browser.action('reload');
  assert.deepEqual(browser.actions, []);
  await browser.finishCreation();
  assert.deepEqual(browser.actions, [['navigate', original]]);

  browser.emit('url', 'about:blank');
  browser.emit('title', { url: 'about:blank', title: '' });
  browser.emit('load-result', { error: '', loadedUrl: 'about:blank' });
  browser.emit('url', redirected);
  browser.emit('load-result', { error: 'Navigation failed' });
  assert.equal(browser.address, original);
  assert.equal(browser.tab.browser.url, original);
  assert.equal(browser.tab.title, 'Saved');
  assert.equal(browser.error, 'Navigation failed');

  await browser.action('reload');
  assert.deepEqual(browser.actions.at(-1), ['navigate', original]);
  browser.emit('title', { url: redirected, title: 'Redirected' });
  browser.emit('load-result', { error: '', loadedUrl: redirected });
  assert.equal(browser.address, redirected);
  assert.equal(browser.tab.browser.url, redirected);
  assert.equal(browser.tab.title, 'Redirected');
  await browser.action('reload');
  assert.deepEqual(browser.actions.at(-1), ['reload', undefined]);
});

test('refresh uses the saved URL after view creation while the first navigation is still pending', async t => {
  const original = 'https://saved.example/';
  const browser = browserRestore(original);
  t.after(browser.cleanup);
  await browser.finishCreation();
  await browser.action('reload');
  assert.deepEqual(browser.actions, [['navigate', original]]);
  browser.emit('url', 'about:blank');
  assert.equal(browser.address, original);
  assert.equal(browser.tab.browser.url, original);
});

test('a queued refresh reloads the document if navigation completes before creation returns', async t => {
  const browser = browserRestore('https://saved.example/');
  t.after(browser.cleanup);
  await new Promise(setImmediate);
  await browser.action('reload');
  browser.emit('load-result', { error: '', loadedUrl: 'https://saved.example/' });
  await browser.finishCreation();
  assert.deepEqual(browser.actions, [['reload', undefined]]);
});

test('an explicitly blank tab still refreshes the blank document', async t => {
  const browser = browserRestore('about:blank');
  t.after(browser.cleanup);
  await browser.finishCreation();
  browser.emit('url', 'about:blank');
  await browser.action('reload');
  assert.equal(browser.address, '');
  assert.equal(browser.tab.browser.url, 'about:blank');
  assert.deepEqual(browser.actions, [['reload', undefined]]);
});

test('the first successful load saves the current same-document route', async t => {
  const original = 'https://saved.example/';
  const current = 'https://saved.example/inbox';
  const browser = browserRestore(original);
  t.after(browser.cleanup);
  await browser.finishCreation();

  browser.emit('url', current);
  browser.emit('title', { url: current, title: 'Inbox' });
  assert.equal(browser.tab.browser.url, original);

  browser.emit('load-result', { error: '', loadedUrl: current });
  assert.equal(browser.address, current);
  assert.equal(browser.tab.browser.url, current);
  assert.equal(browser.tab.title, 'Inbox');
  assert.equal(browser.tab.browser.documentTitle, 'Inbox');
});

test('Codex page titles survive URL events and refresh when the document changes', async t => {
  const original = 'https://saved.example/';
  const route = `${original}inbox#latest`;
  const next = 'https://next.example/';
  const browser = browserRestore(original);
  t.after(browser.cleanup);
  await browser.finishCreation();

  browser.emit('url', { url: original, newDocument: true });
  browser.emit('title', { url: original, title: 'Inbox' });
  browser.emit('url', { url: route, newDocument: false });
  browser.emit('load-result', { error: '', loadedUrl: route });
  assert.equal(browser.tab.browser.documentTitle, 'Inbox');

  browser.emit('url', { url: original, newDocument: false });
  assert.equal(browser.tab.browser.documentTitle, 'Inbox');
  browser.emit('url', route);
  assert.equal(browser.tab.browser.documentTitle, 'Inbox');

  browser.emit('url', next);
  assert.equal(browser.tab.browser.documentTitle, 'Inbox');
  browser.emit('url', { url: next, newDocument: true });
  assert.equal(browser.tab.browser.documentTitle, undefined);
  browser.emit('title', { url: next, title: 'Inbox' });
  assert.equal(browser.tab.browser.documentTitle, 'Inbox');

  browser.emit('url', { url: next, newDocument: true });
  assert.equal(browser.tab.browser.documentTitle, undefined);
  browser.emit('title', { url: next, title: 'Updated' });
  browser.emit('load-result', { error: '', loadedUrl: next });
  assert.equal(browser.tab.browser.documentTitle, 'Updated');
  browser.emit('title', { url: next, title: 'Live title' });
  assert.equal(browser.tab.browser.documentTitle, 'Live title');
});

test('refresh remains available to recreate a blank view after creation fails', async t => {
  const browser = browserRestore('about:blank');
  t.after(browser.cleanup);
  assert.equal(browser.canReload, false);
  await browser.failCreation();
  assert.match(browser.error, /Create failed/);
  assert.equal(browser.canReload, true);

  await browser.action('reload');
  assert.equal(browser.replacementUrl, 'about:blank');
  assert.equal(browser.error, '');
});
