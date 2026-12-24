import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export class BoundPage {
  constructor(profile, initialUrl, fetcher = fetch) {
    this.profile = profile;
    this.initialUrl = initialUrl;
    this.fetcher = fetcher;
    this.targetId = undefined;
    this.pending = new Map();
    this.requests = new Map();
    this.sequence = 0;
    this.closed = false;
  }

  async target() {
    const portFile = await readFile(`${this.profile}/DevToolsActivePort`, 'utf8');
    const port = Number(portFile.split(/\r?\n/)[0]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('浏览器调试端口无效');
    const response = await this.fetcher(`http://127.0.0.1:${port}/json/list`);
    if (!response.ok) throw new Error('无法查询浏览器目标');
    return this.chooseTarget(await response.json());
  }

  chooseTarget(targets) {
    if (this.closed) throw new Error('绑定网页已关闭，请重新点击按钮创建会话');
    const matches = targets.filter(target => target.type === 'page'
      && (this.targetId ? target.id === this.targetId : target.url === this.initialUrl));
    if (matches.length !== 1) throw new Error('绑定网页不存在或无法唯一识别，请重新创建会话');
    this.targetId ??= matches[0].id;
    return matches[0];
  }

  async connect() {
    if (this.socket) {
      await this.target();
      return;
    }
    const target = await this.target();
    const endpoint = new URL(target.webSocketDebuggerUrl);
    if (!['ws:', 'wss:'].includes(endpoint.protocol)
      || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
      || !endpoint.pathname.startsWith('/devtools/page/')) {
      throw new Error('绑定网页调试端点无效');
    }
    const socket = new WebSocket(endpoint);
    this.socket = socket;
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      } else this.capture(message);
    });
    socket.addEventListener('close', () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('绑定网页连接已断开，请重新创建会话'));
      }
      this.pending.clear();
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error('网页连接超时')); }, 10000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('网页连接失败')); }, { once: true });
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Network.enable');
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed || this.socket?.readyState !== WebSocket.OPEN) {
        reject(new Error('绑定网页不可用'));
        return;
      }
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('网页操作超时'));
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  capture({ method, params }) {
    if (method === 'Network.requestWillBeSent') {
      this.requests.set(params.requestId, {
        requestId: params.requestId, url: params.request.url,
        method: params.request.method, type: params.type,
      });
      if (this.requests.size > 500) this.requests.delete(this.requests.keys().next().value);
    } else if (method === 'Network.responseReceived') {
      Object.assign(this.requests.get(params.requestId) ?? {}, {
        status: params.response.status, mimeType: params.response.mimeType,
      });
    } else if (method === 'Network.loadingFailed') {
      Object.assign(this.requests.get(params.requestId) ?? {}, { error: params.errorText });
    }
  }

  async call(name, args) {
    await this.connect();
    switch (name) {
      case 'list_pages':
        return { targetId: this.targetId, url: (await this.target()).url };
      case 'navigate_page':
        if (args.type === 'reload') return this.send('Page.reload');
        if (!args.url || !['http:', 'https:', 'about:'].includes(new URL(args.url).protocol)) {
          throw new Error('请输入 HTTP、HTTPS 或 about 地址');
        }
        return this.send('Page.navigate', { url: args.url });
      case 'evaluate_script': {
        const result = await this.send('Runtime.evaluate', {
          expression: args.expression, awaitPromise: true, returnByValue: true,
        });
        if (result.exceptionDetails) throw new Error('网页脚本执行失败');
        return result.result.value ?? result.result.description ?? null;
      }
      case 'take_snapshot': {
        const result = await this.send('Runtime.evaluate', {
          expression: 'document.documentElement.outerHTML', returnByValue: true,
        });
        return result.result.value;
      }
      case 'take_screenshot': {
        const result = await this.send('Page.captureScreenshot', { format: 'png' });
        return { content: [{ type: 'image', data: result.data, mimeType: 'image/png' }] };
      }
      case 'list_network_requests': return [...this.requests.values()];
      case 'get_network_request':
        if (!this.requests.has(args.requestId)) throw new Error('请求不属于绑定网页或已过期');
        return { ...this.requests.get(args.requestId),
          ...await this.send('Network.getResponseBody', { requestId: args.requestId }) };
      default: throw new Error('不支持的工具；此会话只允许访问绑定网页');
    }
  }
}

const schema = properties => ({ type: 'object', properties, additionalProperties: false });
const string = description => ({ type: 'string', description });
const tools = [
  { name: 'list_pages', description: '仅返回本次按钮创建的绑定网页。', inputSchema: schema({}) },
  { name: 'navigate_page', description: '在绑定网页中打开新地址，或 type=reload 刷新。导航后绑定不变。',
    inputSchema: schema({ url: string('目标地址'), type: string('url 或 reload') }) },
  { name: 'take_snapshot', description: '读取绑定网页的 HTML。', inputSchema: schema({}) },
  { name: 'take_screenshot', description: '截取绑定网页。', inputSchema: schema({}) },
  { name: 'evaluate_script', description: '在绑定网页执行 JavaScript 表达式，可用于点击、输入和读取页面。',
    inputSchema: { ...schema({ expression: string('JavaScript 表达式，支持 Promise') }), required: ['expression'] } },
  { name: 'list_network_requests', description: '仅列出此连接建立后绑定网页发起的请求，包含该页的跨域资源。', inputSchema: schema({}) },
  { name: 'get_network_request', description: '读取绑定网页请求的响应正文。',
    inputSchema: { ...schema({ requestId: string('请求 ID') }), required: ['requestId'] } },
];

async function main() {
  const page = new BoundPage(process.argv[2], process.argv[3]);
  page.targetId = process.argv[4];
  const lines = createInterface({ input: process.stdin });
  // 串行执行，防止导航与读取并发导致结果错位。
  for await (const line of lines) {
    let request;
    try {
      request = JSON.parse(line);
      if (request.id === undefined) continue;
      let result;
      switch (request.method) {
        case 'initialize':
          result = { protocolVersion: '2024-11-05', capabilities: { tools: {} },
            serverInfo: { name: 'nexusdesk-bound-browser', version: '1.0.0' } };
          break;
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools }; break;
        case 'tools/call': {
          try {
            const value = await page.call(request.params.name, request.params.arguments ?? {});
            result = value?.content ? value : { content: [{ type: 'text', text: JSON.stringify(value) }] };
          } catch (error) {
            result = { isError: true, content: [{ type: 'text', text: error.message }] };
          }
          break;
        }
        default:
          process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } })}\n`);
          continue;
      }
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32700, message: 'Invalid request' } })}\n`);
    }
  }
  page.socket?.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
