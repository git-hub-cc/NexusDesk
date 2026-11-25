import { Code, Eye, Columns2 } from "lucide-react";

export type EditorMode = "source" | "preview" | "split";

const modes = [
  { id: "source", label: "源码", icon: Code },
  { id: "preview", label: "预览", icon: Eye },
  { id: "split", label: "双栏", icon: Columns2 },
] as const;

export function EditorModeButtons({ mode, onChange, split = true }: {
  mode: EditorMode;
  onChange: (mode: EditorMode) => void;
  split?: boolean;
}) {
  return <>{modes.filter(item => split || item.id !== "split").map(({ id, label, icon: Icon }) => (
    <button key={id} type="button" title={label} aria-label={label}
      aria-pressed={mode === id} onClick={() => onChange(id)}>
      <Icon size={14} aria-hidden="true" />
    </button>
  ))}</>;
}
