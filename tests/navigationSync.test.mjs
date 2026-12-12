import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { stableJson } from '../src/utils/jsonTypes.ts';

const source = readFileSync(new URL('../src/components/navigation/navigationSync.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function harness(handler = async () => undefined, values = new Map()) {
  const calls = [];
  const listeners = new Map();
  const timers = new Map();
  let data = { categories: [] };
  let nextTimer = 0;
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const exports = {};
  const logical = { workspace: 'global', folders: [], entries: [] };
  const invoke = async (command, args) => {
    calls.push({ command, args });
    const custom = await handler(command, args);
    if (custom !== undefined) return custom;
    if (command === 'cloud_connect') return { user: 'owner', repo: 'owner/repo', branch: 'main' };
    if (command === 'cloud_credentials') return { github: true, gitlab: false, gitee: false };
    if (command === 'cloud_sync_navigation') return { data: args.local, proxyMode: args.proxyMode, snapshot: { navigationData: args.local, preferences: { proxyMode: args.proxyMode } } };
    if (command === 'cloud_sync_partitions') return { data: logical, changedDuringSync: false };
    throw Error(`Unexpected command: ${command}`);
  };
  vm.runInNewContext(compiled, {
    exports, console, localStorage: storage,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    Event: class { constructor(type) { this.type = type; } },
    window: {
      addEventListener: (type, callback) => listeners.set(type, callback),
      dispatchEvent: event => listeners.get(event.type)?.(event),
      clearTimeout: id => timers.delete(id),
      setTimeout: callback => { timers.set(++nextTimer, callback); return nextTimer; },
    },
    require(name) {
      if (name === './navigationEvents') return { subscribeNavigationData: callback => { listeners.set('nexusdesk-navigation-data-changed', event => callback(event.detail)); return () => listeners.delete('nexusdesk-navigation-data-changed'); } };
      if (name === '@tauri-apps/api/core') return { invoke };
      if (name === '@/utils/globalSettings') return { settingsStorage: storage };
      if (name === '@/utils/api') return { fsApi: { getLogicalSyncData: async () => logical } };
      if (name === '@/stores/workspaceStore') return { useWorkspaceStore: { getState: () => ({ rootPath: 'C:/project' }) } };
      if (name === '@/utils/jsonTypes') return { stableJson };
      if (name === './navigationData') return { CUSTOM_CATEGORY_ID: 'custom-user-sites', loadNavigationData: async () => data, saveNavigationData: value => { data = value; } };
      throw Error(`Unexpected import: ${name}`);
    },
  });
  return { api: exports, calls, values, getData: () => data, setData: value => { data = value; },
    async flush() { for (const [id, callback] of timers) { timers.delete(id); callback(); } for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); },
    change(type) { listeners.get(type)?.({ type }); },
  };
}

test('connection delegates credentials to Rust without storing a Token in frontend settings', async () => {
  const h = harness();
  await h.api.connectNavigationSync('secret', 'owner/repo', 'github');
  assert.equal(h.calls[0].command, 'cloud_connect');
  assert.equal(h.calls[0].args.token, 'secret');
  assert.equal(h.values.has('nexusdesk.navigation.githubToken'), false);
  assert.equal(h.api.getNavigationSyncState().status, 'connected');
});

test('startup reuses backend credentials and sends no saved secret through JS', async () => {
  const h = harness();
  await h.api.initializeNavigationSync();
  assert.equal(h.calls[0].command, 'cloud_credentials');
  assert.equal(h.calls.find(call => call.command === 'cloud_connect').args.token, '');
});

test('partition requests delegate merge and persistence to backend', async () => {
  const h = harness(undefined, new Map([['nexusdesk.cloudSync.logicalPartitions', 'true']]));
  await h.api.connectNavigationSync('', 'owner/repo', 'github');
  const call = h.calls.find(call => call.command === 'cloud_sync_partitions');
  assert.equal(call.args.channel, 'logical');
  assert.equal(call.args.root, 'C:/project');
  assert.equal(h.values.has('nexusdesk.cloudSync.baseline:github:owner/repo:global'), false);
});

test('partition conflict does not prevent navigation synchronization and remains visible', async () => {
  const h = harness(async command => { if (command === 'cloud_sync_partitions') throw Error('云端版本已变化'); }, new Map([['nexusdesk.cloudSync.logicalPartitions', 'true']]));
  await assert.rejects(h.api.connectNavigationSync('', 'owner/repo', 'github'), /版本已变化/);
  assert.ok(h.calls.some(call => call.command === 'cloud_sync_navigation'));
  assert.equal(h.api.getNavigationSyncState().status, 'conflict');
  assert.match(h.api.getNavigationSyncState().fileErrors.logical, /版本已变化/);
});

test('local edits during sync are retained and schedule another synchronization', async () => {
  let h;
  let changed = false;
  h = harness(async (command, args) => {
    if (command === 'cloud_sync_navigation' && !changed) {
      changed = true;
      h.setData({ categories: [{ categoryId: 'custom-user-sites', categoryName: 'new', sites: [] }] });
      return { data: args.local, proxyMode: false, snapshot: {} };
    }
  });
  await h.api.connectNavigationSync('', 'owner/repo', 'github');
  assert.equal(h.getData().categories[0].categoryName, 'new');
  await h.flush();
  assert.equal(h.calls.filter(call => call.command === 'cloud_sync_navigation').length, 2);
});

test('reordered fields leave navigation idle while changing site order syncs once', async () => {
  const local = { categories: [{ categoryId: 'custom-user-sites', categoryName: '我的导航', sites: [
    { id: '1', title: 'First', url: 'https://example.com', desc: '' },
    { id: '2', title: 'Second', url: 'https://example.org' },
  ] }] };
  const app = harness(async (command, args) => {
    if (command !== 'cloud_sync_navigation') return;
    const data = JSON.parse(stableJson(args.local));
    return { data, proxyMode: false, snapshot: { navigationData: data, preferences: { proxyMode: false } } };
  });
  app.setData(local);
  await app.api.connectNavigationSync('', 'owner/repo', 'github');
  assert.equal(app.getData(), local);
  const requests = () => app.calls.filter(call => call.command === 'cloud_sync_navigation').length;
  app.change('nexusdesk-navigation-data-changed');
  await app.flush();
  assert.equal(requests(), 1);
  local.categories[0].sites.reverse();
  app.change('nexusdesk-navigation-data-changed');
  await app.flush();
  assert.equal(requests(), 2);
  assert.equal(app.api.getNavigationSyncState().status, 'connected');
});

test('disconnect cancels pending automatic requests', async () => {
  const h = harness();
  await h.api.connectNavigationSync('', 'owner/repo', 'github');
  h.change('nexusdesk-navigation-data-changed');
  await h.api.disconnectNavigationSync();
  const before = h.calls.length;
  await h.flush();
  assert.equal(h.calls.length, before);
  assert.equal(h.api.getNavigationSyncState().status, 'disconnected');
});
