import menuStyles from "../native-menu.css?inline";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export async function openNativePopup(html: string, x: number, y: number, width: number, onAction: (id: string, value?: string) => void, onClose?: () => void) {
  const theme = getComputedStyle(document.documentElement);
  const variables = ["--ide-bg", "--ide-fg", "--ide-panel-bg", "--ide-panel-border", "--ide-accent", "--ide-accent-hover", "--ide-selection", "--ide-selection-inactive", "--ide-selection-subtle", "--ide-tab-bg", "--ide-tab-active-bg", "--ide-tab-hover", "--ide-text-primary", "--ide-text-secondary", "--ide-text-muted", "--ide-text-subtle", "--ide-link-muted", "--ide-text-on-accent", "--ide-surface", "--ide-surface-raised", "--ide-surface-active", "--ide-border", "--ide-border-subtle", "--ide-control-bg", "--ide-control-fg", "--ide-control-border", "--ide-control-placeholder", "--ide-link", "--ide-success", "--ide-warning", "--ide-danger", "--ide-info", "--ide-hover", "--ide-overlay", "--ide-tree-hover", "--ide-radius-xs", "--ide-radius-sm", "--ide-radius-md", "--ide-radius-lg", "--ide-radius-full", "--ide-font-ui-2xs", "--ide-font-ui-xs", "--ide-font-ui-sm", "--ide-font-ui-base", "--ide-font-ui-title", "--ide-font-ui-heading", "--ide-shadow-popover", "--ide-shadow-dialog"].map(name => `${name}:${theme.getPropertyValue(name)}`).join(";");
  const styles = `${menuStyles} :host,.native-menu{${variables};color-scheme:${theme.colorScheme}}`;
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-10000px;top:0;width:${width}px;visibility:hidden;pointer-events:none`;
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `<style>${styles}</style><div class="native-menu">${html}</div>`;
  document.body.append(host);
  const height = Math.ceil(shadow.querySelector(".native-menu")!.getBoundingClientRect().height);
  host.remove();
  html = `<style>${styles}</style><div class="native-menu" role="menu">${html}</div>`;
  const owner = getCurrentWindow();
  const request = crypto.randomUUID();
  const stop = await owner.listen<{ request: string; id: string; value?: string }>("native-menu-action", event => {
    if (event.payload.request !== request) return;
    if (event.payload.id !== "close") onAction(event.payload.id, event.payload.value);
  });
  const stopClose = await owner.listen<string>("native-menu-closed", event => {
    if (event.payload !== request) return;
    stop(); stopClose(); onClose?.();
  });
  try {
    const [scale, position] = await Promise.all([owner.scaleFactor(), owner.innerPosition()]);
    await invoke("native_menu_open", { request, html, height, x: position.x + x * scale, y: position.y + y * scale, width: width * scale });
  } catch (error) { stop(); stopClose(); onClose?.(); console.error("Native menu failed", error); }
}
