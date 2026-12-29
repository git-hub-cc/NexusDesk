import {URL} from 'node:url';
import process from 'node:process';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const runtime = await readFile(new URL('../../src-tauri/src/commands/remotion/preview.jsx', import.meta.url), 'utf8');
const dir = await mkdtemp(resolve('.nexus-studio-'));
try {
  const entry = join(dir, 'studio.jsx');
  // 在项目内解析依赖，Studio 和编辑器共用时间轴渲染代码。
  await writeFile(
    entry,
    `
    import project from '../nexus.remotion.json';
    import {Promo} from '../src/promo.jsx';
    const info={id:'NexusDeskPromo',width:1920,height:1080,fps:30,durationInFrames:600};
    const saved=project.timelines.find(t=>t.id===info.id);
    const tracks=saved?.tracks??[{id:'picture',kind:'video',clips:[{id:'original',source:info.id,from:0,trim:0,length:600}]}];
    const duration=Math.max(1,...tracks.flatMap(t=>t.clips.map(c=>c.from+c.length)));
    window.standardTask={info,timeline:{tracks,duration}};
    window.brandRoot=()=>React.createElement(window.shared.remotion.Composition,{...info,component:Promo});
    window.standardCode='window.shared.remotion.registerRoot(window.brandRoot)';
  ` + runtime,
  );
  const cli = resolve(require.resolve('@remotion/cli/package.json'), '../remotion-cli.js');
  const child = spawn(process.execPath, [cli, process.argv[2] ?? 'studio', entry, ...process.argv.slice(3)], {
    stdio: 'inherit',
  });
  const stop = () => child.kill();
  process.once('SIGINT', stop);
  process.exitCode = await new Promise((accept, reject) => {
    child.once('error', reject);
    child.once('close', (code) => accept(code ?? 1));
  });
} finally {
  await rm(dir, {recursive: true, force: true, maxRetries: 5});
}
