import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

export function useWindowDrag(excludeButtons = false) {
  const cleanup = useRef<(() => void) | null>(null);
  const dragged = useRef(false);

  useEffect(() => () => cleanup.current?.(), []);

  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (document.querySelector('[data-mirror-fullscreen="true"]')) return;
      if (event.button !== 0 || !event.isPrimary) return;
      cleanup.current?.();
      dragged.current = false;
      if (excludeButtons && (event.target as Element).closest("button")) return;
      const { clientX, clientY, pointerId } = event;
      const stop = () => {
        document.removeEventListener("pointermove", move, true);
        document.removeEventListener("pointerup", stop, true);
        document.removeEventListener("pointercancel", stop, true);
        window.removeEventListener("blur", stop);
      };
      const move = (next: globalThis.PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        if (document.querySelector('[data-mirror-fullscreen="true"]')) { stop(); return; }
        if (next.buttons !== 1) { stop(); return; }
        if (Math.hypot(next.clientX - clientX, next.clientY - clientY) < 5) return;
        // 超过阈值才拖动窗口，保留按钮单击并阻止拖动后的误点击。
        dragged.current = true;
        stop();
        const host = getCurrentWindow();
        void host.isFullscreen().then(fullscreen => {
          if (fullscreen || document.querySelector('[data-mirror-fullscreen="true"]')) return;
          return host.startDragging();
        }).catch(console.error);
      };
      document.addEventListener("pointermove", move, true);
      document.addEventListener("pointerup", stop, true);
      document.addEventListener("pointercancel", stop, true);
      window.addEventListener("blur", stop);
      cleanup.current = stop;
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      if (!dragged.current || event.detail === 0) return;
      dragged.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
