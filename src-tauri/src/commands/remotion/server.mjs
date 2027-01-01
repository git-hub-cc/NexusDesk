import {createServer} from 'node:http';
import {watch, watchFile, createReadStream, existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {resolve, sep, extname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';

import {createInterface} from 'node:readline';
const input = createInterface({input: process.stdin})[Symbol.asyncIterator]();
const scripts = JSON.parse((await input.next()).value);
const load = (code) => import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const media = await load(scripts.media);
const lifetime = new AbortController();
let job;
let inputs;
let buildVersion;
let analysis;
let revision;
let observing = false;
let observePublic;
async function request(data, address) {
  const reply = (result) => console.log(JSON.stringify({key: data.key, ...result}));
  try {
    if (data.action === 'analyze') {
      if (!inputs || (data.version && data.version !== buildVersion)) throw Error('请等待项目构建完成');
      const {analyze} = await load(scripts.native);
      if (!inputs || (data.version && data.version !== buildVersion)) throw Error('请等待项目构建完成');
      let parse;
      try {
        ({parse} = require('@babel/parser'));
      } catch {
        throw Error('请在项目中安装 @babel/parser 以解析原生时间轴');
      }
      analysis = analyze({inputs, entry, parse, id: data.id, duration: data.duration});
      revision = randomUUID();
      reply({rows: analysis.rows, texts: analysis.texts, revision});
    }
    if (data.action === 'patch') {
      if (!analysis || revision !== data.revision) throw Error('时间轴已更新，请重新选择片段');
      reply({patch: analysis.patch(data.index, data.field, data.value, data.textId)});
    }
    if (data.action === 'gpu') {
      const browser = await require('playwright-core').chromium.launch({
        channel: 'msedge',
        args: ['--enable-gpu', '--enable-experimental-web-platform-features'],
      });
      try {
        const session = await browser.newBrowserCDPSession();
        const {gpu} = await session.send('SystemInfo.getInfo');
        const ready = ['2d_canvas', 'gpu_compositing', 'video_encode'].every((k) =>
          gpu.featureStatus[k]?.startsWith('enabled'),
        );
        reply({device: ready ? gpu.devices[0].deviceString : '功能受限，将回退软件编码'});
      } finally {
        await browser.close();
      }
    }
    if (data.action === 'cancel') {
      job?.controller.abort();
      reply({done: true});
    }
    if (data.action === 'inspect') reply({media: await media.inspect(data.asset, lifetime.signal, data.density)});
    if (data.action === 'import') {
      const assets = [];
      for (const path of data.paths) {
        const asset = await media.importAsset(path);
        observePublic();
        assets.push({asset, ...(await media.inspect(asset, lifetime.signal))});
      }
      reply({assets});
    }
    if (data.action === 'export') {
      if (job) throw Error('已有导出任务');
      const controller = new AbortController();
      const snapshot = new Map(files);
      const resources = new Map();
      const task = load(scripts.render).then((module) =>
        module.render({
          data,
          address,
          require,
          media,
          scripts,
          snapshot,
          resources,
          signal: controller.signal,
          reply,
        }),
      );
      job = {controller, task, resources};
      try {
        await task;
        reply({done: true});
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        reply({cancelled: true});
      } finally {
        job = null;
      }
    }
  } catch (error) {
    reply({error: error.message});
  }
}
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const require = createRequire(resolve('package.json'));
const {projectEntries} = await load(scripts.project);
const entries = projectEntries(manifest);
const entry = scripts.entry ?? entries[0];
const token = randomUUID();
const clients = new Set();
const files = new Map();
let update;
function publish(data) {
  update = 'data: ' + JSON.stringify(data) + '\n\n';
  for (const client of clients) client.write(update);
}

async function start() {
  if (!entry) throw Error('请在 scripts.studio 指定 remotion studio 入口文件');
  if (scripts.nativeProject && !entries.includes(entry)) throw Error('所选入口已不存在，请重置入口');
  for (const dependency of ['esbuild', '@remotion/player']) {
    try {
      require.resolve(dependency);
    } catch {
      throw Error('缺少 ' + dependency + '，请在项目中安装 esbuild 和与 remotion 版本一致的 @remotion/player');
    }
  }
  const {build, context} = require('esbuild');
  const options = {
    bundle: true,
    write: false,
    jsx: 'automatic',
    outdir: 'preview',
    logLevel: 'silent',
    loader: Object.fromEntries(
      ['png', 'jpg', 'webp', 'gif', 'svg', 'woff', 'woff2', 'ttf', 'mp3', 'mp4', 'webm', 'wav', 'jpeg'].map((x) => [
        '.' + x,
        'file',
      ]),
    ),
  };
  let refresh = '';
  let transform;
  try {
    const babel = require('@babel/core');
    const plugin = require('react-refresh/babel');
    transform = (file, contents) =>
      babel.transformSync(contents, {
        filename: file,
        configFile: false,
        babelrc: false,
        parserOpts: {plugins: ['jsx', 'typescript']},
        plugins: [[plugin, {skipEnvCheck: true}]],
      }).code;
    require.resolve('react-refresh/runtime');
    const init = await build({
      ...options,
      define: {'process.env.NODE_ENV': '"development"'},
      stdin: {
        contents: "window.refresh=require('react-refresh/runtime');window.refresh.injectIntoGlobalHook(window);",
        resolveDir: process.cwd(),
      },
    });
    refresh = init.outputFiles[0].text;
  } catch {
    refresh = '';
  }
  // 项目和播放器共享 React，因此两者必须使用相同的构建模式。
  const previewOptions = {
    ...options,
    define: {'process.env.NODE_ENV': JSON.stringify(refresh ? 'development' : 'production')},
  };
  const runtime = await build({
    ...previewOptions,
    banner: {js: refresh},
    stdin: {contents: scripts.preview, resolveDir: process.cwd(), loader: 'jsx'},
  });
  files.set('/runtime.js', runtime.outputFiles[0].contents);
  const projectRoot = realpathSync('.') + sep;
  let instrument;
  if (scripts.nativeProject) {
    try {
      const {parse} = require('@babel/parser');
      const {markPreviewText} = await load(scripts.native);
      instrument = (path, contents) => markPreviewText(path, contents, parse);
    } catch {
      // 依赖缺失时仍可播放，源码分析会提示安装解析器。
    }
  }
  const watcher = await context({
    ...previewOptions,
    metafile: true,
    loader: {...options.loader, '.js': 'jsx'},
    entryPoints: {project: entry},
    plugins: [
      {
        name: 'preview',
        setup(builder) {
          if (refresh || instrument)
            builder.onLoad({filter: /\.[cm]?[jt]sx?$/}, ({path}) => {
              const actual = realpathSync(path);
              if (actual.includes(sep + 'node_modules' + sep) || !actual.startsWith(projectRoot)) return;
              let contents = readFileSync(path, 'utf8');
              if (instrument) {
                try {
                  contents = instrument(actual, contents);
                } catch {
                  // 保留 esbuild 对源码的解析和错误报告。
                }
              }
              const loader = /\.[cm]?ts$/.test(path) ? 'ts' : path.endsWith('.tsx') ? 'tsx'
                : /\.[cm]js$/.test(path) ? 'js' : 'jsx';
              if (!refresh || /\.[cm][jt]s$/.test(path)) return {contents, loader};
              const code = transform(path, contents);
              const prefix =
                'const $RefreshReg$=(component,name)=>window.refresh?.register(component,' +
                JSON.stringify(path + ':') +
                '+name);' +
                'const $RefreshSig$=window.refresh?.createSignatureFunctionForTransform??(()=>value=>value);';
              return {contents: prefix + code, loader};
            });
          // 让热替换后的项目和常驻播放器共享同一份 React 和 Remotion 上下文。
          builder.onResolve(
            {filter: /^(react|react-dom|react\/jsx-runtime|react-dom\/client|remotion)$/},
            ({path}) => ({path, namespace: 'shared'}),
          );
          builder.onLoad({filter: /.*/, namespace: 'shared'}, ({path}) => ({
            contents: 'module.exports = window.shared[' + JSON.stringify(path) + ']',
          }));
          builder.onEnd(({errors, outputFiles, metafile}) => {
            inputs = metafile?.inputs;
            analysis = null;
            if (errors.length) {
              const {text, location} = errors[0];
              publish({error: (location ? location.file + ':' + location.line + ' ' : '') + text});
              return;
            }
            buildVersion = randomUUID();
            const previous = files.get('/project.js');
            files.clear();
            files.set('/runtime.js', runtime.outputFiles[0].contents);
            for (const file of outputFiles)
              files.set('/' + file.path.slice(resolve('preview').length + 1).replaceAll('\\', '/'), file.contents);
            publish({
              version: buildVersion,
              cssOnly: !!previous && Buffer.from(previous).equals(files.get('/project.js')),
              css: files.has('/project.css'),
            });
          });
        },
      },
    ],
  });
  await watcher.watch();
  const notify = (data) => {
    for (const client of clients) client.write('data: ' + JSON.stringify(data) + '\n\n');
  };
  for (const name of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
    watchFile(name, {interval: 1200}, (a, b) => {
      if (a.mtimeMs !== b.mtimeMs) notify({rebuild: true});
    });
  }
  let timer;

  observePublic = () => {
    if (observing || !existsSync('public')) return;
    observing = true;
    const subscription = watch('public', {recursive: true}, () => {
      clearTimeout(timer);
      timer = setTimeout(() => notify({assetChanged: true}), 300);
    });
    subscription.on('error', () => subscription.close());
  };
  observePublic();
  const server = createServer((req, res) => {
    const fail = () => res.writeHead(404).end();
    if (req.headers.host !== '127.0.0.1:' + server.address().port) return fail();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (path === '/' + token) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(
          '<!doctype html><style>*{box-sizing:border-box}body{margin:0;overflow:hidden}</style><div id="player"></div><script src="/runtime.js"></script>',
        );
      }
      if (path === '/events/' + token) {
        res.writeHead(200, {'Content-Type': 'text/event-stream'});
        clients.add(res);
        if (update) res.write(update);
        res.on('close', () => clients.delete(res));
        return;
      }
      if (
        !['same-origin', 'none'].includes(req.headers['sec-fetch-site']) ||
        req.headers['sec-fetch-dest'] === 'document'
      )
        return fail();
      const type = {
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.json': 'application/json',
      };
      res.setHeader('Content-Type', type[extname(path)] ?? 'application/octet-stream');
      if (files.has(path)) return res.end(files.get(path));
      let file = job?.resources.get(path);
      if (!file) {
        const root = realpathSync('public');
        file = realpathSync(resolve(root, '.' + path));
        if (!file.startsWith(root + sep) || !statSync(file).isFile()) return fail();
      }
      const size = statSync(file).size;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0);
      const end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (start > end) return res.writeHead(416).end();
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', end - start + 1);
      if (range) res.writeHead(206, {'Content-Range': 'bytes ' + start + '-' + end + '/' + size});
      const stream = createReadStream(file, {start, end});
      res.on('close', () => stream.destroy());
      stream.on('error', () => res.destroy()).pipe(res);
    } catch {
      fail();
    }
  });
  server.listen(0, '127.0.0.1', async () => {
    const address = 'http://127.0.0.1:' + server.address().port + '/' + token;
    console.log(JSON.stringify({url: address, entries, entry}));
    for await (const line of input) void request(JSON.parse(line), address);
    lifetime.abort();
    job?.controller.abort();
    await job?.task.catch(() => {});
    process.exit();
  });
}
start().catch((error) => {
  console.log(error.message.split('\n')[0]);
  process.exit(1);
});
