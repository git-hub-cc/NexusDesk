import { findNodeAtLocation, modify, parseTree, type JSONPath, type Edit } from "jsonc-parser";
import type { Project, Timeline } from "./timeline";

// 只替换变化的值，避免拖动片段时重排其他时间轴或格式化整个文件。
export function timelineEdits(text: string, project: Project, next: Timeline): Edit[] {
  const tree = parseTree(text);
  if (!tree) return [];
  const edits: Edit[] = [];
  function visit(path: JSONPath, before: unknown, after: unknown) {
    if (before === after) return;
    if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
      after.forEach((value, index) => visit([...path, index], before[index], value));
      return;
    }
    if (
      before &&
      after &&
      typeof before === "object" &&
      typeof after === "object" &&
      !Array.isArray(before) &&
      !Array.isArray(after)
    ) {
      const values = new Map(Object.entries(before));
      const entries = Object.entries(after).filter(([, value]) => value !== undefined);
      if (values.size === entries.length && entries.every(([key]) => values.has(key))) {
        for (const [key, value] of entries) visit([...path, key], values.get(key), value);
        return;
      }
    }
    const node = findNodeAtLocation(tree!, path);
    if (!node) return;
    const indent = text.slice(text.lastIndexOf("\n", node.offset) + 1, node.offset).match(/^\s*/)?.[0] ?? "";
    const unit = text.match(/\n([ \t]+)"/)?.[1] ?? "  ";
    const multiline = text.slice(node.offset, node.offset + node.length).includes("\n");
    const content = JSON.stringify(after, null, multiline ? unit : undefined).replaceAll("\n", "\n" + indent);
    edits.push({ offset: node.offset, length: node.length, content });
  }
  if (!project.timelines.length)
    return modify(text, ["timelines", 0], next, { formattingOptions: { insertSpaces: true, tabSize: 2 } });
  visit(["timelines", 0], project.timelines[0], next);
  return edits.sort((a, b) => a.offset - b.offset);
}
