import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import assert from 'node:assert/strict';
import test from 'node:test';

const source = fs.readFileSync(new URL('../src/features/music/utils/gdMusic.ts', import.meta.url), 'utf8');
const tauriMock = 'data:text/javascript,' + encodeURIComponent('export const invoke = (...args) => globalThis.gdMusicTestInvoke(...args);');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText
  .replace('"../../../utils/jsonTypes"', JSON.stringify(new URL('../src/utils/jsonTypes.ts', import.meta.url).href))
  .replace('"@tauri-apps/api/core"', JSON.stringify(tauriMock));
const upstream = fs.readFileSync(new URL('./fixtures/gdstudio-crc32-20261026.js', import.meta.url), 'utf8');
const capturedUpstream = fs.readFileSync(new URL('./fixtures/gdstudio-crc32-20261130.js', import.meta.url), 'utf8');
const capture = JSON.parse(fs.readFileSync(new URL('./fixtures/gdstudio-search-20261201.json', import.meta.url), 'utf8'));
let moduleId = 0;
const load = () => import('data:text/javascript;base64,' + Buffer.from(js + `\n// instance ${moduleId++}`).toString('base64'));
const html = '<script src="js/player.js?v=20260925"></script><script src="js/crc32.min.js?v=20261026"></script>';

function environment(api, options = {}) {
  const originalFetch = globalThis.fetch;
  const originalWorker = globalThis.Worker;
  const requests = [];
  const workers = [];
  globalThis.Worker = class {
    constructor(url) {
      workers.push(this);
      this.ready = (async () => {
        const code = await (await originalFetch(url)).text();
        const self = { postMessage: data => this.onmessage?.({ data }) };
        this.context = vm.createContext({ self, setTimeout, clearTimeout });
        // 在浏览器中，Worker 全局对象与 self 指向同一对象。
        this.context.self = this.context;
        this.context.postMessage = self.postMessage;
        vm.runInContext(code, this.context, { timeout: 2000 });
      })();
    }
    postMessage(data) {
      void this.ready.then(() => vm.runInContext(`onmessage({ data: ${JSON.stringify(data)} })`, this.context, { timeout: 2000 }))
        .catch(() => this.onerror?.({ preventDefault() {} }));
    }
    terminate() { this.terminated = true; }
  };
  globalThis.fetch = async input => {
    const url = new URL(input);
    requests.push(url);
    if (url.pathname === '/') return new Response(html);
    if (url.pathname === '/js/player.js') return new Response(`var mkPlayer={version:"${options.version ?? '2026.09.25'}"};`);
    if (url.pathname === '/js/crc32.min.js') return new Response(options.script?.() ?? upstream);
    if (url.pathname === '/time') return new Response(String(options.timestamp ?? '1793252596'));
    return api(url);
  };
  return { requests, workers, restore() { globalThis.fetch = originalFetch; globalThis.Worker = originalWorker; } };
}

test('current upstream script reproduces captured search and playback signatures', async () => {
  const music = await load();
  for (const [input, expected, timestamp] of [['read%20all%20about', '1E430C32', 1793252596000], ['28065710', '78516BFE', 1793252600000], ['5678977557587144', '6E0E74DA', 1793252602000]]) {
    const context = vm.createContext({ setTimeout, clearTimeout });
    context.self = context;
    context.postMessage = data => assert.equal(data.signature, expected);
    vm.runInContext(music.signerWorkerSource(upstream, '2026.09.25'), context, { timeout: 2000 });
    vm.runInContext(`onmessage({data:{input:${JSON.stringify(input)},timestamp:${timestamp}}})`, context, { timeout: 2000 });
    assert.equal(context.window.__TAURI_INTERNALS__, undefined);
    assert.equal(context.fetch, undefined);
  }
});

test('search discovers versioned assets, preserves paging and caches the signer', async () => {
  const music = await load();
  const env = environment(url => {
    assert.equal(url.searchParams.get('s'), '1E430C32');
    assert.equal(url.searchParams.get('name'), 'read all about');
    assert.equal(url.searchParams.get('pages'), '2');
    return Response.json([{ id: 28065710, name: 'Read All About It', artist: ['Artist'], extra_data: { duration: 216 } }]);
  });
  try {
    assert.equal((await music.searchGDStudio('read all about', 30))[0].duration, 216000);
    await music.searchGDStudio('read all about', 30);
    assert.equal(env.requests.filter(url => url.pathname === '/').length, 1);
    assert.ok(env.requests.some(url => url.pathname === '/js/crc32.min.js' && url.search === '?v=20261026'));
    assert.ok(env.workers.every(worker => worker.terminated));
  } finally { env.restore(); }
});

