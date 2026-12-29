import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/components/layout/BottomPanel.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function harness(installed) {
  const layout = { bottomPanelTab: 'terminal', setBottomPanelTab: tab => { layout.bottomPanelTab = tab; } };
  const terminal = { profiles: [], sessions: [], activeSessionId: '', createSession: async () => true };
  const workspace = { rootPath: 'C:/workspace', leftTabs: [], rightTabs: [] };
  const states = [];
  let index = 0;
  let effects = [];
  const GitPanel = () => {};
  const TerminalSession = () => {};
  const mocks = {
    react: {
      useState(initial) {
        const slot = index++;
        if (!(slot in states)) states[slot] = initial;
        return [states[slot], value => { states[slot] = value; }];
      },
      useCallback: callback => callback,
      useRef: initial => ({ current: initial }),
      useEffect: effect => effects.push(effect),
    },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    '@/hooks/useHorizontalOverflow': { useHorizontalOverflow: () => false },
    '@/hooks/useCodexBrowserMcp': { useCodexBrowserMcp: () => [true] },
    '@/utils/api': { gitApi: { isInstalled: async () => installed } },
    '@/stores/layoutStore': { useLayoutStore: () => layout },
    '@/stores/terminalStore': { getTerminalIcon: profile => profile.icon ?? 'terminal', useTerminalStore: Object.assign(() => terminal, { getState: () => terminal, setState: () => {} }) },
    '@/stores/workspaceStore': { useWorkspaceStore: Object.assign(selector => selector(workspace), { getState: () => workspace }) },
    'zustand/react/shallow': { useShallow: selector => selector },
    '@/components/git/GitPanel': { GitPanel },
    './TerminalSession': { TerminalSession },
    '@/components/AppErrorBoundary': { PanelErrorBoundary: 'PanelErrorBoundary' },
    '@dnd-kit/core': { DndContext: 'DndContext', PointerSensor: 'PointerSensor', closestCenter: () => {}, useSensor: () => ({}), useSensors: () => [] },
    '@dnd-kit/sortable': { SortableContext: 'SortableContext', horizontalListSortingStrategy: () => {}, useSortable: () => ({}) },
    '@dnd-kit/utilities': { CSS: { Transform: { toString: () => '' } } },
  };
  const context = {
    exports: {},
    window: { addEventListener() {}, removeEventListener() {} },
    require: name => mocks[name] ?? {},
  };
  vm.runInNewContext(compiled, context);
  function render(visible = true) {
    index = 0;
    effects = [];
    const tree = context.exports.BottomPanel({ visible, onOpenTerminalSettings() {} });
    effects.forEach(effect => effect());
    return tree;
  }
  return { layout, terminal, workspace, render, GitPanel, TerminalSession };
}

test('hiding the panel keeps the selected terminal mounted with its view inactive', () => {
  const f = harness(false);
  f.terminal.sessions = [{ id: 'shell', name: 'Shell', command: '' }];
  f.terminal.activeSessionId = 'shell';
  const findSession = node => {
    if (Array.isArray(node)) return node.map(findSession).find(Boolean);
    if (node?.type === f.TerminalSession) return node.props;
    return node?.props && findSession(node.props.children);
  };

  assert.equal(findSession(f.render(true)).active, true);
  const hidden = findSession(f.render(false));
  assert.equal(hidden.active, false);
  assert.equal(hidden.session, f.terminal.sessions[0]);
});

function contains(tree, type) {
  if (Array.isArray(tree)) return tree.some(child => contains(child, type));
  return !!tree && typeof tree === 'object' && (tree.type === type || contains(tree.props?.children, type));
}
test('Git mounts on first use and stays mounted on a terminal tab', async () => {
  const f = harness(true);
  f.terminal.sessions = [{ id: 'shell', name: 'Shell', command: '' }];
  f.render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(contains(f.render(), f.GitPanel), false);
  f.layout.bottomPanelTab = 'git';
  assert.ok(contains(f.render(), f.GitPanel));
  f.layout.bottomPanelTab = 'terminal';
  assert.ok(contains(f.render(), f.GitPanel));
});


