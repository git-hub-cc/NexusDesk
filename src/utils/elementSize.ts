export function observeElementSize(
  element: HTMLElement,
  onSize: (size: { width: number; height: number }) => void,
  { box = "content", measureImmediately = false }: {
    box?: "content" | "client";
    measureImmediately?: boolean;
  } = {},
): () => void {
  const observer = new ResizeObserver(entries => {
    const entry = entries[0];
    if (!entry) return;
    onSize(box === "client"
      ? { width: element.clientWidth, height: element.clientHeight }
      : { width: entry.contentRect.width, height: entry.contentRect.height });
  });
  observer.observe(element);
  if (measureImmediately) {
    onSize({ width: element.clientWidth, height: element.clientHeight });
  }
  return () => observer.disconnect();
}
