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

function parseSource(source, parse, path) {
  return parse(source, {
    sourceType: 'unambiguous',
    plugins: /\.[cm]?ts$/.test(path) ? ['typescript'] : ['jsx', 'typescript'],
  }).program;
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

function mappedSequences(file, fn, expression) {
  const mapper = expression.arguments?.[0];
  const {callee} = expression;
  if (callee?.type !== 'MemberExpression' || callee.computed || callee.property.name !== 'map' ||
      expression.arguments.length !== 1 || mapper?.type !== 'ArrowFunctionExpression' ||
      mapper.async || mapper.body.type !== 'BlockStatement' || mapper.params[0]?.type !== 'ObjectPattern') return;
  const array = file.defs.get(callee.object.name);
  if (callee.object.type !== 'Identifier' || array?.type !== 'ArrayExpression') return;
  const declaration = file.program.body.find((statement) =>
    statement.type === 'VariableDeclaration' && statement.kind === 'const' &&
    statement.declarations.some((item) => item.id.name === callee.object.name && item.init === array));
  if (!declaration) return;
  // 仅推导在当前文件声明、以 map、reduce 或长度判断读取的场景表。
  function hasOtherReference(node, parent, grandparent) {
    if (node.type === 'Identifier' && node.name === callee.object.name) {
      if (parent?.type === 'VariableDeclarator' && parent.id === node && parent.init === array) return false;
      if (parent?.type === 'MemberExpression' && parent.object === node && !parent.computed &&
          parent.property.name === 'length' && grandparent?.type === 'BinaryExpression') return false;
      return !(parent?.type === 'MemberExpression' && parent.object === node && !parent.computed &&
        ['map', 'reduce'].includes(parent.property.name) && grandparent?.type === 'CallExpression' &&
        grandparent.callee === parent);
    }
    return children(node).some((child) => hasOtherReference(child, node, parent));
  }
  if (hasOtherReference(file.program)) return;
  const [before, advance, output] = mapper.body.body;
  const local = before?.declarations?.[0];
  const update = advance?.expression;
  const jsx = output?.argument;
  if (mapper.body.body.length !== 3 || before?.kind !== 'const' || before.declarations.length !== 1 ||
      local?.id.type !== 'Identifier' || local.init?.type !== 'Identifier' ||
      update?.type !== 'AssignmentExpression' || update.operator !== '+=' ||
      update.left.name !== local.init.name || update.right.type !== 'Identifier' ||
      jsx?.type !== 'JSXElement' || tag(file, jsx) !== 'Sequence') return;
  const [counter, result] = fn.body?.body ?? [];
  const definition = counter?.declarations?.[0];
  if (fn.body.body.length !== 2 || counter.kind !== 'let' || counter.declarations.length !== 1 ||
      definition?.id.name !== local.init.name || numeric(definition.init) !== 0 || result.type !== 'ReturnStatement') return;
  const tree = result.argument;
  if (tree?.type !== 'JSXElement') return;
  const rendered = tree.children.filter((child) => child.type !== 'JSXText' || child.value.trim());
  if (rendered.length !== 1 || rendered[0].expression !== expression) return;
  const attrs = attributes(jsx);
  if (attrs.has(undefined) || attrs.size !== jsx.openingElement.attributes.length ||
      attrs.get('from')?.name !== local.id.name || attrs.get('durationInFrames')?.name !== update.right.name) return;
  const field = (value) => mapper.params[0].properties.find((prop) =>
    prop.type === 'ObjectProperty' && !prop.computed && prop.value.name === value)?.key.name;
  const durationKey = field(update.right.name);
  const labelKey = field(attrs.get('name')?.name);
  if (!durationKey) return;
  const entries = [];
  let from = 0;
  for (const element of array.elements) {
    if (element?.type !== 'ObjectExpression' || element.properties.some((prop) =>
      prop.type !== 'ObjectProperty' || prop.computed)) return;
    const durations = element.properties.filter((prop) => (prop.key.name ?? prop.key.value) === durationKey);
    const duration = durations[0]?.value;
    if (durations.length !== 1 || duration.type !== 'NumericLiteral' || !valid('durationInFrames', duration.value) ||
        !Number.isSafeInteger(from + duration.value)) return;
    const label = element.properties.find((prop) => (prop.key.name ?? prop.key.value) === labelKey)?.value;
    entries.push({element, duration, from, label: label?.type === 'StringLiteral' ? label.value : 'Sequence'});
    from += duration.value;
  }
  return {entries, duration: from};
}

export function analyze({inputs, entry, parse, id, duration}) {
  const files = new Map();
  const compositions = [];
  const root = realpathSync('.') + sep;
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
      file.program = parseSource(source, parse, path);
      indexFile(file, file.program, compositions);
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
  const ids = [...new Set(compositions.map((c) => c.id).filter(Boolean))];
  id ??= ids[0];
  const matches = compositions.filter((c) => c.id === id);
  const roots = matches.length ? matches : compositions.filter((c) => c.dynamic);
  for (const root of roots) {
    const {file, node, attrs} = root;
    const target =
      component(files, file, attrs.get('component')) ?? lazyComponent(files, file, attrs.get('lazyComponent'));
    const dynamic = root.dynamic || roots.length !== 1 || !target || attrs.has(undefined);
    const mapped = !dynamic && target.node.body?.body?.[1]?.argument?.children
      ?.map((child) => child.expression && mappedSequences(target.file, target.node, child.expression)).find(Boolean);
    const fixed = numeric(attrs.get('durationInFrames'));
    const end = duration ?? fixed ?? mapped?.duration ?? (tag(file, node) === 'Still' ? 1 : Infinity);
    const ctx = {from: 0, end, dynamic, depth: 0};
    row(file, node, 'Composition', id, ctx);
    if (target) {
      row(target.file, target.node, 'React', attrs.get('component')?.name ?? id, ctx);
      if (mapped) {
        for (const item of mapped.entries) {
          if (item.from >= end) break;
          row(target.file, item.element, 'Sequence', item.label, {
            from: item.from, end: Math.min(end, item.from + item.duration.value), dynamic: false, depth: 1,
          }, {durationInFrames: item.duration});
        }
      } else {
        walk(target.file, target.node.body, {...ctx, origin: 0});
      }
    } else {
      const inline = attrs.get('lazyComponent') ?? attrs.get('component');
      walk(file, inline, {...ctx, origin: 0});
      if (inline?.type === 'Identifier') walk(file, file.defs.get(inline.name), {...ctx, origin: 0});
    }
  }
  if (!rows.length) {
    const file = [...files.values()].find((f) => f.path === resolve(entry));
    if (file)
      row(file, {loc: {start: {line: 1, column: 0}}}, '入口', id ?? '入口', {from: 0, end: duration, dynamic: true, depth: 0});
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
      parseSource(source.slice(0, start) + insert + source.slice(end), parse, file.path);
      return {source, from: start, to: end, insert};
    },
  };
}
