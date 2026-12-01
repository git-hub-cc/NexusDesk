import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import { useWorkspaceStore } from "@/stores/workspaceStore";

type Link = { from: number; to: number; url: string };
const setHoveredLink = StateEffect.define<Link | null>();
const hoveredLink = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    if (transaction.docChanged) return Decoration.none;
    for (const effect of transaction.effects) {
      if (effect.is(setHoveredLink)) {
        const link = effect.value;
        return link ? Decoration.set([Decoration.mark({
          class: "cm-source-http-link",
          attributes: { title: "Ctrl + 点击在内置浏览器打开" },
        }).range(link.from, link.to)]) : Decoration.none;
      }
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field),
});

function linkAt(view: EditorView, event: { clientX: number; clientY: number }): Link | null {
  const target = document.elementFromPoint(event.clientX, event.clientY);
  if (!target || !view.contentDOM.contains(target)) return null;
  const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (position === null) return null;
  const line = view.state.doc.lineAt(position);
  for (const match of line.text.matchAll(/https?:\/\/[^\s<>"'`\[\])]+/gi)) {
    const url = match[0].replace(/[.,;:!?，。；：！？、]+$/, "");
    const from = line.from + match.index;
    const to = from + url.length;
    if (position < from || position >= to) continue;
    try { return { from, to, url: new URL(url).href }; } catch { return null; }
  }
  return null;
}

export function markdownSourceLinks(enabled: () => boolean, pane: "left" | "right", onError: (message: string) => void) {
  return [hoveredLink, EditorView.baseTheme({
    ".cm-source-http-link": { textDecoration: "underline", cursor: "pointer" },
  }), ViewPlugin.define(view => {
    let pointer: { clientX: number; clientY: number } | null = null;
    const clear = () => view.dispatch({ effects: setHoveredLink.of(null) });
    const refresh = (ctrl: boolean) => {
      view.dispatch({ effects: setHoveredLink.of(ctrl && pointer && enabled() ? linkAt(view, pointer) : null) });
    };
    const move = (event: MouseEvent) => { pointer = event; refresh(event.ctrlKey); };
    const leave = () => { pointer = null; clear(); };
    const key = (event: KeyboardEvent) => refresh(event.ctrlKey);
    const down = (event: MouseEvent) => {
      if (!enabled() || !event.ctrlKey || event.button !== 0 || !linkAt(view, event)) return;
      event.preventDefault();
    };
    const click = (event: MouseEvent) => {
      if (!enabled() || !event.ctrlKey || event.button !== 0) return;
      const link = linkAt(view, event);
      if (!link) return;
      event.preventDefault();
      event.stopPropagation();
      try {
        const state = useWorkspaceStore.getState();
        const id = `browser:${crypto.randomUUID()}`;
        state.openTab({ id, path: id, title: new URL(link.url).hostname,
          browser: { root: state.rootPath ?? "", url: link.url } }, { pane });
      } catch (error) { onError(`打开链接失败：${String(error)}`); }
    };
    view.contentDOM.addEventListener("mousemove", move);
    view.contentDOM.addEventListener("mouseleave", leave);
    view.contentDOM.addEventListener("mousedown", down, true);
    view.contentDOM.addEventListener("click", click, true);
    view.scrollDOM.addEventListener("scroll", leave);
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", key);
    window.addEventListener("blur", leave);
    return { destroy() {
      view.contentDOM.removeEventListener("mousemove", move);
      view.contentDOM.removeEventListener("mouseleave", leave);
      view.contentDOM.removeEventListener("mousedown", down, true);
      view.contentDOM.removeEventListener("click", click, true);
      view.scrollDOM.removeEventListener("scroll", leave);
      window.removeEventListener("keydown", key);
      window.removeEventListener("keyup", key);
      window.removeEventListener("blur", leave);
    } };
  })];
}
