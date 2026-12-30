import type { IBuffer, ILink } from '@xterm/xterm';

// 自动换行的缓冲行仍属于同一逻辑行，重排后也是如此。
function terminalBufferMatches<T extends { start: number; length: number }>(buffer: IBuffer, lineNumber: number, cols: number, recoverWindowsWrap: boolean, parse: (text: string) => T[], parseFilePaths = terminalFileLinks, includeSourcePaths = false) {
  // ConPTY 可通过 CR/LF 或光标定位重绘自动换行的行，导致
  // xterm 的 isWrapped 标志丢失；仅恢复横跨整行边界的 Windows 路径和网址片段，
  // 普通硬换行和缩进输出仍保持分离。
  const continuationIndent = (row: number): number | undefined => {
    const line = buffer.getLine(row);
    if (!line) return;
    if (line.isWrapped) return 0;
    if (!recoverWindowsWrap || row <= 0) return;
    const next = line.translateToString(true);
    // Codex 工具输出的安装包路径可在终端边界前折行，并添加与标记对齐的缩进。
    const indentedBundle = includeSourcePaths && next.trimEnd().match(/^( +)[^\s"'<>()|:]*[/\\][^\s"'<>()|:]+\.(?:exe|msi)[;；,.]*(?: \(\d+(?:\.\d+)? (?:B|[KMGT]i?B)\)[;；,.]*)?$/i);
    if (indentedBundle) {
      const before = buffer.getLine(row - 1)?.translateToString(true).trimEnd() ?? '';
      const prefix = before.match(/^ *[›•] +/)?.[0];
      if (prefix?.length === indentedBundle[1].length && !/\.(?:exe|msi)[;；,.]*$/i.test(before)
          && /^[A-Za-z]:[/\\][^\s"'<>()|:]+$/.test(before.slice(prefix.length))) {
        return prefix.length;
      }
    }
    const fragment = next.match(/^[^\s"'<>|():]+/)?.[0];
    const position = includeSourcePaths && /^:\d/.test(next);
    if ((!fragment && !position) || /^[A-Za-z]:[/\\]/.test(next)) return;
    const pathFragment = fragment && (/[\\/.]/.test(fragment) || fragment.length === cols);
    if (!pathFragment && !includeSourcePaths) return;
    const nextHasPath = includeSourcePaths && parseFilePaths(next).some(link => link.start === 0);
    let prefix = '';
    for (let previous = row - 1; previous >= 0; previous--) {
      const before = buffer.getLine(previous);
      if (!before || !before.getCell(cols - 1)?.getChars()) break;
      prefix = before.translateToString(false, 0, cols) + prefix;
      const prefixLinks = parseFilePaths(prefix);
      const endsAtBoundary = (link: { start: number; length: number }) => link.start + link.length === prefix.length;
      if (includeSourcePaths) {
        if (!position && prefixLinks.some(link => link.source && endsAtBoundary(link))) return;
        if (nextHasPath && (/[;；]$/.test(prefix) || parseFilePaths(prefix + ':1').some(link => link.source
            && link.start + link.length === prefix.length + 2))) return;
        // 仅在完整源码位置跨越行边界时恢复 Codex 的重绘续行。
        if (parseFilePaths(prefix + next).some(link => link.source && link.start < prefix.length
            && link.start + link.length > prefix.length
            && (position || /[/\\]/.test(prefix.slice(link.start))))) return 0;
      }
      if (pathFragment && (prefixLinks.some(endsAtBoundary) || terminalUrlLinks(prefix).some(endsAtBoundary))) return 0;
      if (/\s/.test(before.getCell(0)?.getChars() ?? '')) break;
    }
  };
  let first = lineNumber - 1;
  if (first < 0 || cols < 1 || !buffer.getLine(first)) return [];
  const indents = new Map<number, number>();
  for (let indent; first > 0 && (indent = continuationIndent(first)) !== undefined; first--) {
    indents.set(first, indent);
  }
  let last = lineNumber - 1;
  for (let indent; last + 1 < buffer.length && (indent = continuationIndent(last + 1)) !== undefined;) {
    indents.set(++last, indent);
  }
  let text = '';
  const starts: { x: number; y: number }[] = [];
  const ends: { x: number; y: number }[] = [];
  for (let row = first; row <= last; row++) {
    const line = buffer.getLine(row)!;
    // 终端自动换行需要读取完整宽度，Codex 提前折行和末行的尾部空白属于缓冲区填充。
    let endCol = cols;
    const indentedContinuation = indents.get(row + 1);
    if (row === last || indentedContinuation) {
      while (endCol > 0 && !(indentedContinuation
        ? line.getCell(endCol - 1)?.getChars().trimEnd()
        : line.getCell(endCol - 1)?.getChars())) endCol--;
      const finalCell = line.getCell(endCol - 1);
      if (finalCell) endCol = Math.min(cols, endCol - 1 + finalCell.getWidth());
    }
    for (let col = indents.get(row) ?? 0; col < endCol; col++) {
      const cell = line.getCell(col);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      // xterm 可能在自动换行的宽字符前留下填充单元格。
      if (col === cols - 1 && !cell.getChars() && row < last
          && buffer.getLine(row + 1)?.getCell(0)?.getWidth() === 2) continue;
      text += chars;
      for (let i = 0; i < chars.length; i++) {
        starts.push({ x: col + 1, y: row + 1 });
        ends.push({ x: col + cell.getWidth(), y: row + 1 });
      }
    }
  }
  return parse(text).flatMap(link => {
    const range: ILink['range'] = { start: starts[link.start], end: ends[link.start + link.length - 1] };
    if (lineNumber < range.start.y || lineNumber > range.end.y) return [];
    let rowRanges: ILink['range'][] | undefined;
    if ([...indents].some(([row, indent]) => indent > 0 && row >= range.start.y && row < range.end.y)) {
      rowRanges = [];
      for (let i = link.start; i < link.start + link.length; i++) {
        const current = rowRanges.at(-1);
        if (current?.start.y === starts[i].y) current.end = ends[i];
        else rowRanges.push({ start: starts[i], end: ends[i] });
      }
    }
    return [{ ...link, text: text.slice(link.start, link.start + link.length), range, rowRanges }];
  });
}

export function terminalBufferFileLinks(buffer: IBuffer, lineNumber: number, cols: number, recoverWindowsWrap = false, includeSourcePaths = false) {
  const parse = (text: string) => terminalFileLinks(text, includeSourcePaths);
  return terminalBufferMatches(buffer, lineNumber, cols, recoverWindowsWrap, parse, parse, includeSourcePaths);
}

export function terminalBufferUrlLinks(buffer: IBuffer, lineNumber: number, cols: number, recoverWindowsWrap = false) {
  return terminalBufferMatches(buffer, lineNumber, cols, recoverWindowsWrap, terminalUrlLinks);
}

export function terminalUrlLinks(text: string) {
  return Array.from(text.matchAll(/https?:\/\/[^\s<>"'`。，、；：！？（）【】《》〈〉「」『』“”‘’…]+/gi), match => {
    const url = match[0].replace(/[),.;!?\]}]+$/, '');
    return { start: match.index!, length: url.length, url };
  });
}

export interface TerminalFileLink {
  start: number;
  length: number;
  path: string;
  line: number;
  column: number;
  source?: boolean;
  alternatePath?: string;
}

const semicolonBeforePath = String.raw`[;；](?:[ \t]*(?:/?[A-Za-z]:[/\\]|file:///)|[ \t]+(?:[/\\]|[\w@.-]+[/\\]|[\w@.-]+\.[\w-]+:\d))`;
const prosePunctuation = ',。，、；：！？（）【】《》〈〉「」『』“”‘’…';
// 标点后紧接路径分隔符或扩展名时，标点可能属于文件名。
const pathPunctuation = String.raw`[${prosePunctuation}](?=[^\s/\\:"'<>|()\x60]*(?:[/\\]|\.[\w-]+))`;
const ambiguousPathSuffix = new RegExp(String.raw`^[,，][^\s:/\\"'<>|()\x60${prosePunctuation}]+(?=$|[\s"'<>|()\x60${prosePunctuation}])`);
const sourcePosition = String.raw`(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\)|:line (\d+))`;
const windowsSourcePath = new RegExp(String.raw`(?<![\w/\\:])([A-Za-z]:[/\\](?:(?!${semicolonBeforePath})(?:[^:"<>|\r\n\x60${prosePunctuation}]|${pathPunctuation}))*?\.[\w]+)${sourcePosition}`, 'g');
const quotedPaths = /"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`/g;
const quotedSourcePath = new RegExp(String.raw`^(/?[A-Za-z]:[/\\][^:"<>|]*?\.[\w]+)${sourcePosition}$`);
const plainPaths = new RegExp(String.raw`${quotedPaths.source}|(?:file:///|(?<![\w/\\:])[A-Za-z]:[/\\]|\\\\|\.{1,2}[/\\]|/)(?:(?!${semicolonBeforePath})(?:[^\s"'<>|()\x60${prosePunctuation}]|${pathPunctuation}))+|[\w@.-]+(?:[/\\][\w@.-]+)+|[\w@-]+\.[A-Za-z][\w]*`, 'g');

export function terminalFileLinks(text: string, includeSourcePaths = false): TerminalFileLink[] {
  const links: TerminalFileLink[] = [];
  const urls = terminalUrlLinks(text);
  const overlapsUrl = (start: number, length: number) => urls.some(url => start < url.start + url.length && start + length > url.start);
  const overlapsFile = (start: number, length: number) => links.some(link => start < link.start + link.length && start + length > link.start);
  const addSourceLink = (start: number, length: number, path: string, line: number, column = 1) => {
    if (overlapsUrl(start, length) || overlapsFile(start, length)) return;
    links.push({ start, length, path, line, column, ...(includeSourcePaths ? { source: true } : {}) });
  };
  const addWindowsSourceLink = (start: number, match: RegExpMatchArray) => {
    addSourceLink(start, match[0].length, match[1], Number(match[2] || match[4] || match[6]), Number(match[3] || match[5] || 1));
  };
  for (const match of text.matchAll(/File "([A-Za-z]:[/\\][^"]+)", line (\d+)/g)) {
    addSourceLink(match.index!, match[0].length, match[1], Number(match[2]));
  }
  for (const match of text.matchAll(quotedPaths)) {
    const quoted = match[1] ?? match[2] ?? match[3];
    const reference = match[3]?.match(/^.+? \((\/?[A-Za-z]:[/\\].*)\)$/);
    const path = reference?.[1] ?? quoted;
    const start = match.index! + 1 + (reference ? quoted.length - path.length - 1 : 0);
    const source = path.match(quotedSourcePath);
    if (source) {
      addWindowsSourceLink(start, source);
    } else if (/^(?:file:\/\/\/|\/)?[A-Za-z]:[/\\]/.test(path) && !/:\d/.test(path)
        && !overlapsUrl(start, path.length) && !overlapsFile(start, path.length)) {
      links.push({ start, length: path.length, path, line: 1, column: 1 });
    }
  }
  for (const match of text.matchAll(windowsSourcePath)) {
    addWindowsSourceLink(match.index!, match);
  }
  if (includeSourcePaths) {
    const sourcePaths = /(?<![\p{L}\p{N}_@./\\:-])([/\\]*(?:[\p{L}\p{N}_@.-]+[/\\])*[\p{L}\p{N}_@.-]*\.[\p{L}\p{N}_-]+):(\d+)(?::(\d+))?(?![\p{L}\p{N}_:])/gu;
    for (const match of text.matchAll(sourcePaths)) {
      const start = match.index!;
      const length = match[0].length;
      if (overlapsUrl(start, length) || overlapsFile(start, length)) continue;
      links.push({ start, length, path: match[1], line: Number(match[2]), column: Number(match[3] ?? 1), source: true });
    }
  }
  for (const match of text.matchAll(plainPaths)) {
    if (match[1] !== undefined || match[2] !== undefined || match[3] !== undefined) continue;
    const path = match[0].replace(/[.,;；:]+$/, '');
    if (!/^(?:file:\/\/\/|\/)?[A-Za-z]:[/\\]/.test(path)) continue;
    const start = match.index!;
    if (overlapsUrl(start, path.length)) continue;
    if (overlapsFile(start, path.length)) continue;
    // 无效的源码位置不应转换为普通文件链接。
    if (/[:(]\d/.test(path)) continue;
    const suffix = text.slice(start + path.length).match(ambiguousPathSuffix)?.[0].replace(/\.+$/, '');
    const alternatePath = suffix && suffix.length > 1 ? path + suffix : undefined;
    links.push({ start, length: path.length, path, line: 1, column: 1, ...(alternatePath && { alternatePath }) });
  }
  return links.filter(link => Number.isSafeInteger(link.line) && link.line > 0
    && Number.isSafeInteger(link.column) && link.column > 0).sort((a, b) => a.start - b.start);
}

export function resolveTerminalPath(path: string, cwd: string | null): string {
  if (path.startsWith("file://")) {
    path = decodeURIComponent(new URL(path).pathname).replace(/^\/([A-Za-z]:)/, "$1");
  }
  path = path.replace(/^\/([A-Za-z]:[/\\])/, "$1");
  const absolute = /^(?:[A-Za-z]:[/\\]|[/\\])/.test(path);
  if (!absolute && !cwd) throw new Error("无法解析相对路径：终端没有工作目录");
  const full = (absolute ? path : `${cwd}/${path}`).replace(/\\/g, "/");
  const parts: string[] = [];
  for (const part of full.split("/")) {
    if (part === ".") continue;
    if (part === ".." && parts.length && parts[parts.length - 1] !== "") parts.pop();
    else if (part !== "..") parts.push(part);
  }
  return parts.join("/");
}

export async function resolveLocalTerminalLink(
  link: Pick<TerminalFileLink, 'path' | 'alternatePath'>, cwd: string | null,
  isDirectory: (path: string) => Promise<boolean>,
): Promise<string> {
  if (link.alternatePath) {
    try {
      const alternate = resolveTerminalPath(link.alternatePath, cwd);
      // 文件和目录都能完成查询，无法读取的路径会报错。
      await isDirectory(alternate);
      return alternate;
    } catch {
      // 完整候选不可用时，尝试打开正文边界前的路径。
    }
  }
  return resolveTerminalPath(link.path, cwd);
}