test('only the browser-bound terminal label follows the document title', () => {
  const f = harness(false);
  const tab = { id: 'browser:one', browser: { url: 'https://example.com/', documentTitle: 'Article' } };
  f.workspace.leftTabs = [tab];
  f.terminal.sessions = [
    { id: 'browser', name: 'Codex · 网页', icon: 'codex-browser', cwd: 'C:/workspace', browserTabId: tab.id },
    { id: 'codex', name: 'Codex', icon: 'codex', cwd: 'C:/workspace' },
  ];
  function labelTooltip(node, id) {
    if (Array.isArray(node)) return node.map(child => labelTooltip(child, id)).find(Boolean);
    if (node?.props?.['data-session-id'] === id) return node.props.title;
    return node?.props && labelTooltip(node.props.children, id);
  }
  assert.equal(labelTooltip(f.render(), 'browser'), 'Article');
  tab.browser.documentTitle = 'Updated';
  const updated = f.render();
  assert.equal(labelTooltip(updated, 'browser'), 'Updated');
  assert.equal(labelTooltip(updated, 'codex'), 'C:/workspace');
});

test('new browser conversation reuses the binding and only closes the old session after creation', async () => {
  for (const succeeds of [true, false]) {
    const f = harness(false);
    const session = { id: 'old', name: 'Codex · 网页', icon: 'codex-browser', cwd: 'project', command: 'codex -c bound-target --no-alt-screen' };
    f.terminal.sessions = [session];
    const calls = [];
    f.terminal.createSession = async (profile, cwd) => { calls.push({ profile, cwd }); return succeeds; };
    f.terminal.removeSession = id => calls.push(id);
    function find(node) {
      if (Array.isArray(node)) return node.map(find).find(Boolean);
      if (!node || typeof node !== 'object') return undefined;
      if (node.props?.children === '开始新对话（保留网页）') return node;
      return find(node.props?.children);
    }
    const menu = find(f.render());
    assert.ok(menu);
    menu.props.onSelect();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[0].profile.command, session.command);
    assert.equal(calls[0].profile.icon, 'codex-browser');
    assert.equal(calls[0].cwd, session.cwd);
    assert.equal(calls.length, succeeds ? 2 : 1);
    if (succeeds) assert.equal(calls[1], session.id);
  }
});

test('restored terminal tab without sessions shows Git once detection completes', async () => {
  const f = harness(true);
  f.render();
  assert.equal(f.layout.bottomPanelTab, 'terminal', 'wait for Git detection');
  await new Promise(resolve => setImmediate(resolve));
  f.render();
  assert.equal(f.layout.bottomPanelTab, 'git');
  assert.ok(contains(f.render(), f.GitPanel));
  // 切换项目可能在检测后恢复另一个终端标签页。
  f.layout.bottomPanelTab = 'terminal';
  f.render();
  assert.equal(f.layout.bottomPanelTab, 'git');
});

test('existing terminal sessions stay selected; closing the last session selects Git', async () => {
  const f = harness(true);
  f.terminal.sessions = [{ id: 'shell', name: '终端', command: '' }];
  f.terminal.activeSessionId = 'shell';
  f.render();
  await new Promise(resolve => setImmediate(resolve));
  f.render();
  assert.equal(f.layout.bottomPanelTab, 'terminal');
  f.terminal.sessions = [];
  f.render();
  assert.equal(f.layout.bottomPanelTab, 'git');
});

test('Git is not selected when it is unavailable', async () => {
  const f = harness(false);
  f.render();
  await new Promise(resolve => setImmediate(resolve));
  f.render();
  assert.equal(f.layout.bottomPanelTab, 'terminal');
});

test('configured CLI tools get launch buttons that use their profile', async () => {
  const f = harness(false);
  const claude = { id: 'claude', name: 'Claude', command: 'claude' };
  f.terminal.profiles = [{ id: 'shell', name: '终端', command: '' }, { id: 'codex', name: 'Codex', command: 'codex' }, claude];
  let launch;
  f.terminal.createSession = async (profile, cwd) => { launch = { profile, cwd }; return true; };
  function findButton(node, title) {
    if (Array.isArray(node)) return node.flatMap(child => findButton(child, title));
    if (!node || typeof node !== 'object') return [];
    return [...(node.type === 'button' && node.props.title === title ? [node] : []), ...findButton(node.props?.children, title)];
  }
  const [button] = findButton(f.render(), '启动 Claude');
  assert.ok(button);
  await button.props.onClick();
  assert.deepEqual(launch, { profile: claude, cwd: 'C:/workspace' });
  f.terminal.profiles[0].name = '调试终端';
  f.terminal.profiles[1].name = '代码助手';
  const renamed = f.render();
  for (const title of ['启动 调试终端', '启动 代码助手']) {
    assert.equal(findButton(renamed, title)[0]?.props['aria-label'], title);
  }
});
