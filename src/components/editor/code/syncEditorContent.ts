import { diff } from "@codemirror/merge";
import { Annotation, EditorSelection, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export const visualDraft = Annotation.define<boolean>();

export function syncEditorContent(view: EditorView, value: string, syncing: { current: boolean }, reload = false) {
  const { state } = view;
  const content = state.toText(value);
  if (state.doc.eq(content)) return;

  const edits = diff(state.doc.toString(), content.toString(), { scanLimit: 500, timeout: 30 });
  const changes = state.changes(edits.map(({ fromA, toA, fromB, toB }) => ({
    from: fromA, to: toA, insert: content.slice(fromB, toB),
  })));
  const replaceAll = edits.length === 1 && edits[0].fromA === 0 && edits[0].toA === state.doc.length;
  const snapshot = view.scrollSnapshot();
  const selection = reload || replaceAll
    ? EditorSelection.create(state.selection.ranges.map(range => EditorSelection.range(
      Math.min(range.anchor, content.length), Math.min(range.head, content.length),
    )), state.selection.mainIndex)
    : state.selection.map(changes);

  syncing.current = true;
  try {
    view.dispatch({
      changes, selection,
      effects: reload || replaceAll ? snapshot : snapshot.map(changes),
      annotations: Transaction.addToHistory.of(false),
    });
  } finally {
    syncing.current = false;
  }
  if (state.selection.main.head > 0 && view.state.selection.main.head === 0) {
    console.warn("编辑器同步后光标移至文首", {
      source: reload ? "reload" : "workspace", before: state.selection.main.head, after: 0,
      oldLength: state.doc.length, newLength: content.length, changes: edits.length,
    });
  }
}
