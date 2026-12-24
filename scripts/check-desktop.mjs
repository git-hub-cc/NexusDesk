import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [projectArg, portArg] = process.argv.slice(2);
const port = Number(portArg);
assert(projectArg && Number.isInteger(port) && port > 0 && port <= 65535,
  '用法：npm run test:desktop -- <临时项目路径> <WebView2 调试端口>');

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

async function click(socket, selector, label = '', button = 'left') {
  const point = await waitFor(() => evaluate(socket, (selector, label) => {
    for (const element of globalThis.document.querySelectorAll(selector)) {
      if (element.disabled || (label && element.textContent.trim() !== label)) continue;
      const { x, y, width, height } = element.getBoundingClientRect();
      if (width && height) return { x: x + width / 2, y: y + height / 2 };
    }
  }, selector, label), label || selector);
  await command(socket, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await command(socket, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', ...point, button, buttons: button === 'left' ? 1 : 2, clickCount: 1,
  });
  await command(socket, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button, clickCount: 1 });
}

async function shortcut(socket, key) {
  const params = { key: key.toLowerCase(), code: 'Key' + key, windowsVirtualKeyCode: key.charCodeAt(0), modifiers: 2 };
  await command(socket, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...params });
  await command(socket, 'Input.dispatchKeyEvent', { type: 'keyUp', ...params });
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

const main = openTarget('/');
let menu;
try {
  menu = openTarget('/src/native-menu.html');
  await Promise.all([main, menu].map(socket => once(socket, 'open', { signal: AbortSignal.timeout(5000) })));
  await waitFor(() => evaluate(main, name => [...globalThis.document.querySelectorAll('button[aria-label]')]
    .some(button => button.getAttribute('aria-label') === '项目：' + name), path.basename(project)), '项目名称或徽标');
  const fixtureSelector = await waitFor(() => evaluate(main, fixture => {
    const row = [...globalThis.document.querySelectorAll('[data-tree-path]')].find(element =>
      element.dataset.treePath.replaceAll('\\', '/').toLowerCase() === fixture);
    return row ? '[data-tree-path=' + globalThis.CSS.escape(row.dataset.treePath) + '] .tree-entry-name' : null;
  }, fixture.replaceAll('\\', '/').toLowerCase()), '临时项目夹具在文件树中可见');

  await evaluate(menu, () => {
    globalThis.previousRegressionMenu = globalThis.document.getElementById('menu-content');
  });
  await click(main, fixtureSelector, fixtureName);
  // 关闭残留菜单后，等待菜单触发器的防重复打开间隔结束。
  await delay(300);
  await click(main, fixtureSelector, fixtureName, 'right');
  await waitFor(() => evaluate(menu, () => {
    const current = globalThis.document.getElementById('menu-content');
    return current && current !== globalThis.previousRegressionMenu;
  }), '原生菜单已更新为本次右键操作');
  await activateButton(menu, 'button[data-action]', '新建文件...');
  const name = '冲突 回归 ' + randomUUID().slice(0, 8) + '.txt';
  const file = path.join(project, name);
  await click(main, '[role=dialog] input');
  await command(main, 'Input.insertText', { text: name });
  await activateButton(main, '[role=dialog] button', '确定');
  await waitFor(() => stat(file).then(info => info.isFile(), error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  }), '新建文件已写入磁盘');
  await waitFor(() => evaluate(main, label => [...globalThis.document.querySelectorAll('button[aria-label]')]
    .some(button => button.getAttribute('aria-label') === '关闭 ' + label), name), '新建文件的编辑标签');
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
} finally {
  menu?.close();
  main.close();
}
