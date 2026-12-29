import {performance} from 'node:perf_hooks';
import console from 'node:console';
import process from 'node:process';
import {Buffer} from 'node:buffer';
import {mkdir, writeFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';

const start = performance.now();
const bundle = await build({
  entryPoints: ['src/encode.jsx'],
  bundle: true,
  write: false,
  define: {'process.env.NODE_ENV': '"production"'},
});
const browser = await chromium.launch({
  channel: 'msedge',
  args: ['--enable-gpu', '--enable-experimental-web-platform-features',
    '--disable-frame-rate-limit', '--disable-gpu-vsync'],
});
try {
  const session = await browser.newBrowserCDPSession();
  const {gpu} = await session.send('SystemInfo.getInfo');
  console.log(gpu.devices[0].deviceString);
  for (const key of ['2d_canvas', 'gpu_compositing', 'video_encode']) {
    if (!gpu.featureStatus[key]?.startsWith('enabled')) {
      throw new Error('GPU 功能不可用 ' + key);
    }
  }
  const page = await browser.newPage({viewport: {width: 1920, height: 1080}});
  page.on('console', msg => console.log(msg.text()));
  page.on('pageerror', error => console.error(error));
  await page.route('https://localhost/**', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><style>*{box-sizing:border-box}body{margin:0}</style>',
  }));
  await page.goto('https://localhost/');
  await page.addScriptTag({content: bundle.outputFiles[0].text});
  await page.waitForFunction(() => globalThis.result || globalThis.failure, null, {timeout: 60000});
  const data = await page.evaluate(() => {
    if (globalThis.failure) throw new Error(globalThis.failure);
    return globalThis.result;
  });
  const path = process.argv[2] ?? 'out/nexusdesk-promo-gpu.mp4';
  await mkdir('out', {recursive: true});
  await writeFile(path, Buffer.from(data, 'base64'));
  console.log(path, ((performance.now() - start) / 1000).toFixed(2) + 's');
} finally {
  await browser.close();
}