test('Chinese and punctuation use the same website encoding for signing and transport', async () => {
  const music = await load();
  const query = "邓紫棋 & A+B!'()*%21#?";
  const expected = '%E9%82%93%E7%B4%AB%E6%A3%8B%20%26%20A%2BB%21%27%28%29%2A%2521%23%3F';
  const script = `function crc32(input) { if (input !== ${JSON.stringify(expected)}) throw Error('encoding'); return '1234ABCD'; }`;
  const env = environment(url => {
    assert.equal(url.searchParams.get('name'), query);
    assert.equal(url.searchParams.size, 6);
    assert.equal(url.searchParams.get('pages'), '1');
    assert.equal(url.search.split('name=')[1].split('&')[0], expected);
    assert.equal(url.searchParams.get('s'), '1234ABCD');
    return Response.json([]);
  }, { script: () => script });
  try { assert.deepEqual(await music.searchGDStudio(query), []); } finally { env.restore(); }
});

test('HAR search signature matches captured hostname, version, time and encoded keyword', async () => {
  const music = await load();
  const context = vm.createContext({ setTimeout, clearTimeout });
  context.self = context;
  let result;
  context.postMessage = data => { result = data; };
  vm.runInContext(music.signerWorkerSource(capturedUpstream, capture.version), context, { timeout: 2000 });
  context.window.location.hostname = capture.hostname;
  vm.runInContext(`onmessage({data:${JSON.stringify({ input: capture.encodedName, timestamp: capture.timestamp * 1000 })}})`, context, { timeout: 2000 });
  assert.equal(result.signature, capture.signature);
  vm.runInContext(`onmessage({data:${JSON.stringify({ input: encodeURIComponent(capture.name), timestamp: capture.timestamp * 1000 })}})`, context, { timeout: 2000 });
  assert.notEqual(result.signature, capture.signature);
});

test('search signs the captured punctuation with the request hostname', async () => {
  const music = await load();
  const env = environment(url => {
    assert.equal(url.hostname, 'music.gdstudio.org');
    assert.equal(url.search.split('name=')[1].split('&')[0], capture.encodedName);
    assert.equal(url.searchParams.get('name'), capture.name);
    assert.equal(url.searchParams.get('s'), '20849979');
    return Response.json([]);
  }, { script: () => capturedUpstream, version: capture.version, timestamp: capture.timestamp });
  try { assert.deepEqual(await music.searchGDStudio(capture.name), []); } finally { env.restore(); }
});

test('rejected signatures refresh website assets and time once', async () => {
  const music = await load();
  let calls = 0;
  const env = environment(url => {
    assert.equal(url.searchParams.get('s'), calls ? 'BBBBBBBB' : 'AAAAAAAA');
    return calls++ ? Response.json([]) : Response.json({ error: 'invalid signature' });
  }, { script: () => `function crc32() { return mkPlayer.version === '2026.09.25' ? '${calls ? 'BBBBBBBB' : 'AAAAAAAA'}' : ''; }` });
  try {
    await music.searchGDStudio('test');
    assert.equal(calls, 2);
    assert.equal(env.requests.filter(url => url.pathname === '/').length, 2);
    assert.equal(env.requests.filter(url => url.pathname === '/time').length, 2);
  } finally { env.restore(); }
});

test('playback normalizes HTTPS and reports unavailable songs without retrying', async () => {
  const music = await load();
  let calls = 0;
  const env = environment(() => calls++ ? Response.json({ url: 'err' }) : Response.json({ url: 'http://example.com/song.mp3' }));
  try {
    assert.equal(await music.resolveGDStudioPlayUrl('28065710'), 'https://example.com/song.mp3');
    const repeated = await Promise.all([music.resolveGDStudioPlayUrl('28065710'), music.resolveGDStudioPlayUrl('28065710')]);
    assert.deepEqual(repeated, ['https://example.com/song.mp3', 'https://example.com/song.mp3']);
    await assert.rejects(music.resolveGDStudioPlayUrl('123'), /暂无可用/);
    assert.equal(calls, 2);
  } finally { env.restore(); }
});

test('empty searches avoid network requests', async () => {
  const music = await load();
  const env = environment(() => { throw Error('unexpected API request'); });
  try {
    assert.deepEqual(await music.searchGDStudio('  '), []);
    assert.equal(env.requests.length, 0);
  } finally { env.restore(); }
});

