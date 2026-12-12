const overlaySelector = '[role="dialog"], [role="alertdialog"], [role="menu"]:not([data-panel-menu]), [data-dnd-dragging="true"], [data-mirror-fullscreen="true"], .plyr--fullscreen-fallback';

export function browserVisibility(active: boolean, width: number, height: number) {
  const overlay = Array.from(document.querySelectorAll<HTMLElement>(overlaySelector)).find(element => {
    if (!element.getClientRects().length) return false;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.visibility === "collapse") return false;
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
      if (node.hidden || getComputedStyle(node).opacity === "0") return false;
    }
    return true;
  });
  // 使用原生子视图时，HTML WebView 的 document.hidden 仍可能为 true；
  // 宿主窗口最小化时本就会隐藏其子视图。
  const reason = !active ? "inactive-tab" : width <= 0 || height <= 0 ? "empty-bounds"
    : document.fullscreenElement || overlay?.classList?.contains("plyr--fullscreen-fallback") ? "document-fullscreen"
    : overlay ? `overlay:${overlay.getAttribute("role") ?? "drag"}` : "visible";
  return { visible: reason === "visible", reason, documentHidden: document.hidden };
}
