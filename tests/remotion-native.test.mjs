import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {parse} from '@babel/parser';
import {analyze} from '../src-tauri/src/commands/remotion/native.mjs';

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
