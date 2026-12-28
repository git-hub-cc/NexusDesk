import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import React from 'react';
import ts from 'typescript';
import { paths } from './helpers/loadSource.mjs';

function titleBar({ rootPath = null, exists = async () => true, confirmed = false, launchError = null, cloneRepository = async () => {}, launchProject = async () => true } = {}) {
  const states = [];
  let cursor = 0;
  const prompts = [], errors = [], opened = [], checked = [], launched = [];
  let state = { rootPath, recentProjects: ['C:/existing', 'C:/missing'] };
  const store = Object.assign(() => state, { setState: update => { state = { ...state, ...update(state) }; } });
  const source = readFileSync(new URL('../src/components/layout/TitleBar.tsx', import.meta.url), 'utf8').replace(/^import .*;\r?$/gm, '');
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS } }).outputText, {
    exports, React, ...paths, snapshotCommit: null, gitApi: { cloneRepository },
    useEffect() {},
    settingsStorage: { getItem: () => null },
    openProject: async (path, options) => {
      launched.push({ path, newWindow: !!options?.newWindow });
      if (launchError) throw launchError;
      opened.push(path);
      return launchProject(path);
    },
    useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }]; },
    getCurrentWindow: () => ({}), useWorkspaceStore: store, useLayoutStore: () => ({}),
    fsApi: { projectDirectoryExists: async path => { checked.push(path); return exists(path); } },
    confirmAction: async (...args) => { prompts.push(args); return confirmed; }, showError: error => errors.push(error),
    DropdownMenu: Object.fromEntries(['Root', 'Trigger', 'Portal', 'Content', 'Item', 'Separator'].map(key => [key, `Menu.${key}`])),
    Dialog: Object.fromEntries(['Root', 'Portal', 'Overlay', 'Content', 'Title', 'Close'].map(key => [key, `Dialog.${key}`])),
    DialogShell: 'DialogShell', CreateProjectDialog: 'CreateProjectDialog', CloneProjectDialog: 'CloneProjectDialog', SftpConnectDialog: 'SftpConnectDialog',
    ...Object.fromEntries(['Check', 'FolderTree', 'Link', 'PanelBottom', 'Minus', 'Square', 'X', 'ChevronDown', 'Trash2'].map(key => [key, key])),
    nexusdeskIcon: '', console,
  });
  function render(props) {
    cursor = 0;
    const nodes = [];
    function visit(node) { if (!React.isValidElement(node)) return; nodes.push(node); React.Children.forEach(node.props.children, visit); }
    visit(exports.TitleBar(props));
    return nodes;
  }
  return { render, prompts, errors, opened, checked, launched, state: () => state,
    item: path => render().find(node => node.type === 'Menu.Item' && node.key === path),
    removeButton: path => render().find(node => node.type === 'button' && node.props['aria-label'] === `删除最近项目记录：${path}`),
    async remove(path) {
      render().find(node => node.type === 'button' && node.props['aria-label'] === `删除最近项目记录：${path}`).props.onClick({ stopPropagation() {} });
      await new Promise(resolve => setImmediate(resolve));
    },
    async select(path) {
      render().find(node => node.type === 'Menu.Item' && node.key === path).props.onSelect();
      await new Promise(resolve => setImmediate(resolve));
    },
    refresh: () => render().find(node => node.props.onBeforeOpen).props.onBeforeOpen(),
  };
}

test('cloning signals completion before opening the project', async () => {
  const events = [];
  let finishOpening;
  const opening = new Promise(resolve => { finishOpening = resolve; });
  const bar = titleBar({
    cloneRepository: async (...args) => { events.push(['clone', ...args]); },
    launchProject: async path => { events.push(['open', path]); await opening; return true; },
  });
  bar.render().find(node => node.type === 'Menu.Item' && node.props.children === '克隆 Git 项目...').props.onSelect();
  const dialog = bar.render().find(node => node.type === 'CloneProjectDialog');
  const task = dialog.props.onClone('request', 'https://example.invalid/repo.git', 'C:/repo', undefined, () => events.push(['cloned']));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [
    ['clone', 'request', 'https://example.invalid/repo.git', 'C:/repo', undefined],
    ['cloned'],
    ['open', 'C:/repo'],
  ]);
  finishOpening();
  await task;
});

test('recent projects refresh missing colors and clear them when a directory returns', async () => {
  let missing = true;
  const bar = titleBar({ exists: async path => path !== 'C:/missing' || !missing });
  await bar.refresh();
  assert.match(bar.item('C:/missing').props.className, /recent-project-missing/);
  assert.doesNotMatch(bar.item('C:/existing').props.className, /recent-project-missing/);
  missing = false;
  await bar.refresh();
  assert.doesNotMatch(bar.item('C:/missing').props.className, /recent-project-missing/);
});

test('project badge shows two letters or one Chinese character and retains the full name', () => {
  for (const [rootPath, shortName, fullName] of [
    ['C:/NexusDesk', 'NE', 'NexusDesk'],
    ['C:/笔记项目', '笔', '笔记项目'],
    [null, 'NE', 'NexusDesk'],
  ]) {
    const bar = titleBar({ rootPath });
    const badge = bar.render().find(node => node.props.className?.includes('project-badge'));
    const expanded = bar.render({ expanded: true }).find(node => node.props.className?.includes('project-name-button'));
    assert.equal(badge.props.children, shortName);
    assert.equal(badge.props.title, fullName);
    assert.equal(expanded.props.title, fullName);
    assert.equal(badge.props['aria-label'], '项目：' + fullName);
    assert.equal(expanded.props['aria-label'], badge.props['aria-label']);
  }
});

