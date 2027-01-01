/* global window, document */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {parse} from '@babel/parser';
import {analyze, markPreviewText} from '../src-tauri/src/commands/remotion/native.mjs';

test('原生合成解析跨文件别名、Series、嵌套媒体，拒绝动态属性和过期修改', () => {
  const dir = mkdtempSync(resolve('.native-test-'));
  try {
    const entry = resolve(dir, 'index.tsx');
    const path = resolve(dir, 'scene.tsx');
    writeFileSync(
      entry,
      [
        "import {Composition} from 'remotion';",
        "import {Scene as Movie} from './scene';",
        'const Root=()=> <><Composition id="A" component={Movie}/><Composition id="B" component={Other}/></>;',
        'function Other(){return null}',
      ].join('\n'),
    );
    const source = [
      "import {Sequence as Seq, Series, Audio, Video} from 'remotion';",
      'export const Scene=()=> <Seq from={10} durationInFrames={80}>',
      '<Series>',
      '<Series.Sequence durationInFrames={30}><Audio volume={0.4}/></Series.Sequence>',
      '<Series.Sequence offset={-5} durationInFrames={70}><Video trimBefore={2}/></Series.Sequence>',
      '</Series>',
      '{items.map(i=><Seq from={3} durationInFrames={9}/>)}',
      '<Seq from={n} durationInFrames={4}/>',
      '<Seq {...rest} from={5}/>',
      '</Seq>;',
    ].join('\r\n');
    writeFileSync(path, source);
    const config = {
      parse,
      entry,
      duration: 100,
      inputs: {
        [entry]: {imports: [{original: './scene', path}]},
        [path]: {imports: []},
      },
    };
    const {rows, patch} = analyze({...config, id: 'A'});
    assert.deepEqual(
      rows.slice(2, 8).map(({kind, from, end}) => [kind, from, end]),
      [
        ['Sequence', 10, 90],
        ['Series', 10, 90],
        ['Series.Sequence', 10, 40],
        ['Audio', 10, 40],
        ['Series.Sequence', 35, 90],
        ['Video', 35, 90],
      ],
    );
    assert.equal(rows[5].line, 4);
    assert.equal(rows[5].path, path);
    assert.equal(rows[5].fields.volume, 0.4);
    assert.deepEqual(
      rows.slice(8).map((r) => r.dynamic),
      [true, true, true],
    );
    assert.equal(analyze({...config, id: 'B'}).rows.length, 2);
    assert.throws(() => patch(8, 'from', 1));
    assert.throws(() => patch(5, 'volume', -1));
    assert.throws(() => patch(2, 'durationInFrames', 1.2));
    assert.throws(() => patch(2, 'durationInFrames', 0));
    assert.throws(() => patch(2, 'unknown', 3));
    const change = patch(6, 'offset', 2);
    assert.equal(
      change.source.slice(0, change.from) + change.insert + change.source.slice(change.to),
      source.replaceAll('\r\n', '\n').replace('offset={-5}', 'offset={2}'),
    );
    writeFileSync(path, source + '\n');
    assert.throws(() => patch(2, 'from', 2), /已改变/);
    writeFileSync(
      entry,
      "import {Composition} from 'remotion'; const Root=()=> <Composition id='L' lazyComponent={()=>import('./scene')}/>;",
    );
    writeFileSync(
      path,
      "import * as R from 'remotion'; export default function Movie(){return <R.Sequence from={1}><R.Img src='photo.png'/></R.Sequence>}",
    );
    const lazy = analyze({...config, id: 'L'});
    assert.equal(lazy.rows[3].label, 'photo.png');
    assert.equal(lazy.rows[3].from, 1);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('原生文字保留源码位置，区分同名文字，安全写回并拒绝过期补丁', () => {
  const dir = mkdtempSync(resolve('.native-test-'));
  try {
    const entry = resolve(dir, 'index.tsx');
    const source = [
      "import {Composition, Sequence, Series} from 'remotion';",
      'const Scene = ({title}) => <Sequence from={8} durationInFrames={20}>',
      '  <div>同名 &amp; 文案</div>',
      '  <Series><Series.Sequence durationInFrames={10}>',
      '    <span>{/* 保留注释 */ "同名 & 文案"}</span>',
      '    <div>{title}</div>',
      '  </Series.Sequence></Series>',
      '</Sequence>;',
      'const Root = () => <Composition id="A" component={Scene}/>;',
    ].join('\r\n');
    writeFileSync(entry, source);
    const config = {parse, entry, duration: 100, inputs: {[entry]: {imports: []}}, id: 'A'};
    const {rows, patch} = analyze(config);
    const [first, second, dynamic] = rows.filter(({kind}) => ['文字', '表达式'].includes(kind));
    assert.deepEqual([first.text.value, second.text.value], ['同名 & 文案', '同名 & 文案']);
    assert.deepEqual([first.from, first.end, first.depth], [8, 28, 1]);
    assert.deepEqual([second.from, second.end, second.depth], [8, 18, 3]);
    assert.notEqual(first.text.id, second.text.id);
    const preview = markPreviewText(entry, source, parse);
    assert.ok(preview.includes('<div data-nexus-source-text="' + first.text.id + '">同名'));
    assert.ok(preview.includes('<span data-nexus-source-text="' + second.text.id + '">{/* 保留注释 */'));
    assert.ok(preview.includes('<div>{title}</div>'));
    assert.equal(dynamic.dynamic, true);
    assert.throws(() => patch(dynamic.index, 'text', '无效'));
    assert.throws(() => patch(first.index, 'text', 123));
    assert.throws(() => patch(first.index, 'text', '无效', 'unknown'));
    const value = '第一行 "引号" {花括号} <标签>\n第二行';
    const change = patch(first.index, 'text', value);
    const other = patch(second.index, 'text', '');
    assert.equal(other.source.slice(other.from, other.to), '"同名 & 文案"');
    assert.equal(other.insert, '""');
    const updated = change.source.slice(0, change.from) + change.insert + change.source.slice(change.to);
    writeFileSync(entry, updated);
    assert.equal(analyze(config).rows.find(({kind}) => kind === '文字').text.value, value);
    assert.throws(() => patch(first.index, 'text', '过期补丁'), /已改变/);
    assert.throws(() => patch(undefined, 'text', '过期补丁', first.text.id), /已改变/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

for (const refresh of [true, false]) test(refresh
  ? '开发模式原生预览按画面位置区分同名文字并支持双击编辑宣传片混排标题'
  : '缺少 React Refresh 时播放器与项目统一回退生产模式并正确计算元数据', {
  skip: !process.env.REMOTION_EDGE_TEST,
  timeout: 30000,
}, async () => {
  const brand = resolve('content/brand');
  const {chromium} = createRequire(resolve(brand, 'package.json'))('playwright-core');
  const dir = mkdtempSync(resolve(brand, '.native-preview-test-'));
  let child, browser;
  try {
    if (!refresh) {
      const plugin = resolve(dir, 'node_modules/react-refresh');
      mkdirSync(plugin, {recursive: true});
      writeFileSync(resolve(plugin, 'babel.js'), "throw Error('Refresh unavailable');");
    }
    const entry = resolve(dir, 'index.jsx');
    const promo = resolve(dir, 'promo.jsx');
    for (const file of ['promo.jsx', 'promo.css']) {
      writeFileSync(resolve(dir, file), readFileSync(resolve(brand, 'src', file)));
    }
    writeFileSync(resolve(dir, 'package.json'), '{"scripts":{"studio":"remotion studio index.jsx"}}');
    writeFileSync(entry, [
      "import {registerRoot, Composition, Sequence} from 'remotion';",
      "import {renderToString} from 'react-dom/server';",
      "import {Promo, promoFrames} from './promo.jsx';",
      'const Scene = () => <Sequence><div>标题</div><div>{"标题"}</div></Sequence>;',
      'const PreviewProbe = () => <span />;',
      'const calculateMetadata = () => ({props: {markup: renderToString(<PreviewProbe />), mode: process.env.NODE_ENV}});',
      'registerRoot(() => <><Composition id="A" component={Scene} durationInFrames={30} fps={30} width={320} height={180} calculateMetadata={calculateMetadata}/>',
      '<Composition id="NexusDeskPromo" component={Promo} durationInFrames={promoFrames} fps={30} width={1920} height={1080}/></>);',
    ].join('\n'));
    const read = (file) => readFileSync(resolve('src-tauri/src/commands/remotion', file), 'utf8');
    child = spawn(process.execPath, ['--input-type=module', '-e', read('server.mjs')], {
      cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    child.stdin.write(JSON.stringify({
      nativeProject: true,
      project: read('project.mjs'),
      native: read('native.mjs'),
      preview: read('preview.jsx'),
      media: read('media.mjs'),
    }) + '\n');
    const {url} = JSON.parse((await lines.next()).value);
    assert.match(url, /^http:/);
    const request = async (data) => {
      child.stdin.write(JSON.stringify(data) + '\n');
      const reply = JSON.parse((await lines.next()).value);
      assert.ok(!reply.error, reply.error);
      return reply;
    };
    browser = await chromium.launch({channel: 'msedge'});
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.setContent('<script>window.events=[];onmessage=e=>events.push(e.data)</script>' +
      '<iframe width="320" height="180" style="border:0" src="' + url + '"></iframe>');
    const send = (data) => page.evaluate((message) => {
      document.querySelector('iframe').contentWindow.postMessage(message, '*');
    }, data);
    const initial = await (await page.waitForFunction(() => window.events.find((event) => event.items || event.error))).jsonValue();
    assert.ok(initial.items, initial.error);
    const props = initial.items.find(({id}) => id === 'A').props;
    assert.equal(props.markup, '<span></span>');
    assert.equal(props.mode, refresh ? 'development' : 'production');
    assert.equal(await page.frames()[1].evaluate(() => Boolean(window.refresh)), refresh);
    if (!refresh) return;
    const version = initial.projectVersion;
    await send({nativeComposition: 'A'});
    const {rows, revision} = await request({action: 'analyze', id: 'A', duration: 30, version});
    const [, second] = rows.filter((row) => row.text?.id);
    const frame = page.frames()[1];
    const target = frame.locator('[data-nexus-source-text="' + second.text.id + '"]');
    const {point, anchor} = await target.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const {left, top, width, height} = range.getBoundingClientRect();
      return {point: {x: left + width / 2, y: top + height / 2}, anchor: {x: left + width / 2, y: top}};
    });
    await send({nativeTextHit: {id: 'A', version, ...point, double: false, hover: 1}});
    const hint = await (await page.waitForFunction(() =>
      window.events.find((event) => event.nativeTextHit?.hover === 1)?.nativeTextHit)).jsonValue();
    assert.equal(hint.text, second.text.id);
    assert.deepEqual(hint.anchor, anchor);
    await send({nativeTextHit: {id: 'A', version, x: 250, y: point.y, double: false, hover: 2}});
    const outside = await (await page.waitForFunction(() =>
      window.events.find((event) => event.nativeTextHit?.hover === 2)?.nativeTextHit)).jsonValue();
    assert.equal(outside.text, undefined);
    await send({nativeTextHit: {id: 'A', version, ...point, double: true}});
    const hit = await (await page.waitForFunction(() => window.events.find((event) => event.nativeTextHit)?.nativeTextHit)).jsonValue();
    assert.equal(hit.text, second.text.id);
    const {patch} = await request({action: 'patch', revision, index: second.index, field: 'text', value: '已编辑'});
    writeFileSync(entry, patch.source.slice(0, patch.from) + patch.insert + patch.source.slice(patch.to));
    await frame.getByText('已编辑', {exact: true}).waitFor();
    assert.equal(await frame.getByText('标题', {exact: true}).count(), 1);

    const currentVersion = await (await page.waitForFunction((previous) =>
      window.events.find((event) => event.items && event.projectVersion !== previous)?.projectVersion, version)).jsonValue();
    const id = 'NexusDeskPromo';
    const analyzed = await request({action: 'analyze', id, version: currentVersion, duration: 750});
    const [textId, location] = Object.entries(analyzed.texts).find(([, text]) => text.value === '让工作，666');
    assert.equal(location.path, promo);
    assert.ok(!analyzed.rows.some((row) => row.text?.id === textId));
    await send({nativeComposition: id, restore: {frame: 45}});
    const mixed = frame.locator(`[data-nexus-source-text="${textId}"]`);
    const mixedPoint = await mixed.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const {left, top, width, height} = range.getBoundingClientRect();
      return {x: left + width / 2, y: top + height / 2};
    });
    await page.evaluate(({id, version}) => {
      const player = document.querySelector('iframe');
      player.style.pointerEvents = 'none';
      for (const type of ['pointermove', 'dblclick']) {
        document.addEventListener(type, (event) => {
          const {left, top} = player.getBoundingClientRect();
          player.contentWindow.postMessage({nativeTextHit: {
            id, version, x: event.clientX - left, y: event.clientY - top,
            double: type === 'dblclick', hover: 3,
          }}, '*');
        });
      }
    }, {id, version: currentVersion});
    const bounds = await page.locator('iframe').boundingBox();
    const x = bounds.x + mixedPoint.x;
    const y = bounds.y + mixedPoint.y;
    await page.mouse.move(x, y);
    await page.waitForFunction((id) => window.events.some((event) =>
      event.nativeTextHit?.hover === 3 && !event.nativeTextHit.double && event.nativeTextHit.text === id), textId);
    await page.mouse.dblclick(x, y);
    await page.waitForFunction((id) => window.events.some((event) =>
      event.nativeTextHit?.double && event.nativeTextHit.text === id), textId);
    const updated = await request({action: 'patch', revision: analyzed.revision, textId, field: 'text', value: '让创作，'});
    const {source, from, to, insert} = updated.patch;
    writeFileSync(promo, source.slice(0, from) + insert + source.slice(to));
    await frame.getByText('让创作，', {exact: true}).waitFor({state: 'attached'});
    assert.equal(await frame.getByText('自成一体。', {exact: true}).count(), 1);
  } finally {
    await browser?.close();
    if (child && child.exitCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    rmSync(dir, {recursive: true, force: true});
  }
});
