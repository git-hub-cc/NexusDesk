/* global window, document */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawn, execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createRequire} from 'node:module';
import {applyEdits} from 'jsonc-parser';
import {timelineEdits} from '../src/components/editor/remotion/source.ts';
import {
  moveText, snapText, visibleLayers, patchLayer,
  duration,
  moveClips,
  snapDelta,
  adjustClip,
  splitClip,
  parseProject,
} from '../src/components/editor/remotion/timeline.ts';

test('时间轴编辑只更新目标片段，保留其他合成、文件格式与扩展字段', () => {
  const source = `{
  "version": 1,
  "timelines": [
    {"id":"B","tracks":[{"id":"video","kind":"video","clips":[{"id":"c","from":0,"trim":0,"length":60,"source":"B","x":5}]}]},
    { "id" : "A", "tracks": [] }
  ],
  "custom" : true
}`;
  const project = parseProject(source);
  const next = structuredClone(project.timelines[0]);
  const clip = next.tracks[0].clips[0];
  clip.x = 25;
  assert.equal(applyEdits(source, timelineEdits(source, project, next)), source.replace('"x":5', '"x":25'));
  clip.rotation = 90;
  const edited = applyEdits(source, timelineEdits(source, project, next));
  assert.deepEqual(parseProject(edited), {...project, timelines:[next, project.timelines[1]]});
  assert.ok(edited.includes('{ "id" : "A", "tracks": [] }'));
  const empty = '{"version":1,"timelines":[]}';
  assert.deepEqual(parseProject(applyEdits(empty, timelineEdits(empty, parseProject(empty), next))).timelines, [next]);
});

test('文字吸附画布中心、相邻边缘，关闭吸附并换算旋转缩放', () => {
  const box = {clip:'c',id:'a',left:10,top:10,width:40,height:20};
  const canvas = {width:200,height:100};
  const peer = {...box,id:'b',left:110,top:70};
  assert.deepEqual(snapText(box,[box],canvas,69,31,3),{dx:70,dy:30,guides:{x:100,y:50}});
  assert.deepEqual(snapText(box,[peer],canvas,61,39,3),{dx:60,dy:40,guides:{x:110,y:70}});
  assert.deepEqual(snapText(box,[peer],canvas,61,39,-1),{dx:61,dy:39,guides:{}});
  assert.deepEqual(moveText({x:5,y:10},{...box,matrix:[0,2,-2,0]},10,20),{x:15,y:5});
});

test('文字图层按源帧裁剪，片段覆盖独立保存并可恢复', () => {
  const clip = {id:'c',source:'A',from:80,trim:50,length:200};
  const info = {textLayers:[{id:'title',from:0,end:150},{id:'next',from:150,end:300}]};
  const [a,b] = splitClip(clip,180);
  assert.deepEqual(visibleLayers(a,info),[{id:'title',from:80,end:180}]);
  assert.deepEqual(visibleLayers(b,info),[{id:'next',from:180,end:280}]);
  const text = JSON.stringify({version:1,timelines:[{id:'A',tracks:[{id:'v',kind:'video',clips:[a,b]}]}]});
  const saved = parseProject(text);
  const next = structuredClone(saved.timelines[0]);
  const clips = next.tracks[0].clips;
  clips[0] = patchLayer(patchLayer(a,'title',{text:'新标题'}),'title',{fontWeight:700});
  const result = applyEdits(text,timelineEdits(text,saved,next));
  assert.deepEqual(parseProject(result).timelines[0],next);
  assert.equal(parseProject(result.replace('700','-1')),null);
  assert.equal(b.overrides,undefined);
  assert.equal(patchLayer(clips[0],'title').overrides,undefined);
});

