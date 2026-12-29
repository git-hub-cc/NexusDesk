import {readFileSync, realpathSync} from 'node:fs';
import {resolve, sep} from 'node:path';

const sequence = ['Sequence', 'Series.Sequence'];
const media = ['Audio', 'Html5Audio', 'Video', 'Html5Video', 'OffthreadVideo', 'Img', 'AnimatedImage'];
const ranges = {
  from: [-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  offset: [-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  durationInFrames: [1, Number.MAX_SAFE_INTEGER],
  trimBefore: [0, Number.MAX_SAFE_INTEGER],
  trimAfter: [1, Number.MAX_SAFE_INTEGER],
  volume: [0, 1],
  playbackRate: [0.0625, 16],
};

function children(node) {
  return Object.values(node)
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((v) => typeof v?.type === 'string');
}

function name(node) {
  return node.object ? name(node.object) + '.' + node.property.name : node.name;
}

function attributes(node) {
  return new Map(
    node.openingElement.attributes.map((a) => [
      a.name?.name,
      a.value?.type === 'JSXExpressionContainer' ? a.value.expression : a.value,
    ]),
  );
}

function numeric(node) {
  if (node?.type === 'NumericLiteral') return node.value;
  if (node?.type === 'UnaryExpression' && node.operator === '-' && node.argument.type === 'NumericLiteral')
    return -node.argument.value;
}

function valid(key, value) {
  const [min, max] = ranges[key];
  return (
    Number.isFinite(value) &&
    value >= min &&
    value <= max &&
    (['volume', 'playbackRate'].includes(key) || Number.isSafeInteger(value))
  );
}

function tag(file, node) {
  const [base, ...rest] = name(node.openingElement.name).split('.');
  const binding = file.bindings.get(base);
  if (!binding || !['remotion', '@remotion/media', '@remotion/gif', '@remotion/transitions'].includes(binding.source))
    return;
  return [binding.key === '*' ? '' : binding.key, ...rest].filter(Boolean).join('.');
}

function indexFile(file, program, compositions) {
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') {
      for (const spec of statement.specifiers) {
        const key = spec.imported?.name ?? (spec.type === 'ImportDefaultSpecifier' ? 'default' : '*');
        file.bindings.set(spec.local.name, {key, source: statement.source.value});
      }
    }
    const node = statement.declaration ?? statement;
    if (statement.type === 'ExportDefaultDeclaration') file.defs.set('default', node);
    if (node.type === 'FunctionDeclaration' && node.id) file.defs.set(node.id.name, node);
    for (const decl of node.declarations ?? []) if (decl.id.name) file.defs.set(decl.id.name, decl.init);
    for (const spec of statement.specifiers ?? []) {
      if (!spec.exported || !spec.local) continue;
      if (statement.source)
        file.bindings.set(spec.exported.name, {source: statement.source.value, key: spec.local.name});
      else if (spec.exported.name !== spec.local.name) file.defs.set(spec.exported.name, spec.local);
    }
  }
  function visit(node, dynamic) {
    if (node.type === 'JSXElement' && ['Composition', 'Still'].includes(tag(file, node))) {
      const attrs = attributes(node);
      const id = attrs.get('id')?.value;
      compositions.push({file, node, attrs, id, dynamic: dynamic || typeof id !== 'string'});
      return;
    }
    for (const child of children(node)) visit(child, dynamic || conditional(node));
  }
  visit(program, false);
}

function conditional(node) {
  return [
    'CallExpression',
    'ConditionalExpression',
    'LogicalExpression',
    'IfStatement',
    'SwitchStatement',
    'ForStatement',
    'ForOfStatement',
    'WhileStatement',
  ].includes(node.type);
}

// 只沿本次构建实际解析的模块查找组件，避免按同名文件猜测导入路径。
function lazyComponent(files, file, loader) {
  const call = loader?.body;
  if (call?.type !== 'CallExpression' || call.callee.type !== 'Import') return;
  const target = files.get(file.imports.get(call.arguments[0]?.value));
  if (target) return component(files, target, target.defs.get('default'));
}

function component(files, file, node, seen = new Set()) {
  if (!node || seen.size > 50 || seen.has(node)) return;
  seen.add(node);
  if (['ArrowFunctionExpression', 'FunctionDeclaration', 'FunctionExpression'].includes(node.type)) return {file, node};
  if (node.type !== 'Identifier') return;
  const binding = file.bindings.get(node.name);
  if (!binding) return component(files, file, file.defs.get(node.name), seen);
  const target = files.get(file.imports.get(binding.source));
  if (target)
    return component(files, target, target.defs.get(binding.key) ?? {type: 'Identifier', name: binding.key}, seen);
}

