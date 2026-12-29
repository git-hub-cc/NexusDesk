import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [projectArg, portArg, mode, restartFlag, programArg, ...extraArgs] = process.argv.slice(2);
const port = Number(portArg);
assert(projectArg && Number.isInteger(port) && port > 0 && port <= 65535 &&
  (mode === undefined || mode === '--workspace') &&
  (restartFlag === undefined || (mode === '--workspace' && restartFlag === '--restart' && programArg)) &&
  (!extraArgs.length || (programArg && extraArgs.length === 1 && extraArgs[0] === '--native-drag')),
  '用法：npm run test:desktop -- <临时项目路径> <WebView2 调试端口> [--workspace [--restart <开发版程序路径> [--native-drag]]]');
const checkWorkspace = mode === '--workspace';
const program = programArg && await realpath(programArg);

const project = await realpath(projectArg);
const fixtureName = '桌面 回归夹具.txt';
const fixtureText = 'NexusDesk desktop regression fixture';
const fixture = path.join(project, fixtureName);
assert.equal(await readFile(fixture, 'utf8'), fixtureText, '请使用桌面验收临时项目');
const dragFolder = extraArgs.length ? path.join(project, '拖放目标 ' + randomUUID().slice(0, 8)) : null;
if (dragFolder) {
  assert.equal(process.platform, 'win32', '原生拖放需要 Windows');
  await mkdir(dragFolder);
}

const devOrigin = 'http://127.0.0.1:1420';
let debugPort = port;
const runtimeErrors = [];
let server;
let child;

