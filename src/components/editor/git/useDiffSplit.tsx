import type { CSSProperties } from "react";
import { useLayoutStore } from "@/stores/layoutStore";
import { useEditorSplit } from "../shared/useEditorSplit";

export function useDiffSplit() {
  const position = useLayoutStore(state => state.gitDiffSplitRatio);
  const setPosition = useLayoutStore(state => state.setGitDiffSplitRatio);
  const { splitContainerRef, containerStyle, splitHandle, width } = useEditorSplit({
    position,
    onChange: value => setPosition(typeof value === "function" ? value(useLayoutStore.getState().gitDiffSplitRatio) : value),
    label: "调整对比两侧宽度",
    className: "git-diff-resize-handle",
  });
  const splitStyle = {
    ...containerStyle,
    "--diff-left-width": `calc((100% - 4px) * ${width / 100} + 2px)`,
  } as CSSProperties;
  return { splitContainerRef, splitStyle, splitHandle };
}