export function analyze({inputs, entry, parse, id, duration}) {
  const files = new Map();
  const compositions = [];
  const root = realpathSync('.') + sep;
  const parseSource = (source) => parse(source, {sourceType: 'unambiguous', plugins: ['jsx', 'typescript']}).program;
  for (const [key, input] of Object.entries(inputs)) {
    if (!/\.[cm]?[jt]sx?$/.test(key) || key.split('/').includes('node_modules')) continue;
    const path = realpathSync(key);
    if (!path.startsWith(root) || path.includes(sep + 'node_modules' + sep)) continue;
    const source = readFileSync(path, 'utf8')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n');
    const file = {
      path,
      source,
      defs: new Map(),
      bindings: new Map(),
      imports: new Map(input.imports.map((i) => [i.original, i.path])),
    };
    files.set(key, file);
    try {
      indexFile(file, parseSource(source), compositions);
    } catch {
      file.defs.clear();
    }
  }
  const rows = [];
  const patches = new Map();
  const active = new Set();
  function row(file, node, kind, label, context, fields = {}) {
    const index = rows.length;
    const {line, column} = node.loc.start;
    rows.push({
      index,
      path: file.path,
      line,
      column: column + 1,
      kind,
      label,
      ...context,
      fields: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, numeric(value)])),
    });
    if (Object.keys(fields).length) patches.set(index, {file, fields});
  }
  function walk(file, node, ctx) {
    if (!node || rows.length >= 2000 || active.has(node) || active.size >= 50) return;
    if (node.type !== 'JSXElement') {
      const dynamic =
        ctx.dynamic ||
        conditional(node) ||
        ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(node.type);
      for (const child of children(node)) walk(file, child, {...ctx, dynamic});
      return;
    }
    const kind = tag(file, node);
    const attrs = attributes(node);
    const isSequence = sequence.includes(kind);
    const serial = kind === 'Series.Sequence';
    const start = serial ? 'offset' : 'from';
    const offset = isSequence && attrs.has(start) ? numeric(attrs.get(start)) : 0;
    const length = isSequence && attrs.has('durationInFrames') ? numeric(attrs.get('durationInFrames')) : Infinity;
    const origin = ctx.origin + (offset ?? 0);
    const end = Math.min(ctx.end, origin + (length ?? Infinity));
    const from = Math.max(ctx.from, origin);
    let dynamic =
      ctx.dynamic ||
      attrs.has(undefined) ||
      attrs.size !== node.openingElement.attributes.length ||
      offset === undefined ||
      length === undefined ||
      (serial && length === Infinity);
    const fields = {};
    if (isSequence || media.includes(kind) || kind === 'Series') {
      const keys = isSequence
        ? [start, 'durationInFrames']
        : media.includes(kind)
          ? ['trimBefore', 'trimAfter', 'volume', 'playbackRate']
          : [];
      for (const key of keys) {
        if (!attrs.has(key)) continue;
        const value = attrs.get(key);
        if (
          !valid(key, numeric(value)) ||
          value.innerComments ||
          value.argument?.leadingComments ||
          (value.type === 'UnaryExpression' && file.source.slice(value.start, value.end).includes('/'))
        )
          dynamic = true;
        else fields[key] = value;
      }
      if (attrs.has('src') && !['StringLiteral', 'CallExpression'].includes(attrs.get('src')?.type)) dynamic = true;
      const src = attrs.get('src');
      const label = attrs.get('name')?.value ?? src?.value ?? src?.arguments?.[0]?.value ?? kind;
      row(file, node, kind, String(label), {from, end, dynamic, depth: ctx.depth}, dynamic ? {} : fields);
    }
    const next = {
      from,
      end,
      origin,
      dynamic: dynamic || ['Loop', 'Freeze', 'TransitionSeries'].includes(kind),
      depth: ctx.depth + (kind === 'Series' || isSequence ? 1 : 0),
    };
    if (kind === 'Series') {
      let cursor = origin;
      for (const child of node.children) {
        if (child.type === 'JSXText' || child.expression?.type === 'JSXEmptyExpression') continue;
        const direct = child.type === 'JSXElement' && tag(file, child) === 'Series.Sequence';
        const finish = walk(file, child, {...next, origin: cursor, dynamic: next.dynamic || !direct});
        if (!direct || !Number.isFinite(finish)) next.dynamic = true;
        else cursor = finish;
      }
    } else {
      const local = node.openingElement.name.name;
      const nested = !kind && local && component(files, file, {type: 'Identifier', name: local});
      if (nested && !active.has(nested.node)) {
        active.add(nested.node);
        walk(nested.file, nested.node.body, next);
        active.delete(nested.node);
      }
      for (const child of node.children) walk(file, child, next);
    }
    if (!dynamic) return origin + length;
  }
  const matches = compositions.filter((c) => c.id === id);
  const roots = matches.length ? matches : compositions.filter((c) => c.dynamic);
  for (const root of roots) {
    const {file, node, attrs} = root;
    const target =
      component(files, file, attrs.get('component')) ?? lazyComponent(files, file, attrs.get('lazyComponent'));
    const dynamic = root.dynamic || roots.length !== 1 || !target || attrs.has(undefined);
    const ctx = {from: 0, end: duration, dynamic, depth: 0};
    row(file, node, 'Composition', id, ctx);
    if (target) {
      row(target.file, target.node, 'React', attrs.get('component')?.name ?? id, ctx);
      walk(target.file, target.node.body, {...ctx, origin: 0});
    } else {
      const inline = attrs.get('lazyComponent') ?? attrs.get('component');
      walk(file, inline, {...ctx, origin: 0});
      if (inline?.type === 'Identifier') walk(file, file.defs.get(inline.name), {...ctx, origin: 0});
    }
  }
  if (!rows.length) {
    const file = [...files.values()].find((f) => f.path === resolve(entry));
    if (file)
      row(file, {loc: {start: {line: 1, column: 0}}}, '入口', id, {from: 0, end: duration, dynamic: true, depth: 0});
  }
  return {
    rows,
    patch(index, key, value) {
      const entry = patches.get(index);
      if (!entry || !Object.hasOwn(entry.fields, key) || !valid(key, value)) throw Error('该属性只读或数值无效');
      const {file, fields} = entry;
      const {start, end} = fields[key];
      if (
        fields.trimBefore &&
        fields.trimAfter &&
        (key === 'trimBefore' ? value : numeric(fields.trimBefore)) >=
          (key === 'trimAfter' ? value : numeric(fields.trimAfter))
      )
        throw Error('素材出点必须晚于入点');
      const source = readFileSync(file.path, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n');
      if (source !== file.source) throw Error('源码已改变，请等待预览更新后重试');
      const insert = String(value);
      parseSource(source.slice(0, start) + insert + source.slice(end));
      return {source, from: start, to: end, insert};
    },
  };
}
