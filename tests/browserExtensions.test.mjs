import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const script = readFileSync(new URL('../src-tauri/src/commands/browser/browser_extensions.js', import.meta.url), 'utf8');

test('native extension settings requests open a workspace browser tab', async () => {
  const source = readFileSync(new URL('../src/components/editor/browser/BrowserEditor.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('      unlistenNewTab = await');
  const end = source.indexOf('      if (disposed) { unlistenNewTab();', start);
  const compiled = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let handler;
  const tabs = [];
  const context = { URL, disposed: false, label: 'main-browser-one', browserRoot: 'C:/project', codexProfile: undefined, gdMusicProfile: undefined, automation: undefined,
    pane: 'left', crypto: { randomUUID: () => 'new-tab' }, useWorkspaceStore: { getState: () => ({ setFocusedPane() {}, openTab: tab => tabs.push(tab) }) },
    getCurrentWindow: () => ({ listen: async (event, callback) => { assert.equal(event, 'browser-new-tab-main-browser-one'); handler = callback; return () => {}; } }),
  };
  await vm.runInNewContext(`(async () => { let unlistenNewTab; ${compiled} })()`, context);
  const url = `chrome-extension://${'a'.repeat(32)}/pages/options.html#general`;
  handler({ payload: url });
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].browser.url, url);
  assert.equal(tabs[0].browser.root, 'C:/project');
  handler({ payload: 'javascript:alert(1)' });
  assert.equal(tabs.length, 1);
});

test('background link requests preserve focus and target the source pane', async () => {
  const source = readFileSync(new URL('../src/components/editor/browser/BrowserEditor.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('      unlistenNewTab = await');
  const end = source.indexOf('      if (disposed) { unlistenNewTab();', start);
  const compiled = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let handler;
  const opened = [];
  const focused = [];
  const context = { URL, disposed: false, label: 'main-browser-one', pane: 'left', browserRoot: 'C:/project', codexProfile: true, gdMusicProfile: undefined, automation: false,
    crypto: { randomUUID: () => 'new-tab' },
    useWorkspaceStore: { getState: () => ({ setFocusedPane: pane => focused.push(pane), openTab: (tab, options) => opened.push({ tab, options }) }) },
    getCurrentWindow: () => ({ listen: async (_, callback) => { handler = callback; return () => {}; } }),
  };
  await vm.runInNewContext(`(async () => { let unlistenNewTab; ${compiled} })()`, context);
  const url = 'https://example.com/article?q=a%26b#section';
  handler({ payload: { url, background: true } });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].tab.browser.url, url);
  assert.equal(opened[0].tab.browser.codexProfile, true);
  assert.equal(opened[0].tab.browser.automation, false);
  assert.equal(opened[0].options.background, true);
  assert.equal(opened[0].options.pane, 'left');
  assert.deepEqual(focused, []);
  handler({ payload: { url: 'javascript:alert(1)', background: true } });
  assert.equal(opened.length, 1);
  handler({ payload: url });
  assert.equal(opened[1].options.background, false);
  assert.deepEqual(focused, ['left']);
});
function page(hostname = 'chromewebstore.google.com', framed = false) {
  const handlers = {};
  const window = { addEventListener: (type, callback, capture) => { assert.equal(capture, true); handlers[type] = callback; } };
  window.top = framed ? {} : window;
  const location = { protocol: 'https:', hostname, pathname: `/detail/test/${'a'.repeat(32)}`, href: `https://${hostname}/detail/test/${'a'.repeat(32)}?hl=zh-CN` };
  vm.runInNewContext(script, { window, location, encodeURIComponent });
  return { handlers, location };
}
function click(page, text, disabled = false) {
  let prevented = false, stopped = false;
  const button = { matches: () => true, disabled, getAttribute: () => null, textContent: text };
  page.handlers.click({ composedPath: () => [{}, button], preventDefault: () => prevented = true, stopImmediatePropagation: () => stopped = true });
  return { prevented, stopped };
}

test('store install clicks suppress native behavior and preserve the full source URL', () => {
  for (const text of ['Add to Chrome', '添加至 Chrome', '添加扩展程序']) {
    const view = page(), source = view.location.href;
    assert.deepEqual(click(view, text), { prevented: true, stopped: true });
    assert.equal(new URL(view.location.href).searchParams.get('source'), source);
  }
});

