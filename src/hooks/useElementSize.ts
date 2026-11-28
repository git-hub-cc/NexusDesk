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
  const observer = useRef<ResizeObserver | null>(null);
  const frame = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (!ref) return;

    observer.current = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || frame.current !== null) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        const { width, height } = entry.contentRect;
        // 隐藏的侧栏会报告零尺寸，保持其树组件挂载，
        // 以便分区切换后保留展开、选中和滚动状态。
        if (width <= 0 || height <= 0) return;
        setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
      });
    });

    observer.current.observe(ref);

    return () => {
      if (observer.current) {
        observer.current.disconnect();
      }
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [ref]);

  return [setRef, size];
}
