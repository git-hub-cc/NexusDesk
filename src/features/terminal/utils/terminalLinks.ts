import type { IBuffer, ILink } from '@xterm/xterm';

// 自动换行的缓冲行仍属于同一逻辑行，重排后也是如此。
function terminalBufferMatches<T extends { start: number; length: number }>(buffer: IBuffer, lineNumber: number, cols: number, recoverWindowsWrap: boolean, parse: (text: string) => T[], parseFilePaths = terminalFileLinks, includeSourcePaths = false) {
  // ConPTY 可通过 CR/LF 或光标定位重绘自动换行的行，导致
  // xterm 的 isWrapped 标志丢失；仅恢复横跨整行边界的 Windows 路径和网址片段，
  // 普通硬换行和缩进输出仍保持分离。
  const continues = (row: number): boolean => {
    const line = buffer.getLine(row);
    if (!line) return false;
    if (line.isWrapped) return true;
    if (!recoverWindowsWrap || row <= 0) return false;
    const next = line.translateToString(true);
    const fragment = next.match(/^[^\s"'<>|():]+/)?.[0];
    const position = includeSourcePaths && /^:\d/.test(next);
    if ((!fragment && !position) || /^[A-Za-z]:[/\\]/.test(next)) return false;
    const pathFragment = fragment && (/[\\/.]/.test(fragment) || fragment.length === cols);
    if (!pathFragment && !includeSourcePaths) return false;
    const nextHasPath = includeSourcePaths && parseFilePaths(next).some(link => link.start === 0);
    let prefix = '';
    for (let previous = row - 1; previous >= 0; previous--) {
      const before = buffer.getLine(previous);
      if (!before || !before.getCell(cols - 1)?.getChars()) break;
      prefix = before.translateToString(false, 0, cols) + prefix;
      const prefixLinks = parseFilePaths(prefix);
      const endsAtBoundary = (link: { start: number; length: number }) => link.start + link.length === prefix.length;
      if (includeSourcePaths) {
        if (!position && prefixLinks.some(link => link.source && endsAtBoundary(link))) return false;
        if (nextHasPath && (/[;；]$/.test(prefix) || parseFilePaths(prefix + ':1').some(link => link.source
            && link.start + link.length === prefix.length + 2))) return false;
        // 仅在完整源码位置跨越行边界时恢复 Codex 的重绘续行。
        if (parseFilePaths(prefix + next).some(link => link.source && link.start < prefix.length
            && link.start + link.length > prefix.length
            && (position || /[/\\]/.test(prefix.slice(link.start))))) return true;
      }
      if (pathFragment && (prefixLinks.some(endsAtBoundary) || terminalUrlLinks(prefix).some(endsAtBoundary))) return true;
      if (/\s/.test(before.getCell(0)?.getChars() ?? '')) break;
    }
    return false;
  };
  let first = lineNumber - 1;
  if (first < 0 || cols < 1 || !buffer.getLine(first)) return [];
  while (first > 0 && continues(first)) first--;
  let last = lineNumber - 1;
  while (last + 1 < buffer.length && continues(last + 1)) last++;
  let text = '';
  const starts: { x: number; y: number }[] = [];
  const ends: { x: number; y: number }[] = [];
  for (let row = first; row <= last; row++) {
    const line = buffer.getLine(row)!;
    // 仅续行需要读取完整宽度，最后一行的空白单元格
    // 属于缓冲区填充，并非输出或文件名的一部分。
    let endCol = cols;
    if (row === last) {
      while (endCol > 0 && !line.getCell(endCol - 1)?.getChars()) endCol--;
      const finalCell = line.getCell(endCol - 1);
      if (finalCell) endCol = Math.min(cols, endCol - 1 + finalCell.getWidth());
    }
    for (let col = 0; col < endCol; col++) {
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
    return [{ ...link, text: text.slice(link.start, link.start + link.length), range }];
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
}

const semicolonBeforePath = String.raw`[;；](?:[ \t]*(?:/?[A-Za-z]:[/\\]|file:///)|[ \t]+(?:[/\\]|[\w@.-]+[/\\]|[\w@.-]+\.[\w-]+:\d))`;
const windowsSourcePath = new RegExp(String.raw`(?<![\w/\\:])([A-Za-z]:[/\\](?:(?!${semicolonBeforePath})[^:"<>|\r\n])*?\.[\w]+)(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\)|:line (\d+))`, 'g');
const plainPaths = new RegExp(String.raw`"([^"\r\n]+)"|'([^'\r\n]+)'|(?:file:///|(?<![\w/\\:])[A-Za-z]:[/\\]|\\\\|\.{1,2}[/\\]|/)(?:(?!${semicolonBeforePath})[^\s"'<>|()])+|[\w@.-]+(?:[/\\][\w@.-]+)+|[\w@-]+\.[A-Za-z][\w]*`, 'g');

export function terminalFileLinks(text: string, includeSourcePaths = false): TerminalFileLink[] {
  const links: TerminalFileLink[] = [];
  const urls = terminalUrlLinks(text);
  const overlapsUrl = (start: number, length: number) => urls.some(url => start < url.start + url.length && start + length > url.start);
  const overlapsFile = (start: number, length: number) => links.some(link => start < link.start + link.length && start + length > link.start);
  const patterns = [
    /File "([A-Za-z]:[/\\][^"]+)", line (\d+)/g,
    windowsSourcePath,
  ];
  for (const [index, pattern] of patterns.entries()) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index!;
      const length = match[0].length;
      if (overlapsUrl(start, length) || overlapsFile(start, length)) continue;
      links.push({ start, length, path: match[1], ...(includeSourcePaths ? { source: true } : {}),
        line: Number(index === 0 ? match[2] : match[2] || match[4] || match[6]),
        column: Number(index === 0 ? 1 : match[3] || match[5] || 1) });
    }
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
    const path = match[1] ?? match[2] ?? match[0].replace(/[.,;；:]+$/, '');
    if (!/^(?:file:\/\/\/|\/)?[A-Za-z]:[/\\]/.test(path)) continue;
    const start = match.index! + (match[1] !== undefined || match[2] !== undefined ? 1 : 0);
    if (overlapsUrl(start, path.length)) continue;
    if (overlapsFile(start, path.length)) continue;
    // 无效的源码位置不应转换为普通文件链接。
    if (/[:(]\d/.test(path)) continue;
    links.push({ start, length: path.length, path, line: 1, column: 1 });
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
