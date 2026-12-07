import { Minus } from "lucide-react";
import { useLayoutStore } from "@/stores/layoutStore";

const panels = {
  left: { visibility: "leftSidebarVisible", label: "最小化左侧面板" },
  right: { visibility: "rightSidebarVisible", label: "最小化右侧面板" },
  bottom: { visibility: "bottomPanelVisible", label: "最小化底部面板" },
} as const;

export function PanelMinimizeButton({ panel, className = "" }: { panel: keyof typeof panels; className?: string }) {
  const { visibility, label } = panels[panel];
  return <button type="button" title={label} aria-label={label}
    onClick={() => useLayoutStore.setState({ [visibility]: false })}
    className={`pointer-events-none opacity-0 group-hover/panel:pointer-events-auto group-hover/panel:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 ml-auto flex h-6 w-6 items-center justify-center shrink-0 rounded-sm text-ide-text-secondary hover:bg-ide-hover hover:text-ide-text-on-accent active:bg-ide-selection-inactive ${className}`}><Minus size={14} /></button>;
}
