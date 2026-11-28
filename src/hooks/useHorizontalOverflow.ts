import { useLayoutEffect, useState } from "react";

export function useHorizontalOverflow(element: HTMLElement | null): boolean {
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    if (!element) return;
    const update = () => setOverflow(element.scrollWidth > element.clientWidth + 1);
    const observer = new ResizeObserver(update);
    observer.observe(element);
    if (element.parentElement) observer.observe(element.parentElement);
    const mutations = new MutationObserver(update);
    mutations.observe(element, { childList: true, subtree: true, characterData: true, attributes: true });
    update();
    return () => { observer.disconnect(); mutations.disconnect(); };
  }, [element]);
  return overflow;
}
