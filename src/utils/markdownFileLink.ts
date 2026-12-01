import { canPreview, canReadAsText } from "./assets";
import { openWorkspaceFile } from "./workspaceFile";
import { openPath } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";

export function resolveMarkdownFileLink(note: string, href: string) {
  const base = note.replace(/\\/g, "/").split("/").map(part => encodeURIComponent(part).replace(/%3A/gi, ":")).join("/");
  const baseUrl = base.startsWith("//") ? `file:${base}`
    : /^[a-z]:\//i.test(base) ? `file:///${base}` : `file://${base}`;
  const target = new URL(href.replace(/\\/g, "/"), baseUrl);
  if (target.protocol !== "file:") throw new Error("不支持的文件链接协议");
  let path = decodeURIComponent(target.pathname);
  if (target.hostname) path = `//${target.hostname}${path}`;
  else if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
  let fragment = target.hash.slice(1);
  try { fragment = decodeURIComponent(fragment); } catch { /* 保留格式错误的锚点。 */ }
  return { path, fragment };
}

export async function openMarkdownFileLink(path: string, pane: "left" | "right") {
  if (!canReadAsText(path) && !canPreview(path)) {
    if (await invoke<boolean>("is_directory", { path })) throw new Error("链接目标是文件夹");
    await openPath(path);
    return false;
  }
  try {
    return await openWorkspaceFile(path, { pane });
  } catch (error) {
    // 只对内容检测确认的二进制文件降级，读取和权限错误仍交给界面提示。
    if (String(error) !== "二进制文件不支持文本编辑") throw error;
    await openPath(path);
    return false;
  }
}
