import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [projectArg, portArg, mode, ...extraArgs] = process.argv.slice(2);
const port = Number(portArg);
assert(projectArg && Number.isInteger(port) && port > 0 && port <= 65535 &&
  (mode === undefined || mode === '--workspace') && extraArgs.length === 0,
  '用法：npm run test:desktop -- <临时项目路径> <WebView2 调试端口> [--workspace]');
const checkWorkspace = mode === '--workspace';

const project = await realpath(projectArg);
const fixtureName = '桌面 回归夹具.txt';
const fixtureText = 'NexusDesk desktop regression fixture';
const fixture = path.join(project, fixtureName);
assert.equal(await readFile(fixture, 'utf8'), fixtureText, '请使用桌面验收临时项目');

const devOrigin = 'http://127.0.0.1:1420';
const endpoint = new URL('http://127.0.0.1:' + port);
const response = await fetch(new URL('/json/list', endpoint), { signal: AbortSignal.timeout(5000) });
assert(response.ok, '无法读取 WebView2 调试目标');
const targets = await response.json();

function openTarget(pagePath) {
  const target = targets.find(item => item.type === 'page' && item.url === devOrigin + pagePath);
  assert(target, '缺少 WebView2 调试目标 ' + pagePath);
  const url = new URL(target.webSocketDebuggerUrl);
  assert(url.protocol === 'ws:' && url.host === endpoint.host, 'WebView2 调试目标必须使用本机测试端口');
  return new WebSocket(url);
}

let nextId = 0;
function command(socket, method, params) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(method + ' 响应超时'));
    }, 5000);
    socket.addEventListener('message', event => {
      const reply = JSON.parse(event.data);
      if (reply.id !== id) return;
      clearTimeout(timer);
      controller.abort();
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    }, { signal: controller.signal });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(socket, fn, ...args) {
  const result = await command(socket, 'Runtime.evaluate', {
    expression: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

async function waitFor(check, description) {
  const deadline = Date.now() + 12000;
  do {
    const value = await check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('等待超时：' + description);
}

async function click(socket, selector, label = '', button = 'left', clickCount = 1) {
  const point = await waitFor(() => evaluate(socket, (selector, label) => {
    for (const element of globalThis.document.querySelectorAll(selector)) {
      if (element.disabled || (label && element.textContent.trim() !== label)) continue;
      const { x, y, width, height } = element.getBoundingClientRect();
      const point = { x: x + width / 2, y: y + height / 2 };
      if (width && height && element.contains(globalThis.document.elementFromPoint(point.x, point.y))) return point;
    }
  }, selector, label), label || selector);
  await clickPoint(socket, point, button, clickCount);
}

async function clickPoint(socket, point, button = 'left', clickCount = 1) {
  await command(socket, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await command(socket, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', ...point, button, buttons: button === 'left' ? 1 : 2, clickCount,
  });
  await command(socket, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button, clickCount });
}

async function pressKey(socket, key, windowsVirtualKeyCode, modifiers = 0) {
  const code = key.length === 1 ? 'Key' + key.toUpperCase() : key;
  const params = { key, code, windowsVirtualKeyCode, modifiers };
  await command(socket, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...params });
  await command(socket, 'Input.dispatchKeyEvent', { type: 'keyUp', ...params });
}

function shortcut(socket, key) {
  return pressKey(socket, key.toLowerCase(), key.charCodeAt(0), 2);
}

async function openContextMenu(main, menu, selector, label = '') {
  await evaluate(menu, () => {
    globalThis.previousRegressionMenu = globalThis.document.getElementById('menu-content');
  });
  // 等待上一次菜单关闭后的防重复打开间隔结束。
  await delay(350);
  await click(main, selector, label, 'right');
  await waitFor(() => evaluate(menu, () => {
    const current = globalThis.document.getElementById('menu-content');
    return current && current !== globalThis.previousRegressionMenu;
  }), '原生菜单已更新为本次右键操作');
}

async function selectTab(main, selector) {
  const point = await waitFor(() => evaluate(main, selector => {
    const tab = globalThis.document.querySelector(selector);
    if (!tab) return;
    tab.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'instant' });
    const bounds = tab.getBoundingClientRect();
    const viewport = tab.closest('[data-tabs-container]').getBoundingClientRect();
    const left = Math.max(bounds.left, viewport.left);
    const right = Math.min(bounds.right, viewport.right);
    const x = (left + right) / 2;
    const y = (bounds.top + bounds.bottom) / 2;
    if (left < right && tab.contains(globalThis.document.elementFromPoint(x, y))) return { x, y };
  }, selector), '编辑标签可点击');
  await clickPoint(main, point);
}