test('store interception ignores other buttons, disabled installs, frames and other origins', () => {
  assert.equal(page('example.com').handlers.click, undefined);
  assert.equal(page('chromewebstore.google.com', true).handlers.click, undefined);
  const view = page();
  assert.equal(click(view, 'Remove from Chrome').prevented, false);
  assert.equal(click(view, 'Add to Chrome', true).prevented, false);
  view.location.pathname = '/category/extensions';
  assert.equal(click(view, 'Add to Chrome').prevented, false);
});

test('store interception follows SPA detail route changes', () => {
  const view = page();
  view.location.pathname = `/detail/new/${'b'.repeat(32)}`;
  view.location.href = `https://chromewebstore.google.com${view.location.pathname}`;
  const source = view.location.href;
  click(view, 'Add to Chrome');
  assert.equal(new URL(view.location.href).searchParams.get('source'), source);
});

test('Edge search and home installs use the clicked extension ID', () => {
  const handlers = {};
  const window = { addEventListener: (type, handler) => { handlers[type] = handler; } };
  window.top = window;
  const location = { protocol: 'https:', hostname: 'microsoftedge.microsoft.com', pathname: '/addons/search/translate', href: 'https://microsoftedge.microsoft.com/addons/search/translate' };
  vm.runInNewContext(script, { window, location, navigator: {}, encodeURIComponent });
  const install = (id, disabled = false) => {
    let prevented = false;
    let stopped = false;
    const button = { id, matches: () => true, disabled, textContent: '获取', getAttribute: () => null };
    handlers.click({ composedPath: () => [button], preventDefault: () => prevented = true, stopImmediatePropagation: () => stopped = true });
    return { prevented, stopped };
  };
  for (const pathname of ['/addons/search/translate', '/addons/Microsoft-Edge-Extensions-Home']) {
    location.pathname = pathname;
    for (const id of ['a'.repeat(32), 'b'.repeat(32)]) {
      assert.deepEqual(install('installButton-' + id), { prevented: true, stopped: true });
      assert.equal(new URL(location.href).searchParams.get('source'), 'https://microsoftedge.microsoft.com/addons/detail/' + id);
    }
  }
  assert.equal(install('installButton-' + 'a'.repeat(32), true).prevented, false);
  assert.equal(install('installButton-invalid').prevented, false);
  assert.equal(install('').prevented, false);
  location.pathname = '/other';
  assert.equal(install('installButton-' + 'a'.repeat(32)).prevented, false);
});


test('Edge compatibility adapter enables original Get button', async () => {
  const handlers = {};
  const window = { chrome: { webview: {} }, addEventListener: (type, handler) => { handlers[type] = handler; } };
  window.top = window;
  const location = { protocol: 'https:', hostname: 'microsoftedge.microsoft.com', pathname: '/addons/detail/test/' + 'a'.repeat(32) };
  location.href = 'https://' + location.hostname + location.pathname;
  const data = { brands: [{ brand: 'Chromium', version: '142' }], mobile: false, platform: 'Windows', async getHighEntropyValues() { assert.equal(this, data); return { uaFullVersion: '142.0.0.0' }; } };
  const navigator = { userAgent: 'Chrome/142.0.0.0', userAgentData: data };
  vm.runInNewContext(script, { window, location, navigator, encodeURIComponent });
  assert.ok(navigator.userAgentData.brands.some(item => item.brand.includes('Microsoft Edge')));
  assert.equal(navigator.userAgentData.platform, 'Windows');
  assert.equal((await navigator.userAgentData.getHighEntropyValues([])).uaFullVersion, '142.0.0.0');
  assert.ok(window.chrome.webview);
  window.chrome.webstorePrivate.isInIncognitoMode(value => assert.equal(value, false));
  const view = { handlers, location };
  assert.equal(click(view, 'Remove').prevented, false);
  assert.equal(click(view, 'Get', true).prevented, false);
  const source = location.href;
  assert.equal(click(view, 'Get').prevented, true);
  assert.equal(new URL(location.href).searchParams.get('source'), source);
  location.pathname = '/addons/home';
  assert.equal(click(view, 'Get').prevented, false);
  location.pathname = '/addons/detail/other/' + 'b'.repeat(32);
  assert.equal(click(view, 'Get').prevented, true);
});
