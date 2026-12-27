import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/components/layout/BottomPanel.tsx', import.meta.url), 'utf8');
const start = source.indexOf('  const openCodexWithBrowser = async () => {');
const end = source.indexOf('  const terminalProfile', start);
const code = ts.transpileModule(source.slice(start, end) + '\nopenCodexWithBrowser();', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const defaultPrompt = '根据网页，';
const customPrompt = '根据网页，总结要点。\n列出来源。';

for (const scenario of [
  { name: 'opens a separate MCP page and pre-fills the multiline prompt', prompt: customPrompt },
  { name: 'opens the MCP page with the default prompt when saving is pending', prompt: defaultPrompt, promptError: new Error('settings save pending') },
  { name: 'opens the MCP page with the default prompt when parsing fails', prompt: defaultPrompt, promptError: new SyntaxError('invalid saved prompt') },
  { name: 'reports an MCP configuration failure without launching Codex', configureFails: true },
]) {
  test(`Codex ${scenario.name}`, async () => {
    const { configureFails, prompt, promptError } = scenario;
    const opened = [], launched = [], errors = [];
    const existing = { id: 'ordinary', browser: { url: 'https://example.com' } };
    let uuid = 0;
    let promptReads = 0;
    await vm.runInNewContext(code, {
      codexBrowserProfile: { id: 'codex-browser', name: 'Codex · 网页', command: 'codex', icon: 'codex-browser' },
      readCodexBrowserMcpEnabled: async () => true,
      DEFAULT_BROWSER_MCP_PROMPT: defaultPrompt,
      readCodexBrowserMcpPrompt: async () => {
        promptReads++;
        if (promptError) throw promptError;
        return customPrompt;
      },
      openBrowserAndWait: async (_, { focusOnCreate }, openTab) => {
        assert.equal(focusOnCreate, false);
        openTab();
      },
      crypto: { randomUUID: () => String(++uuid) },
      useWorkspaceStore: { getState: () => ({
        rootPath: 'project', focusedPane: 'right', rightTabs: [existing],
        openTab: (tab, options) => opened.push({ tab, options }),
      }) },
      invoke: async (command, args) => {
        assert.equal(command, 'codex_browser_mcp_enable');
        assert.equal(args.initialUrl, opened[0].tab.browser.url);
        if (configureFails) throw new Error('configuration failed');
        return [`mcp_servers.nexusdesk-browser.initial_url="${args.initialUrl}"`];
      },
      createSession: async (profile, root, initialPaste) => {
        launched.push({ profile, root, initialPaste });
        return true;
      },
      useTerminalStore: { getState: () => ({ activeSessionId: 'terminal' }), setState: value => errors.push(value) },
      setExitedSessions: callback => callback({}), setBottomPanelTab: () => {},
    });
    assert.equal(opened.length, 1);
    assert.equal(launched.length, configureFails ? 0 : 1);
    assert.equal(errors.length, configureFails ? 1 : 0);
    assert.equal(promptReads, configureFails ? 0 : 1);
    if (configureFails) assert.match(errors[0].launchError, /configuration failed/);
    assert.equal(existing.browser.monitorNetwork, undefined);
    if (!configureFails) {
      assert.equal(opened[0].options.pane, 'right');
      assert.equal(opened[0].tab.browser.monitorNetwork, undefined);
      assert.equal(opened[0].tab.browser.automation, true);
      assert.match(opened[0].tab.browser.url, /^about:blank#codex-/);
      assert.equal(launched[0].root, 'project');
      assert.equal(launched[0].initialPaste, prompt);
      assert.equal(launched[0].profile.id, 'codex-browser');
      assert.equal(launched[0].profile.name, 'Codex · 网页');
      assert.equal(launched[0].profile.icon, 'codex-browser');
      assert.match(launched[0].profile.command, /^codex /);
      assert.ok(launched[0].profile.command.endsWith('--no-alt-screen'));
      assert.ok(!launched[0].profile.command.includes('winget'));
      assert.ok(launched[0].profile.command.includes(`-c 'mcp_servers.nexusdesk-browser.initial_url="${opened[0].tab.browser.url}"'`));
    }
  });
}

test('launch stops when the saved setting is disabled even if the button was visible', async () => {
  let settingReads = 0;
  await vm.runInNewContext(code, {
    browserMcpEnabled: true,
    readCodexBrowserMcpEnabled: async () => {
      settingReads++;
      return false;
    },
    useWorkspaceStore: { getState: () => assert.fail('Workspace accessed after Browser MCP was disabled') },
    invoke: () => assert.fail('Browser MCP configured after it was disabled'),
    createSession: () => assert.fail('Codex launched from the disabled browser entry'),
  });
  assert.equal(settingReads, 1);
});

for (const failAt of ['settings', 'WebView']) {
  test(`launch stops and reports a ${failAt} error`, async () => {
    const errors = [];
    await vm.runInNewContext(code, {
      readCodexBrowserMcpEnabled: async () => {
        if (failAt === 'settings') throw new Error('settings');
        return true;
      },
      crypto: { randomUUID: () => 'new-page' },
      useWorkspaceStore: { getState: () => ({}) },
      openBrowserAndWait: async () => {
        assert.equal(failAt, 'WebView');
        throw new Error('WebView');
      },
      invoke: () => assert.fail('Browser MCP configured after launch failed'),
      useTerminalStore: { setState: ({ launchError }) => errors.push(launchError) },
      setBottomPanelTab: () => {},
    });
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes(failAt));
  });
}
