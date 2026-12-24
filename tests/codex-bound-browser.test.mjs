import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BoundPage } from '../src-tauri/src/commands/codex/codex_browser_mcp.mjs';

const target = (id, url) => ({ id, url, type: 'page' });

test('唯一初始网页绑定后，导航和重定向不会切换到其他同地址网页', () => {
  const page = new BoundPage('', 'about:blank#codex-a');
  assert.equal(page.chooseTarget([
    target('other', 'https://example.com'), target('bound', page.initialUrl),
  ]).id, 'bound');
  assert.equal(page.chooseTarget([
    target('other', 'https://redirect.example'),
    target('bound', 'https://redirect.example'),
  ]).id, 'bound');
});

test('绑定目标消失、重建或连接断开时，拒绝回退到其他网页', () => {
  const page = new BoundPage('', 'about:blank#codex-a');
  page.chooseTarget([target('bound', page.initialUrl)]);
  assert.throws(() => page.chooseTarget([target('replacement', page.initialUrl)]));
  page.closed = true;
  assert.throws(() => page.chooseTarget([target('bound', page.initialUrl)]));
});

test('初次定位失败或标识重复时不选择任意页面', () => {
  const page = new BoundPage('', 'about:blank#codex-a');
  assert.throws(() => page.chooseTarget([target('other', 'https://example.com')]));
  assert.throws(() => page.chooseTarget([
    target('a', page.initialUrl), target('b', page.initialUrl),
  ]));
  assert.equal(page.targetId, undefined);
});

test('固定 targetId 后首次连接也不再依赖初始地址', () => {
  const page = new BoundPage('', 'about:blank#codex-a');
  page.targetId = 'bound';
  assert.equal(page.chooseTarget([target('bound', 'https://new.example')]).id, 'bound');
});

test('工具拒绝其他网页请求 ID 和打开、切换网页的操作', async () => {
  const page = new BoundPage('', '');
  page.connect = async () => {};
  page.send = async () => { throw new Error('不应调用 CDP'); };
  await assert.rejects(page.call('get_network_request', { requestId: 'other-page' }), /不属于绑定网页/);
  await assert.rejects(page.call('new_page', { url: 'https://example.com' }), /只允许访问绑定网页/);
  await assert.rejects(page.call('select_page', { pageId: 2 }), /只允许访问绑定网页/);
});

test('MCP 启动握手只暴露绑定网页工具，不暴露通用 CDP 或切换目标接口', () => {
  const script = fileURLToPath(new URL('../src-tauri/src/commands/codex/codex_browser_mcp.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '', 'about:blank#codex-a', 'bound'], {
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ].map(value => JSON.stringify(value)).join('\n') + '\n',
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(responses.length, 2);
  assert.equal(responses[0].result.serverInfo.name, 'nexusdesk-bound-browser');
  const names = responses[1].result.tools.map(tool => tool.name);
  assert.ok(names.includes('navigate_page'));
  assert.ok(names.includes('get_network_request'));
  assert.ok(!names.includes('new_page'));
  assert.ok(!names.includes('select_page'));
});