test('new project launches a process and leaves the current project intact', async () => {
  const bar = titleBar({ rootPath: 'C:/current' });
  await bar.select('C:/existing');
  assert.equal(bar.render().find(node => node.type === 'Dialog.Root').props.open, true);
  await bar.render().find(node => node.type === 'button' && node.props.onClick?.name === 'openInNewWindow').props.onClick();
  assert.deepEqual(bar.launched, [{ path: 'C:/existing', newWindow: true }]);
  assert.equal(bar.render().find(node => node.type === 'Dialog.Root').props.open, false);
  assert.equal(bar.state().rootPath, 'C:/current');
  assert.deepEqual(bar.opened, ['C:/existing']);
});

test('process launch failure keeps the project dialog open and displays the error', async () => {
  const bar = titleBar({ rootPath: 'C:/current', launchError: 'Cannot start instance' });
  await bar.select('C:/existing');
  await bar.render().find(node => node.type === 'button' && node.props.onClick?.name === 'openInNewWindow').props.onClick();
  assert.equal(bar.render().find(node => node.type === 'Dialog.Root').props.open, true);
  const alert = bar.render().find(node => node.props.role === 'alert');
  assert.match(React.Children.toArray(alert.props.children).join(''), /Cannot start instance/);
  assert.deepEqual(bar.opened, []);
});

for (const confirmed of [false, true]) {
  test(`missing project prompts and ${confirmed ? 'removes only its record' : 'keeps its record'}`, async () => {
    const bar = titleBar({ exists: async () => false, confirmed });
    await bar.select('C:/missing');
    assert.equal(bar.prompts.length, 1);
    assert.match(bar.prompts[0][0], /C:\/missing/);
    assert.equal(bar.state().recentProjects.includes('C:/missing'), !confirmed);
    assert.ok(bar.state().recentProjects.includes('C:/existing'));
    assert.deepEqual(bar.opened, []);
  });
}

test('click checks a current project deleted after opening the menu', async () => {
  let exists = true;
  const bar = titleBar({ rootPath: 'C:/existing', exists: async () => exists });
  await bar.refresh();
  exists = false;
  await bar.select('C:/existing');
  assert.equal(bar.prompts.length, 1);
  assert.deepEqual(bar.opened, []);
});

test('recent projects recognize the current project with Windows separators', async () => {
  const bar = titleBar({ rootPath: String.raw`C:\existing` });
  assert.match(bar.item('C:/existing').props.className, /bg-ide-selection/);
  await bar.select('C:/existing');
  assert.deepEqual(bar.checked, ['C:/existing']);
  assert.deepEqual(bar.launched, []);
});

test('existing project opens and directory check errors do not offer removal', async () => {
  const bar = titleBar();
  await bar.select('C:/existing');
  assert.deepEqual(bar.opened, ['C:/existing']);
  const failed = titleBar({ exists: async () => { throw new Error('access denied'); } });
  await failed.select('C:/existing');
  assert.equal(failed.prompts.length, 0);
  assert.match(failed.errors[0], /access denied/);
  assert.deepEqual(failed.opened, []);
  assert.equal(failed.state().recentProjects.length, 2);
});

test('opening the first local project switches process and forwards launcher page URLs', async () => {
  const source = readFileSync(new URL('../src/features/workspace/utils/openProject.ts', import.meta.url), 'utf8').replace(/^import .*;\r?$/gm, '');
  const exports = {};
  const calls = [];
  const state = {
    rootPath: null,
    leftTabs: [{ browser: { url: 'https://example.invalid/' } }],
    rightTabs: [{ browser: { url: 'https://example.invalid/' } }, { path: 'notes.md' }],
    setProject: () => assert.fail('local project must open in its own process'),
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports, isTauri: () => true, isRemotePath: () => false, isSnapshot: false,
    useWorkspaceStore: { getState: () => state },
    confirmOpenDatabaseChanges: async () => true,
    flushPendingWrites: async () => calls.push('flush files'),
    flushGlobalSettings: async () => calls.push('flush settings'),
    invoke: async (command, args) => { calls.push([command, JSON.parse(JSON.stringify(args))]); return 123; },
  });
  assert.equal(await exports.openProject('C:/project', { files: ['C:/notes.md'] }), true);
  assert.deepEqual(calls, [
    'flush files', 'flush settings',
    ['switch_project_instance', {
      path: 'C:/project', handoff: { browserUrls: ['https://example.invalid/'], files: ['C:/notes.md'] },
    }],
  ]);
});

test('recent project rows expose an accessible remove button', () => {
  const bar = titleBar();
  assert.ok(bar.removeButton('C:/existing'));
});

test('removing a missing project clears its record without confirmation', async () => {
  const bar = titleBar({ exists: async path => path !== 'C:/missing' });
  await bar.remove('C:/missing');
  assert.equal(bar.prompts.length, 0);
  assert.deepEqual(bar.state().recentProjects, ['C:/existing']);
});

for (const confirmed of [false, true]) {
  test(`removing an existing project ${confirmed ? 'clears' : 'keeps'} its record after confirmation`, async () => {
    const bar = titleBar({ confirmed });
    await bar.remove('C:/existing');
    assert.equal(bar.prompts.length, 1);
    assert.match(bar.prompts[0][0], /项目仍然存在/);
    assert.equal(bar.state().recentProjects.includes('C:/existing'), !confirmed);
    assert.ok(bar.state().recentProjects.includes('C:/missing'));
  });
}
