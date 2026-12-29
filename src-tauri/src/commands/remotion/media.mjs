import {spawn} from 'node:child_process';
import {basename, extname, resolve, sep} from 'node:path';
import {copyFile, mkdir, realpath, stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {readFile, writeFile} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';

export function run(command, args, signal, input) {
  return new Promise((accept, reject) => {
    const child = spawn(command, ['-v', 'error', ...args], {
      windowsHide: true,
      signal,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let error = '';
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => (error = (error + chunk).slice(-2000)));
    child.on('error', reject);
    if (input)
      pipeline(input, child.stdin, {signal}).catch((reason) => {
        child.kill();
        reject(reason);
      });
    child.on('close', (code) => (code ? reject(Error(error || command + ' 失败')) : accept(Buffer.concat(chunks))));
  });
}

export async function probe(path, signal) {
  const data = await run(
    'ffprobe',
    ['-show_entries', 'format=duration:stream=codec_type,duration,nb_frames', '-of', 'json', path],
    signal,
  );
  return JSON.parse(data);
}

export async function publicFile(asset) {
  const root = await realpath('public');
  const path = await realpath(resolve(root, asset));
  if (!path.startsWith(root + sep) || !(await stat(path)).isFile()) throw Error('素材必须位于 public 内');
  return path;
}

export async function importAsset(path) {
  if (!/\.(mp3|wav|aac|ogg|m4a|flac|mp4|webm|mov|png|jpe?g|webp|gif|avif)$/i.test(path))
    throw Error('不支持的素材 ' + basename(path));
  await mkdir('public', {recursive: true});
  const root = await realpath('public');
  const source = await realpath(path);
  if (source.startsWith(root + sep)) return source.slice(root.length + 1).replaceAll('\\', '/');
  const asset = randomUUID() + '-' + basename(path);
  await copyFile(source, resolve(root, asset), constants.COPYFILE_EXCL);
  return asset;
}

const cache = new Map();
let queue = Promise.resolve();
export async function inspect(asset, signal, density = 48) {
  const file = await publicFile(asset);
  const level = [24, 48, 96, 192].includes(density) ? density : 48;
  const meta = await stat(file);
  const key = [file, meta.mtimeMs, meta.size, level].join(':');
  const folder = resolve(tmpdir(), 'nexus-remotion-cache');
  const cached = resolve(folder, createHash('sha256').update(key).digest('hex') + '.json');
  if (!cache.has(key)) {
    const task = queue.then(async () => {
      try {
        const saved = JSON.parse(await readFile(cached, 'utf8'));
        if (saved.preview?.startsWith('data:image/png;base64,')) return saved;
      } catch {
        /* 缓存缺失或不可读时重新生成。 */
      }
      const {streams, format} = await probe(file, signal);
      const audio = streams.some((s) => s.codec_type === 'audio');
      const image = /^\.(png|jpe?g|webp|gif|avif)$/i.test(extname(file));
      const kind = image ? 'image' : audio && !/\.(mp4|webm|mov)$/i.test(file) ? 'audio' : 'video';
      const seconds = Number(format.duration) || 0;
      const count = image ? 1 : Math.max(1, Math.min(320, Math.ceil((seconds * level) / 72)));
      const filter =
        kind === 'audio'
          ? [
              '-filter_complex',
              'aformat=channel_layouts=mono,showwavespic=s=' +
                Math.min(24576, Math.max(512, Math.ceil(seconds * level))) +
                'x64:colors=white',
            ]
          : ['-vf', (image ? '' : 'fps=' + count + '/' + seconds + ':round=up,') + 'scale=96:54,tile=' + count + 'x1'];
      const bytes = await run(
        'ffmpeg',
        ['-i', file, ...filter, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'],
        signal,
      );
      if (!bytes.length) throw Error('无法生成素材预览 ' + asset);
      const result = {seconds, kind, level, preview: 'data:image/png;base64,' + bytes.toString('base64')};
      try {
        await mkdir(folder, {recursive: true});
        await writeFile(cached, JSON.stringify(result));
      } catch {
        /* 无磁盘缓存时仍可使用内存预览。 */
      }
      return result;
    });
    queue = task.catch(() => cache.delete(key));
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    cache.set(key, task);
  }
  return cache.get(key);
}
