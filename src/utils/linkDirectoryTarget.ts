const directoryTargets = new WeakMap<HTMLElement, () => void>();

export function registerLinkDirectoryTarget(element: HTMLElement, open: () => void) {
  directoryTargets.set(element, open);
}

export function createLinkDirectoryHover() {
  let hovered: HTMLElement | null = null;
  let hoveredId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let x = 0;
  let y = 0;

  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
    hovered?.classList.remove("cm-link-directory-target");
    hovered = null;
    hoveredId = undefined;
  };

  return {
    clear,
    update(element: Element | null, clientX: number, clientY: number) {
      x = clientX;
      y = clientY;
      const row = element?.closest<HTMLElement>("[data-link-directory]") ?? null;
      if (row === hovered && row?.dataset.linkDirectory === hoveredId) return;
      clear();
      if (!row || !directoryTargets.has(row)) return;
      hovered = row;
      hoveredId = row.dataset.linkDirectory;
      const id = hoveredId;
      row.classList.add("cm-link-directory-target");
      timer = setTimeout(() => {
        timer = undefined;
        // 虚拟树可能复用行，滚动或切换节点后不能展开旧目标。
        if (!row.isConnected || row.dataset.linkDirectory !== id
          || document.elementFromPoint(x, y)?.closest("[data-link-directory]") !== row) {
          clear();
          return;
        }
        directoryTargets.get(row)?.();
      }, 500);
    },
  };
}