test('desktop search distinguishes a plain 403 from a challenge and can retry on the same page', async () => {
  const music = await load();
  const paths = [];
  let blocked = '/time';
  const forbidden = '音乐服务拒绝访问 /time（HTTP 403，CF-Ray test-ray）。';
  let failure = `GD_MUSIC_FORBIDDEN:${forbidden}`;
  const env = environment(url => {
    assert.equal(url.searchParams.get('pages'), '2');
    return Response.json([{ id: 42, name: '测试歌曲' }]);
  });
  globalThis.window = { __TAURI_INTERNALS__: {} };
  globalThis.gdMusicTestInvoke = async (command, { path, useBrowserSession }) => {
    assert.equal(command, 'music_service_resource');
    assert.equal(useBrowserSession, true);
    const url = new URL(path, music.GD_MUSIC_ORIGIN);
    paths.push(url.pathname);
    if (url.pathname === blocked) throw failure;
    return (await fetch(url)).text();
  };
  try {
    await assert.rejects(music.searchGDStudio('测试歌曲', 30), error =>
      error.message === forbidden && !(error instanceof music.GDStudioVerificationRequired));
    assert.equal(paths.filter(path => path === '/time').length, 1);
    assert.ok(!paths.includes('/api.php'));
    paths.length = 0;
    failure = 'GD_MUSIC_VERIFICATION_REQUIRED:';
    await assert.rejects(music.searchGDStudio('测试歌曲', 30), music.GDStudioVerificationRequired);
    assert.equal(paths.filter(path => path === '/time').length, 1);
    assert.ok(!paths.includes('/api.php'));
    blocked = '/api.php';
    failure = `GD_MUSIC_FORBIDDEN:${forbidden}`;
    await assert.rejects(music.searchGDStudio('测试歌曲', 30), error =>
      error.message === forbidden && !(error instanceof music.GDStudioVerificationRequired));
    assert.equal(paths.filter(path => path === '/api.php').length, 1);
    paths.length = 0;
    failure = 'GD_MUSIC_VERIFICATION_REQUIRED:';
    await assert.rejects(music.searchGDStudio('测试歌曲', 30), music.GDStudioVerificationRequired);
    assert.equal(paths.filter(path => path === '/api.php').length, 1);
    blocked = null;
    assert.equal((await music.searchGDStudio('测试歌曲', 30))[0].id, '42');
    assert.equal(paths.filter(path => path === '/api.php').length, 2);
  } finally {
    delete globalThis.gdMusicTestInvoke;
    delete globalThis.window;
    env.restore();
  }
});

test('download verification opens a tab and reuses it if the user retries', async () => {
  const { GDStudioVerificationRequired, GD_MUSIC_ORIGIN } = await load();
  const editor = fs.readFileSync(new URL('../src/components/music/MusicEditor.tsx', import.meta.url), 'utf8');
  const handlers = ts.transpileModule([
    editor.slice(editor.indexOf('function musicOperationError('), editor.indexOf('function MusicSearchButton(')),
    editor.slice(editor.indexOf('  const download ='), editor.indexOf('  const filteredLocalTracks =')),
  ].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const focused = [];
  const opened = [];
  const errors = [];
  const forbidden = new Error('音乐服务拒绝访问（HTTP 403）。');
  let downloadError = forbidden;
  const workspace = {
    rootPath: 'C:/project',
    leftTabs: [],
    rightTabs: [{ id: 'music-tab' }],
    setFocusedPane(pane) { focused.push(pane); },
    openTab(tab, { pane }) {
      opened.push({ tab, pane });
      if (!this.rightTabs.some(existing => existing.id === tab.id)) this.rightTabs.push(tab);
    },
  };
  const download = vm.runInNewContext(`${handlers}\ndownload`, {
    GDStudioVerificationRequired, GD_MUSIC_ORIGIN, tabId: 'music-tab',
    useWorkspaceStore: { getState: () => workspace },
    downloadRequests: { current: new Set() }, downloadedIds: new Set(),
    setDownloading() {}, setNotice() {}, setError: value => errors.push(value),
    musicApi: { async download() { throw downloadError; } },
  });

  await download({ id: '42' });
  assert.equal(opened.length, 0);
  assert.match(errors.at(-1), /HTTP 403/);
  downloadError = new GDStudioVerificationRequired();
  await download({ id: '42' });
  await download({ id: '42' });
  assert.deepEqual(focused, ['right', 'right']);
  assert.equal(opened.length, 2);
  assert.equal(opened[0].tab.id, 'browser:gd-music-verification');
  assert.equal(opened[0].tab.browser.gdMusicProfile, true);
  assert.equal(opened[0].pane, 'right');
  assert.equal(opened[1].tab, opened[0].tab);
  assert.match(errors.at(-1), /返回音乐页重试/);
});