async function activateButton(socket, selector, label, dismissSaveError = false) {
  await waitFor(() => evaluate(socket, (selector, label, dismissSaveError) => {
    const acknowledge = [...globalThis.document.querySelectorAll('button[data-dialog-action=confirm]')]
      .find(button => button.textContent.trim() === '知道了' && button.closest('[role=dialog]')?.textContent.includes('FILE_CONFLICT'));
    if (dismissSaveError && acknowledge) {
      acknowledge.click();
      return false;
    }
    const button = [...globalThis.document.querySelectorAll(selector)].find(element =>
      !element.disabled && element.getBoundingClientRect().width && element.textContent.trim() === label);
    button?.click();
    return Boolean(button);
  }, selector, label, dismissSaveError), label);
}

async function treeFile(main, file) {
  return waitFor(() => evaluate(main, target => {
    const row = [...globalThis.document.querySelectorAll('[data-tree-path]')].find(element =>
      element.dataset.treePath.replaceAll('\\', '/').toLowerCase() === target);
    return row ? '[data-tree-path=' + globalThis.CSS.escape(row.dataset.treePath) + '] .tree-entry-name' : null;
  }, file.replaceAll('\\', '/').toLowerCase()), '文件树中可见 ' + path.basename(file));
}

function tabCloseButton(name) {
  return 'button[aria-label=' + JSON.stringify('关闭 ' + name) + ']';
}

function tabIsPresent(main, name) {
  return evaluate(main, selector => Boolean(globalThis.document.querySelector(selector)), tabCloseButton(name));
}

