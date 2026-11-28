import type { KeyboardEvent } from "react";

// 菜单键和 Shift+F10 与右键点击使用同一个 Radix 触发器。
export function openContextMenuFromKeyboard(event: KeyboardEvent<HTMLElement>, target = event.currentTarget) {
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
  event.preventDefault();
  event.stopPropagation();
  const rect = target.getBoundingClientRect();
  target.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: rect.left + 8,
    clientY: rect.top + rect.height / 2,
    button: 2,
  }));
}
