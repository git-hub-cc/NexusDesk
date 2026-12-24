import { useRef, useState, type CSSProperties, type SetStateAction } from "react";

export function useEditorSplit({ position, onChange, label, className = "" }: {
  position: number;
  onChange: (value: SetStateAction<number>) => void;
  label: string;
  className?: string;
}) {
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const [resizing, setResizing] = useState(false);
  const width = Math.max(20, Math.min(80, Number.isFinite(position) ? position : 50));
  const containerStyle: CSSProperties | undefined = resizing ? { cursor: "ew-resize", userSelect: "none" } : undefined;
  const sourceStyle: CSSProperties = { width: `calc((100% - 4px) * ${width / 100})` };
  const splitHandle = <div
    role="separator" aria-label={label} aria-orientation="vertical"
    aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(width)}
    tabIndex={0} title="拖动调整宽度，双击恢复均分"
    className={`ide-resize-handle ide-resize-handle-x ${className}`.trim()}
    onPointerDown={event => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      setResizing(true);
    }}
    onPointerMove={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const bounds = splitContainerRef.current?.getBoundingClientRect();
      if (!bounds || bounds.width <= 4) return;
      onChange(Math.max(20, Math.min(80, (event.clientX - bounds.left - 2) / (bounds.width - 4) * 100)));
    }}
    onPointerUp={event => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      setResizing(false);
    }}
    onPointerCancel={() => setResizing(false)}
    onLostPointerCapture={() => setResizing(false)}
    onDoubleClick={() => onChange(50)}
    onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      onChange(current => event.key === "Home" ? 20 : event.key === "End" ? 80
        : Math.max(20, Math.min(80, current + (event.key === "ArrowLeft" ? -2 : 2))));
    }}
  />;
  return { splitContainerRef, containerStyle, sourceStyle, splitHandle, width };
}
