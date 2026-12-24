import { canPreview, canReadAsText } from "../../../utils/assets";
import { openWorkspaceFile } from "../../workspace/utils/workspaceFile";
import { normalizePath } from "../../../utils/paths";
import { openPath } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";

export function resolveMarkdownFileLink(note: string, href: string) {
  const base = normalizePath(note).split("/").map(part => encodeURIComponent(part).replace(/%3A/gi, ":")).join("/");
  const uncBase = base.startsWith("//");
  const driveBase = /^[a-z]:\//i.test(base);
  const baseUrl = driveBase ? `file:///${base}` : `file:${uncBase ? "" : "//"}${base}`;
  let destination = href.replace(/\\/g, "/");
  if (driveBase || uncBase) {
    destination = destination
      .replace(/^([a-z])(?::|%3a)(?=\/)/i, "file:///$1:")
      .replace(/^%2f%2f/i, "file://");
  }
  const target = new URL(destination, baseUrl);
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