test('裁剪和分割保持源帧连续', () => {
  const clip = {id: 'a', from: 12, trim: 3, length: 100};
  const left = adjustClip(clip, 'left', 8, 120);
  assert.deepEqual([left.from, left.trim, left.length], [20, 11, 92]);
  assert.equal(adjustClip(left, 'right', 200, 120).length, 109);
  assert.equal(adjustClip(left, 'move', -30, 120).from, 0);
  const [a, b] = splitClip(left, 30);
  assert.equal(a.trim + a.length, b.trim);
  assert.equal(a.from + a.length, b.from);
  assert.equal(parseProject('{}'), null);
});

test(
  '品牌项目预览、热替换、媒体分析、多轨导出与取消',
  {skip: !process.env.REMOTION_EDGE_TEST, timeout: 120000},
  async () => {
    const brand = resolve('content/brand');
    const {chromium} = createRequire(resolve(brand, 'package.json'))('playwright-core');
    const cwd = mkdtempSync(resolve(brand, '.preview-test-'));
    let child, browser;
    try {
      mkdirSync(resolve(cwd, 'src'));
      copyFileSync(resolve(brand, 'package.json'), resolve(cwd, 'package.json'));
      copyFileSync(resolve(brand, 'src/promo.jsx'), resolve(cwd, 'src/brand.jsx'));
      writeFileSync(resolve(cwd, 'src/promo.css'), '@import "../../src/promo.css";');
      // 宣传片已改用原生文字，在测试入口单独保留可编辑图层的预览和导出回归。
      writeFileSync(resolve(cwd, 'src/index.jsx'), [
        "import {Composition, registerRoot} from 'remotion';",
        "import {Promo} from './promo.jsx';",
        "const Root = () => <Composition id='NexusDeskPromo' component={Promo}",
        "  width={1920} height={1080} fps={30} durationInFrames={600}/>;",
        "registerRoot(Root);",
      ].join('\n'));
      writeFileSync(resolve(cwd, 'src/promo.jsx'), [
        "import {Promo as Brand} from './brand.jsx';",
        "export function Promo({overrides}) {",
        "  const {x=0, y=0, text, ...style} = overrides?.['01-title'] ?? {};",
        "  return <><Brand/><div data-nexus-text='01-title' style={{position:'absolute',",
        "    left:110+x, top:310+y, ...style}}>{text ?? '标题'}</div></>;",
        "}",
        "Promo.textLayers = [{id:'01-title', from:0, end:150}];",
      ].join('\n'));
      const read = (file) => readFileSync(resolve('src-tauri/src/commands/remotion', file), 'utf8');
      child = spawn(process.execPath, ['--input-type=module', '-e', read('server.mjs')], {
        cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
      child.stdin.write(
        JSON.stringify({
          native: read('native.mjs'),
          preview: read('preview.jsx'),
          media: read('media.mjs'),
          render: read('render.mjs'),
          encoder: read('encode.jsx'),
          project: read('project.mjs'),
        }) + '\n',
      );
      const {url, entry} = JSON.parse((await lines.next()).value);
      assert.equal(entry, 'src/index.jsx');
      assert.match(url, /^http:/);
      browser = await chromium.launch({channel: 'msedge'});
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      const licenseWarnings = [];
      page.on('pageerror', (error) => console.error(error.message));
      page.on('console', (msg) => {
        if (msg.text().includes('acknowledgeRemotionLicense')) licenseWarnings.push(msg.text());
        if (msg.type() === 'error') console.error(msg.text());
      });
      await page.setContent(
        '<script>window.events=[];onmessage=e=>events.push(e.data)</script><iframe sandbox="allow-scripts allow-same-origin" src="' +
          url +
          '"></iframe>',
      );
      const receive = async (key) => {
        await page.waitForFunction((k) => window.events.some((e) => e[k] !== undefined || e.error), key);
        const data = await page.evaluate(() => window.events.splice(0));
        const event = data.find((e) => e[key] !== undefined || e.error);
        assert.ok(key in event, JSON.stringify(data));
        return event[key];
      };
      const send = (data) =>
        page.evaluate((d) => document.querySelector('iframe').contentWindow.postMessage(d, '*'), data);
      const [info] = await receive('items');
      assert.equal(info.id, 'NexusDeskPromo');
      const clip = {id: 'a', from: 0, length: 600, trim: 0, source: info.id};
      const timeline = {id: info.id, duration: 600, tracks: [{kind: 'video', clips: [clip]}]};
      await send({timeline});
      const frame = page.frames()[1];
      await frame.waitForSelector('#player div div');
      await page.locator('iframe').evaluate(async (iframe) => {
        for (const width of [480, 720, 320, 300]) {
          iframe.width = String(width);
          await new Promise((resolve) => window.requestAnimationFrame(resolve));
        }
      });
      assert.deepEqual(licenseWarnings, []);
      const handled = await frame.evaluate(async () => {
        const probe = document.createElement('div');
        document.body.append(probe);
        const observer = new window.ResizeObserver(() => {
          probe.style.width = '10px';
        });
        const notification = new Promise((resolve) => {
          window.addEventListener('error', (event) => resolve(event.defaultPrevented), {once: true});
          window.setTimeout(() => resolve(false), 1500);
        });
        observer.observe(probe);
        const result = await notification;
        observer.disconnect();
        probe.remove();
        window.dispatchEvent(new ErrorEvent('error', {message: 'project error', error: new Error('project error')}));
        return result;
      });
      assert.equal(handled, true);
      assert.equal(await receive('error'), 'project error');
      await frame.evaluate(() => (window.marker = 42));
      await send({seek: 92});
      await page.waitForFunction(() => window.events.some((e) => e.frame === 92));
      const before = await frame.locator('#player').innerText();
      assert.ok(before.length > 0);
      assert.ok(info.textLayers.some((layer) => layer.id === '01-title'));
      await send({timeline:{...timeline,tracks:[{kind:'video',clips:[
        patchLayer(clip,'01-title',{text:'中文编辑',fontSize:72,fontWeight:800,color:'#123456'}),
      ]}]}});
      const title = frame.locator('[data-nexus-text="01-title"]');
      await frame.waitForFunction(() => document.querySelector('[data-nexus-text="01-title"]')?.innerText === '中文编辑');
      assert.equal(await title.evaluate((node) => node.style.fontSize),'72px');
      await page.waitForFunction(() => window.events.some((event) => event.boxes?.some((box) =>
        box.clip === 'a' && box.id === '01-title' && box.width > 0)));
      await page.evaluate(() => { window.events = []; });
      await send({timeline:{...timeline,tracks:[{kind:'video',clips:[
        patchLayer(clip,'01-title',{x:200,y:160}),
      ]}]}});
      await page.waitForFunction(() => window.events.some((event) => event.boxes?.some((box) =>
        box.id === '01-title' && Math.abs(box.left - 310) < 1 && Math.abs(box.matrix[0] - 1) < 0.01)));
      const request = async (data) => {
        child.stdin.write(JSON.stringify(data) + '\n');
        while (true) {
          const reply = JSON.parse((await lines.next()).value);
          assert.ok(!reply.error, reply.error);
          if (!reply.progress) return reply;
          console.log(reply.progress);
        }
      };
      const titleOutput = resolve(cwd, 'title.mp4');
      const editedTitle = patchLayer({...clip, trim:92, length:2}, '01-title', {
        text:'████', color:'#ff00ff', fontSize:100, x:200, y:160,
      });
      const titleTimeline = {...timeline, duration:2, tracks:[{id:'title',kind:'video',clips:[editedTitle]}]};
      for (const mode of ['cpu', ...(process.env.REMOTION_STANDARD_TEST ? ['standard'] : [])]) {
        await request({action:'export',timeline:titleTimeline,info,output:titleOutput,bitrate:10000000,mode});
        const pixel = execFileSync('ffmpeg', [
          '-v','error','-i',titleOutput,'-frames:v','1','-vf','crop=24:24:335:502,scale=1:1',
          '-pix_fmt','rgb24','-f','rawvideo','-',
        ]);
        assert.ok(pixel[0] > 200 && pixel[1] < 60 && pixel[2] > 200, mode + ' ' + pixel.toString('hex'));
      }
      const source = resolve(cwd, 'src/promo.jsx');
      writeFileSync(source, 'export function {');
      assert.match(await receive('error'), /promo/);
      writeFileSync(
        source,
        "import React from 'react'; import {useCurrentFrame} from 'remotion'; export const Promo=()=> <div>HotPreview {useCurrentFrame()}</div>;",
      );
      await receive('items');
      timeline.tracks[0].clips = splitClip(clip, 80);
      await send({timeline});
      await frame.waitForFunction(() => document.querySelector('#player').innerText.includes('HotPreview 92'));
      assert.equal(await frame.evaluate(() => window.marker), 42);
      await send({
        changes: [{id: 'p', kind: 'video', order: ['a'], clips: [{...clip, trim: 1}]}],
        order: ['p'],
        duration: 600,
      });
      await frame.waitForFunction(() => document.querySelector('#player').innerText.includes('HotPreview 93'));
      assert.equal(await frame.evaluate(() => window.marker), 42);
      await send({action: 'toggle'});
      await page.waitForFunction(() => window.events.some((e) => e.frame > 92));
      await send({action: 'pause'});
      const native = await request({action: 'analyze', id: info.id, duration: 600});
      assert.equal(native.rows[1].kind, 'React');
      assert.equal(native.rows[1].path, source);
      await send({validateProps: {id: info.id, props: {title: '示例'}, request: 'props'}});
      assert.equal(await receive('validated'), 'props');
      writeFileSync(
        source,
        [
          "import {Sequence, useCurrentFrame} from 'remotion';",
          'export const Promo=()=> <Sequence from={5} durationInFrames={120}><div>Native {useCurrentFrame()}</div></Sequence>;',
        ].join('\n'),
      );
      await receive('items');
      const parsed = await request({action: 'analyze', id: info.id, duration: 600});
      const index = parsed.rows.findIndex((row) => row.kind === 'Sequence' && row.fields.from === 5);
      assert.ok(index >= 0, JSON.stringify(parsed.rows));
      const {patch} = await request({action: 'patch', revision: parsed.revision, index, field: 'from', value: 7});
      assert.equal(patch.source.slice(patch.from, patch.to), '5');
      writeFileSync(source, patch.source.slice(0, patch.from) + patch.insert + patch.source.slice(patch.to));
      await receive('items');
      await send({timeline, restore: {frame: 92}});
      await frame.waitForFunction(() => document.querySelector('#player').innerText.includes('Native 92'));
      assert.equal(await frame.evaluate(() => window.marker), 42);
      mkdirSync(resolve(cwd, 'public'));
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', resolve(cwd, 'public/a.wav')]);
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=blue:s=320x180:d=1',
        resolve(cwd, 'public/v.mp4'),
      ]);
      for (const asset of ['a.wav', 'v.mp4']) {
        const {media} = await request({action: 'inspect', asset});
        assert.match(media.preview, /^data:image/);
      }
      const output = resolve(cwd, 'test.mp4');
      const segment = {trim: 0, from: 0, length: 12, asset: 'a.wav'};
      timeline.duration = 12;
      timeline.tracks.unshift(
        {kind: 'video', clips: [{...segment, id: 'v', asset: 'v.mp4'}]},
        {kind: 'audio', clips: [{...segment, id: 'a', volume: 0.5}]},
        {kind: 'audio', clips: [{...segment, id: 'b', from: 3, fadeIn: 3}]},
      );
      for (const mode of ['gpu', 'cpu', ...(process.env.REMOTION_STANDARD_TEST ? ['standard'] : [])]) {
        assert.ok((await request({action: 'export', timeline, info, output, bitrate: 10000000, mode})).done);
        assert.ok(readFileSync(output).length > 1000);
        const decode = (args) => execFileSync('ffmpeg', ['-v', 'error', '-i', output, ...args, '-']);
        const pixel = decode(['-frames:v', '1', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo']);
        assert.ok(pixel[2] > 200, mode + ' ' + pixel.toString('hex'));
        const pcm = decode(['-ac', '1', '-ar', '48000', '-f', 's16le']);
        const peak = (offset) => Math.max(...new Int16Array(pcm.buffer, pcm.byteOffset + offset * 2, 2000));
        assert.ok(peak(12000) > peak(1000) * 2);
      }
      await request({
        action: 'export',
        timeline,
        info,
        output,
        bitrate: 3000000,
        mode: 'gpu',
        startFrame: 2,
        endFrame: 9,
        outWidth: 640,
        outHeight: 360,
        outFps: 60,
      });
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output]));
      assert.equal(probe.streams[0].nb_frames, '16');
      assert.equal(probe.streams[0].width, 640);
      const original = readFileSync(output);
      child.stdin.write(
        JSON.stringify({action: 'export', key: 'job', timeline, info, output, bitrate: 10000000, mode: 'cpu'}) + '\n',
      );
      await lines.next();
      child.stdin.write(JSON.stringify({action: 'cancel', key: 'cancel'}) + '\n');
      while (true) {
        const reply = JSON.parse((await lines.next()).value);
        if (reply.key === 'job' && !reply.progress) {
          assert.ok(reply.cancelled);
          break;
        }
      }
      assert.deepEqual(readFileSync(output), original);
      if (process.env.REMOTION_STANDARD_TEST) {
        writeFileSync(
          source,
          "import React from 'react'; import {Audio,staticFile} from 'remotion'; export const Promo=()=> <Audio src={staticFile('a.wav')}/>;",
        );
        await receive('items');
        const embedded = {...timeline, tracks: [timeline.tracks.at(-1)]};
        await request({action: 'export', timeline: embedded, info, output, bitrate: 3000000, mode: 'gpu'});
        const audio = execFileSync('ffmpeg', [
          '-v',
          'error',
          '-i',
          output,
          '-ac',
          '1',
          '-ar',
          '48000',
          '-f',
          's16le',
          '-',
        ]);
        assert.ok(Math.max(...new Int16Array(audio.buffer, audio.byteOffset, 10000)) > 100);
      }
      if (process.env.REMOTION_FULL_TEST) {
        copyFileSync(resolve(brand, 'src/promo.jsx'), source);
        await receive('items');
        timeline.duration = 600;
        timeline.tracks.shift();
        assert.ok((await request({action: 'export', timeline, info, output, bitrate: 10000000, mode: 'gpu'})).done);
      }
    } finally {
      child?.kill();
      await browser?.close();
      rmSync(cwd, {recursive: true, force: true, maxRetries: 5});
    }
  },
);
test('裁短总时长、多选跨轨移动、锁定和吸附', () => {
  const base = {
    tracks: [
      {
        id: 'one',
        kind: 'video',
        clips: [
          {id: 'x', from: 0, length: 20},
          {id: 'y', from: 30, length: 40},
        ],
      },
      {id: 'two', kind: 'video', clips: []},
      {id: 'three', kind: 'audio', locked: true, clips: [{id: 'locked', from: 0, length: 5}]},
    ],
  };
  assert.equal(duration(base), 70);
  assert.deepEqual(snapDelta(base, ['x'], 'move', 9, 30, 2, 100), {delta: 10, guide: 30});
  const next = moveClips(base, ['x', 'y', 'locked'], 5, 'two');
  assert.deepEqual(
    next.tracks[1].clips.map((c) => c.from),
    [5, 35],
  );
  assert.equal(next.tracks[2].clips[0].from, 0);
  assert.equal(duration(next), 75);
});
