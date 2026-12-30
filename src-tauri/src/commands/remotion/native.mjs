import {readFileSync, realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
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

function sourceText(source) {
  return source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function jsxText(node) {
  const literal = node.expression ?? node;
  if (literal.type === 'StringLiteral') return literal.value;
  if (literal.type !== 'JSXText') return;
  const lines = literal.value.split('\n');
  const last = lines.findLastIndex((line) => /[^ \t]/.test(line));
  return lines.map((line, i) => {
    let value = line.replaceAll('\t', ' ');
    if (i > 0) value = value.replace(/^ +/, '');
    if (i < lines.length - 1) value = value.replace(/ +$/, '');
    return value && i < last ? value + ' ' : value;
  }).join('');
}

function textKey(path, source) {
  return createHash('sha256').update(path).update('\0').update(source).digest('hex');
}

function previewTextNodes(program, visit) {
  function mark(node) {
    if (node.type === 'JSXElement') {
      const {openingElement: opening} = node;
      const tagName = opening.name.name;
      if (opening.name.type === 'JSXIdentifier' && /^[a-z]/.test(tagName) && !tagName.includes('-') &&
          !opening.attributes.some((attr) => attr.type === 'JSXSpreadAttribute' ||
            ['data-nexus-source-text', 'dangerouslySetInnerHTML'].includes(attr.name?.name))) {
        const rendered = node.children.filter((child) => child.type === 'JSXText'
          ? !!jsxText(child)
          : child.expression?.type !== 'JSXEmptyExpression');
        for (const child of rendered) {
          const value = jsxText(child);
          if (value?.trim() && rendered.length === 1) {
            visit(child, value, opening);
          } else if (/^(div|span|p|h[1-6]|a|b|em|i|label|li|small|strong|td|th)$/.test(tagName)) {
            if (value?.trim()) visit(child, value);
            if (child.expression?.type === 'ConditionalExpression') {
              for (const branch of [child.expression.consequent, child.expression.alternate]) {
                if (branch.type === 'StringLiteral' && branch.value.trim()) visit(branch, branch.value);
              }
            }
          }
        }
      }
    }
    for (const child of children(node)) mark(child);
  }
  mark(program);
}

export function markPreviewText(path, contents, parse) {
  const source = sourceText(contents);
  const key = textKey(realpathSync(path), source);
  const insertions = [];
  previewTextNodes(parseSource(source, parse, path), (node, value, opening) => {
    const attribute = ' data-nexus-source-text="' + key + ':' + node.start + '"';
    if (opening) {
      insertions.push({at: opening.name.end, text: attribute});
      return;
    }
    // 保留混排文字的行内布局，命中时按实际文字范围定位。
    const span = '<span' + attribute + ' style={{display:"contents"}}>';
    const branch = node.type === 'StringLiteral';
    insertions.push({at: node.start, text: branch ? span + '{' : span},
      {at: node.end, text: branch ? '}</span>' : '</span>'});
  });
  let offset = 0;
  let result = '';
  for (const {at, text} of insertions.sort((a, b) => a.at - b.at)) {
    result += source.slice(offset, at) + text;
    offset = at;
  }
  return result + source.slice(offset);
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
  return {entries, duration: from, children: jsx.children};
}

export function analyze({inputs, entry, parse, id, duration}) {
  const files = new Map();
  const compositions = [];
  const previewTexts = new Map();
  const root = realpathSync('.') + sep;
  for (const [key, input] of Object.entries(inputs)) {
    if (!/\.[cm]?[jt]sx?$/.test(key) || key.split('/').includes('node_modules')) continue;
    const path = realpathSync(key);
    if (!path.startsWith(root) || path.includes(sep + 'node_modules' + sep)) continue;
    const source = sourceText(readFileSync(path, 'utf8'));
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
      previewTextNodes(file.program, (text, value) => {
        file.textKey ??= textKey(file.path, file.source);
        const {line, column} = text.loc.start;
        previewTexts.set(file.textKey + ':' + text.start, {
          file, text, location: {path, line, column: column + 1, value},
        });
      });
    } catch {
      file.defs.clear();
    }
  }
  const rows = [];
  const patches = new Map();
  const active = new Set();
  function row(file, node, kind, label, context, fields = {}, text) {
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
      text,
    });
    if (Object.keys(fields).length || text) {
      patches.set(index, {file, fields, text: text ? node : undefined});
    }
  }
  function walk(file, node, ctx) {
    if (!node || rows.length >= 2000 || active.has(node) || active.size >= 50) return;
    if (ctx.inSequence && ['JSXText', 'JSXExpressionContainer'].includes(node.type)) {
      const value = jsxText(node);
      if (value !== undefined && (node.type !== 'JSXText' || value.trim())) {
        file.textKey ??= textKey(file.path, file.source);
        const text = {value, id: file.textKey + ':' + node.start};
        const {from, end, depth, dynamic} = ctx;
        row(file, node, '文字', value || '空文字', {from, end, depth, dynamic}, {}, text);
        return;
      }
      if (['Identifier', 'MemberExpression', 'OptionalMemberExpression', 'TemplateLiteral'].includes(node.expression?.type)) {
        const {from, end, depth} = ctx;
        row(file, node, '表达式', file.source.slice(node.start, node.end), {from, end, depth, dynamic: true});
        return;
      }
    }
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
      inSequence: ctx.inSequence || isSequence,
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
          const endFrame = Math.min(end, item.from + item.duration.value);
          row(target.file, item.element, 'Sequence', item.label, {
            from: item.from, end: endFrame, dynamic: false, depth: 1,
          }, {durationInFrames: item.duration});
          for (const child of mapped.children) {
            walk(target.file, child, {
              from: item.from, end: endFrame, origin: item.from, dynamic: false, depth: 2, inSequence: true,
            });
          }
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
    texts: Object.fromEntries(Array.from(previewTexts, ([id, {location}]) => [id, location])),
    patch(index, key, value, textId) {
      const entry = textId === undefined ? patches.get(index)
        : key === 'text' && previewTexts.get(textId);
      if (!entry || (key === 'text'
        ? !entry.text || typeof value !== 'string'
        : !Object.hasOwn(entry.fields, key) || !valid(key, value))) throw Error('该属性只读或值无效');
      const {file, fields = {}, text} = entry;
      const {start, end} = key === 'text' ? text.expression ?? text : fields[key];
      if (
        fields.trimBefore &&
        fields.trimAfter &&
        (key === 'trimBefore' ? value : numeric(fields.trimBefore)) >=
          (key === 'trimAfter' ? value : numeric(fields.trimAfter))
      )
        throw Error('素材出点必须晚于入点');
      const source = sourceText(readFileSync(file.path, 'utf8'));
      if (source !== file.source) throw Error('源码已改变，请等待预览更新后重试');
      const insert = key === 'text'
        ? (text.type === 'JSXText' ? '{' + JSON.stringify(value) + '}' : JSON.stringify(value))
        : String(value);
      parseSource(source.slice(0, start) + insert + source.slice(end), parse, file.path);
      return {source, from: start, to: end, insert};
    },
  };
}