async function fileExists(file) {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const main = openTarget('/');
let menu;
try {
  menu = openTarget('/src/native-menu.html');
  await Promise.all([main, menu].map(socket => once(socket, 'open', { signal: AbortSignal.timeout(5000) })));
  await waitFor(() => evaluate(main, name => [...globalThis.document.querySelectorAll('button[aria-label]')]
    .some(button => button.getAttribute('aria-label') === '项目：' + name), path.basename(project)), '项目名称或徽标');
  const fixtureSelector = await treeFile(main, fixture);
  await click(main, fixtureSelector, fixtureName);
  await openContextMenu(main, menu, fixtureSelector, fixtureName);
  await activateButton(menu, 'button[data-action]', '新建文件...');
  const name = '冲突 回归 ' + randomUUID().slice(0, 8) + '.txt';
  const file = path.join(project, name);
  await click(main, '[role=dialog] input');
  await command(main, 'Input.insertText', { text: name });
  await activateButton(main, '[role=dialog] button', '确定');
  await waitFor(() => fileExists(file), '新建文件已写入磁盘');
  await waitFor(() => tabIsPresent(main, name), '新建文件的编辑标签');
  console.log('原生菜单 WebView 已创建测试文件');

  const editor = '.cm-content[contenteditable=true]';
  const original = '保存基线';
  const edited = '编辑器中的未保存内容';
  const external = '外部程序写入的磁盘内容';
  const editorShows = text => evaluate(main, (selector, text) => [...globalThis.document.querySelectorAll(selector)]
    .some(element => element.getBoundingClientRect().width && element.innerText === text), editor, text);
  await click(main, editor);
  await command(main, 'Input.insertText', { text: original });
  await shortcut(main, 'S');
  await waitFor(async () => (await readFile(file, 'utf8')) === original, '初始内容保存到磁盘');
  await shortcut(main, 'A');
  await command(main, 'Input.insertText', { text: edited });
  await writeFile(file, external, 'utf8');
  await shortcut(main, 'S');
  await waitFor(() => evaluate(main, () => globalThis.document.body.innerText.includes('文件已被外部修改')), '外部修改冲突提示');
  assert(await editorShows(edited), '冲突后应保留未保存的编辑内容');
  assert.equal(await readFile(file, 'utf8'), external, '冲突后应保留外部写入的磁盘内容');
  await activateButton(main, '[role=alert] button', '载入磁盘版本', true);
  await activateButton(main, 'button[data-dialog-action=confirm]', '载入磁盘版本', true);
  await waitFor(() => editorShows(external), '编辑器已载入磁盘版本');
  assert.equal(await readFile(file, 'utf8'), external);
  console.log('UI-03 通过：冲突时保留两份内容，载入后编辑器与磁盘一致');

  if (checkWorkspace) {
    const saved = '关闭前保存的内容';
    await click(main, editor, external);
    await shortcut(main, 'A');
    await command(main, 'Input.insertText', { text: saved });
    await shortcut(main, 'S');
    await waitFor(async () => (await readFile(file, 'utf8')) === saved, '保存关闭前的内容');
    await click(main, tabCloseButton(name));
    await waitFor(async () => !(await tabIsPresent(main, name)), '关闭已保存的标签');
    await click(main, await treeFile(main, file), name, 'left', 2);
    await waitFor(() => editorShows(saved), '重新打开后显示已保存内容');
    console.log('UI-02 通过：中文路径中的文件保存、关闭并重新打开');

    const renamedName = '重命名 ' + name;
    const renamedFile = path.join(project, renamedName);
    await click(main, await treeFile(main, file), name);
    await pressKey(main, 'F2', 113);
    await click(main, '[role=dialog] input');
    await shortcut(main, 'A');
    await command(main, 'Input.insertText', { text: renamedName });
    await activateButton(main, '[role=dialog] button', '确定');
    await waitFor(async () => await fileExists(renamedFile) && !(await fileExists(file)) &&
      await tabIsPresent(main, renamedName), '重命名后同步磁盘与标签');

    const renamedSelector = await treeFile(main, renamedFile);
    await click(main, renamedSelector, renamedName);
    await pressKey(main, 'Delete', 46);
    await activateButton(main, 'button[data-dialog-action=confirm]', '删除');
    await waitFor(async () => !(await fileExists(renamedFile)) && !(await tabIsPresent(main, renamedName)),
      '删除后同步磁盘与标签');
    await waitFor(async () => !(await evaluate(main, selector => Boolean(globalThis.document.querySelector(selector)),
      renamedSelector)), '删除后移除文件树条目');
    await waitFor(() => evaluate(main, selector => {
      const tree = globalThis.document.querySelector(selector)?.closest('.explorer-tree');
      tree?.focus();
      return tree && tree === globalThis.document.activeElement;
    }, fixtureSelector), '文件树恢复键盘焦点');
    await shortcut(main, 'Z');
    await waitFor(() => fileExists(renamedFile), '撤销删除后恢复文件');
    await treeFile(main, renamedFile);
    assert.equal(await readFile(renamedFile, 'utf8'), saved);
    console.log('UI-05 部分通过：新建、重命名、删除和撤销删除');

    await click(main, await treeFile(main, renamedFile), renamedName, 'left', 2);
    await waitFor(() => editorShows(saved), '打开已恢复的文件');
    await click(main, fixtureSelector, fixtureName, 'left', 2);
    await waitFor(() => editorShows(fixtureText), '打开分屏搜索夹具');
    const leftTabs = '[data-tabs-container=left]';
    const rightTabs = '[data-tabs-container=right]';
    const fixtureTab = '[data-tab-id][aria-label=' + JSON.stringify(fixtureName) + ']';
    await openContextMenu(main, menu, leftTabs + ' ' + fixtureTab);
    await click(menu, 'button[data-action]', '向右拆分');
    await waitFor(() => evaluate(main, selector => Boolean(globalThis.document.querySelector(selector)),
      rightTabs + ' ' + fixtureTab), '夹具标签已拆分到右侧');
    await selectTab(main, leftTabs + ' [data-tab-id]:has(' + tabCloseButton(renamedName) + ')');
    await waitFor(() => editorShows(saved), '切换到左侧的已恢复文件');
    const rightEditor = '#right-editor[data-panel] ';
    await click(main, rightEditor + editor, fixtureText);
    await shortcut(main, 'F');
    await click(main, rightEditor + '.cm-search input[name=search]');
    await command(main, 'Input.insertText', { text: 'regression fixture' });
    await pressKey(main, 'Enter', 13);
    await waitFor(() => evaluate(main, selector => [...globalThis.document.querySelectorAll(selector)]
      .some(element => element.textContent === 'regression fixture'), rightEditor + '.cm-searchMatch'), '右侧编辑器定位搜索结果');
    console.log('UI-04 通过：向右拆分、切换标签、在右侧编辑器搜索定位');
  }
} finally {
  menu?.close();
  main.close();
}