async function openTarget(pagePath) {
  const endpoint = new URL('http://127.0.0.1:' + debugPort);
  const target = await waitFor(async () => {
    let response;
    try {
      response = await fetch(new URL('/json/list', endpoint), { signal: AbortSignal.timeout(1000) });
    } catch {
      return;
    }
    if (!response.ok) return;
    const targets = await response.json();
    return targets.find(item => item.type === 'page' && item.url === devOrigin + pagePath);
  }, 'WebView2 调试目标 ' + pagePath, 30000);
  const url = new URL(target.webSocketDebuggerUrl);
  assert(url.protocol === 'ws:' && url.host === endpoint.host, 'WebView2 调试目标必须使用本机测试端口');
  const socket = new WebSocket(url);
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  return socket;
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
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

async function waitFor(check, description, timeout = 12000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('等待超时：' + description);
}

async function startDesktop(requestedPort) {
  const probe = net.createServer();
  probe.listen(requestedPort, '127.0.0.1');
  await once(probe, 'listening');
  debugPort = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  const started = performance.now();
  child = spawn(program, ['--project', project], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort} --remote-debugging-address=127.0.0.1` },
    stdio: 'inherit',
  });
  await once(child, 'spawn');
  return started;
}

async function waitForProject(main, started) {
  await waitFor(() => evaluate(main, name => [...globalThis.document.querySelectorAll('button[aria-label]')]
    .some(button => button.getAttribute('aria-label') === '项目：' + name && !button.disabled && button.getClientRects().length),
  path.basename(project)), '可交互的项目按钮', 30000);
  await treeFile(main, fixture);
  if (started !== undefined) {
    const navigation = await evaluate(main, () => {
      const entry = globalThis.performance.getEntriesByType('navigation')[0];
      return { navigationToInteractiveMs: Math.round(entry.domInteractive), navigationToProjectMs: Math.round(globalThis.performance.now()) };
    });
    console.log(JSON.stringify({ launchToProjectMs: Math.round(performance.now() - started), ...navigation }));
  }
}

async function closeDesktop(main) {
  assert.equal(child.exitCode, null, '测试程序提前退出');
  const closeRequested = evaluate(main, () => globalThis.document.querySelector('button[aria-label="关闭窗口"]').click()).catch(error => {
    // 主 WebView 可能在回复关闭操作前销毁。
    if (main.readyState === WebSocket.OPEN) throw error;
  });
  const [[code, signal]] = await Promise.all([once(child, 'exit', { signal: AbortSignal.timeout(12000) }), closeRequested]);
  assert.deepEqual([code, signal], [0, null], '测试窗口未正常关闭');
}

function splitGeometry(main) {
  return evaluate(main, () => {
    const left = globalThis.document.querySelector('#left-editor[data-panel]')?.getBoundingClientRect();
    const right = globalThis.document.querySelector('#right-editor[data-panel]')?.getBoundingClientRect();
    if (!left?.width || !right?.width) return;
    return { x: (left.right + right.left) / 2, y: (left.top + left.bottom) / 2,
      width: right.right - left.left, left: left.left, ratio: left.width / (left.width + right.width) };
  });
}

async function dragSplit(main, ratio) {
  const { x, y, width, left } = await waitFor(() => splitGeometry(main), '可见分屏');
  await command(main, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await command(main, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  const target = left + width * ratio;
  try {
    await command(main, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: target, y, button: 'left', buttons: 1 });
  } finally {
    await command(main, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: target, y, button: 'left', clickCount: 1 });
  }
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
    const title = tab.querySelector('span[title]');
    if (!title) return;
    const bounds = title.getBoundingClientRect();
    const viewport = tab.closest('[data-tabs-container]').getBoundingClientRect();
    const left = Math.max(bounds.left, viewport.left);
    const right = Math.min(bounds.right, viewport.right);
    const x = (left + right) / 2;
    const y = (bounds.top + bounds.bottom) / 2;
    const hit = globalThis.document.elementFromPoint(x, y);
    if (left < right && title.contains(hit)) return { x, y, hit: hit.tagName };
  }, selector), '编辑标签可点击');
  await clickPoint(main, { x: point.x, y: point.y });
  return point;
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

async function checkNativeDrag(main, sourceSelector) {
  const target = path.join(dragFolder, fixtureName);
  const folderSelector = await treeFile(main, dragFolder);
  async function verify(file, absent) {
    await waitFor(async () => await fileExists(file) && !(await fileExists(absent)), '移动后磁盘路径 ' + file);
    assert.equal(await readFile(file, 'utf8'), fixtureText);
    const selector = await treeFile(main, file);
    await waitFor(() => evaluate(main, (tab, expected, removed) => {
      const title = globalThis.document.querySelector(tab)?.closest('[data-tab-id]')?.querySelector('span[title]')?.title;
      return title?.replaceAll('\\', '/') === expected &&
        ![...globalThis.document.querySelectorAll('[data-tree-path]')].some(row =>
          row.dataset.treePath.replaceAll('\\', '/') === removed);
    }, tabCloseButton(fixtureName), file.replaceAll('\\', '/'), absent.replaceAll('\\', '/')), '标签与文件树同步 ' + file);
    console.log('UI-05 文件树、标签及磁盘内容一致', file);
    return selector;
  }

  await click(main, sourceSelector, fixtureName, 'left', 2);
  await verify(fixture, target);
  const points = await evaluate(main, (...selectors) => selectors.flatMap(selector => {
    const element = globalThis.document.querySelector(selector);
    const rect = element.getBoundingClientRect();
    const x = rect.left + Math.min(12, rect.width / 2);
    const y = rect.top + rect.height / 2;
    if (!element.contains(globalThis.document.elementFromPoint(x, y))) throw new Error('拖放行不可见');
    return [x, y].map(value => Math.round(value * globalThis.devicePixelRatio));
  }), sourceSelector, folderSelector);
  const mouse = spawn('powershell.exe', ['-NoProfile', '-File',
    fileURLToPath(new URL('./drag-desktop.ps1', import.meta.url)), String(child.pid), ...points.map(String)],
  { windowsHide: true, stdio: 'inherit' });
  assert.equal((await once(mouse, 'exit'))[0], 0, 'Windows 原生鼠标操作失败');
  await waitFor(() => fileExists(target), '拖放到目标目录');
  await treeFile(main, dragFolder);
  const expanded = await evaluate(main, selector =>
    globalThis.document.querySelector(selector).closest('[role=treeitem]')?.getAttribute('aria-expanded'), folderSelector);
  if (expanded === 'false') await click(main, folderSelector, path.basename(dragFolder));
  const moved = await verify(target, fixture);
  await click(main, moved, fixtureName);
  await evaluate(main, selector => globalThis.document.querySelector(selector).closest('.explorer-tree').focus(), moved);
  await shortcut(main, 'Z');
  await verify(fixture, target);
  await click(main, tabCloseButton(fixtureName));
  await waitFor(async () => !(await tabIsPresent(main, fixtureName)), '关闭拖放夹具');
  console.log('UI-05 原生拖放与撤销通过');
}

let main;
let menu;
try {
  let started;
  if (program) {
    const { createLogger, createServer } = await import('vite');
    const logger = createLogger();
    const logError = logger.error.bind(logger);
    logger.error = (message, options) => {
      if (/\[(?:Unhandled (?:error|rejection)|console\.error)\]/.test(message)) runtimeErrors.push(message);
      logError(message, options);
    };
    server = await createServer({ customLogger: logger,
      server: { host: '127.0.0.1', port: 1420, strictPort: true, forwardConsole: true } });
    await server.listen();
    started = await startDesktop(port);
  }
  main = await openTarget('/');
  await waitForProject(main, started);
  menu = await openTarget('/src/native-menu.html');
  const fixtureSelector = await treeFile(main, fixture);
  if (dragFolder) await checkNativeDrag(main, fixtureSelector);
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
  const editorShows = (text, selector = editor) => evaluate(main, (selector, text) => [...globalThis.document.querySelectorAll(selector)]
    .some(element => element.getBoundingClientRect().width && element.innerText === text), selector, text);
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
    await waitFor(() => evaluate(main, () => !globalThis.document.querySelector('[role=dialog]')), '删除确认窗口已关闭');
    await click(main, fixtureSelector, fixtureName);
    await waitFor(() => evaluate(main, selector => {
      const tree = globalThis.document.querySelector(selector)?.closest('.explorer-tree');
      if (tree?.getAttribute('aria-busy') === 'true') return false;
      tree?.focus();
      return tree && tree === globalThis.document.activeElement;
    }, fixtureSelector), '文件树恢复键盘焦点');
    await shortcut(main, 'Z');
    await waitFor(() => fileExists(renamedFile), '撤销删除后恢复文件');
    await treeFile(main, renamedFile);
    assert.equal(await readFile(renamedFile, 'utf8'), saved);
    console.log(dragFolder ? 'UI-05 通过' : 'UI-05 部分通过，未执行原生拖放', '新建、重命名、删除和撤销删除');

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
    const menuVisible = () => evaluate(main, () => globalThis.__TAURI_INTERNALS__.invoke(
      'plugin:window|is_visible', { label: 'nexusdesk-native-menu' }));
    await waitFor(async () => !(await menuVisible()), '分屏后原生菜单已隐藏');
    const point = await selectTab(main, leftTabs + ' [data-tab-id]:has(' + tabCloseButton(renamedName) + ')');
    await waitFor(() => editorShows(saved, '#left-editor[data-panel] ' + editor),
      `切换到左侧的已恢复文件（点击 ${point.hit}，坐标 ${point.x}, ${point.y}，点击前菜单已隐藏）`);
    const rightEditor = '#right-editor[data-panel] ';
    await click(main, rightEditor + editor, fixtureText);
    await shortcut(main, 'F');
    await click(main, rightEditor + '.cm-search input[name=search]');
    await command(main, 'Input.insertText', { text: 'regression fixture' });
    await pressKey(main, 'Enter', 13);
    await waitFor(() => evaluate(main, selector => [...globalThis.document.querySelectorAll(selector)]
      .some(element => element.textContent === 'regression fixture'), rightEditor + '.cm-searchMatch'), '右侧编辑器定位搜索结果');
    console.log('UI-04 通过：向右拆分、切换标签、在右侧编辑器搜索定位');

    if (program) {
      await dragSplit(main, 0.05);
      await waitFor(async () => Math.abs((await splitGeometry(main))?.ratio - 0.2) < 0.025, '分隔条最小尺寸');
      await dragSplit(main, 0.62);
      const savedSplit = await waitFor(async () => {
        const geometry = await splitGeometry(main);
        return Math.abs(geometry?.ratio - 0.62) < 0.03 && geometry;
      }, '分隔条已移到新的恢复位置');
      for (const label of ['底部面板与左侧面板等宽', '底部面板占满宽度', '底部面板占满宽度']) {
        const selector = 'button[aria-label=' + JSON.stringify(label) + ']';
        const wasPressed = await evaluate(main, selector => globalThis.document.querySelector(selector).getAttribute('aria-pressed'), selector);
        await click(main, selector);
        await waitFor(() => evaluate(main, (selector, wasPressed, group) => {
          const pressed = globalThis.document.querySelector(selector)?.getAttribute('aria-pressed') === 'true';
          const handle = globalThis.document.querySelector('[aria-label="调整底部面板高度"]');
          const panel = handle?.parentElement.getBoundingClientRect();
          const expectedWidth = globalThis.document.querySelector(group)?.getBoundingClientRect().width;
          return wasPressed === 'true' ? !pressed && panel?.height === 0 :
            pressed && panel?.height > 0 && Math.abs(panel.width - expectedWidth) < 2;
        }, selector, wasPressed, label.endsWith('等宽') ? '#file-tree' : '#workspace-panels'), '核对' + label);
      }
      await closeDesktop(main);
      menu.close();
      main.close();

      // WebView2 的调试监听可能晚于宿主进程退出才关闭。
      const restarted = await startDesktop(0);
      main = await openTarget('/');
      await waitForProject(main, restarted);
      const restoredSplit = await waitFor(async () => {
        const geometry = await splitGeometry(main);
        return geometry && await editorShows(saved, '#left-editor[data-panel] ' + editor) &&
          await editorShows(fixtureText, rightEditor + editor) && geometry;
      }, '重启后恢复左右编辑器和内容');
      assert(Math.abs(restoredSplit.ratio - savedSplit.ratio) < 0.02,
        `重启前分屏比例 ${savedSplit.ratio}，重启后 ${restoredSplit.ratio}`);
      await closeDesktop(main);
      console.log('UI-01 通过：重启后恢复临时项目、分屏内容及尺寸');
      assert.equal(runtimeErrors.length, 0, `桌面 WebView 意外错误 ${runtimeErrors.length} 条\n${runtimeErrors[0] ?? ''}`);
    }
  }
} finally {
  menu?.close();
  main?.close();
  try {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
      child.kill();
      await exited;
    }
  } finally {
    await server?.close();
  }
}
