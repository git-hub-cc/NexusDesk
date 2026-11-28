import { observeElementSize } from "@/utils/elementSize";
import { useState, useLayoutEffect, useRef } from "react";

interface Size {
  width: number;
  height: number;
}

export function useElementSize<T extends HTMLElement = HTMLDivElement>(): [
  (node: T | null) => void,
  Size
] {
  const [ref, setRef] = useState<T | null>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const frame = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (!ref) return;

    const disconnect = observeElementSize(ref, ({ width, height }) => {
      if (frame.current !== null) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        // 隐藏的侧栏会报告零尺寸，保持其树组件挂载，
        // 以便分区切换后保留展开、选中和滚动状态。
        if (width <= 0 || height <= 0) return;
        setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
      });
    });

    return () => {
      disconnect();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [ref]);

  return [setRef, size];
}
