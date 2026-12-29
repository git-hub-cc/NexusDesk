import type { Clip, Info } from "./timeline";
import { useState } from "react";

const sliderLimits: Partial<Record<keyof Clip, number>> = {
  scale: 4,
  opacity: 1,
  volume: 1,
  fontSize: 300,
  rotation: 180,
};

export function Properties({
  clip,
  info,
  audio,
  change,
  finish,
  close,
  pinned,
  pin,
}: {
  clip: Clip;
  info: Info;
  audio: boolean;
  change: (patch: Partial<Clip>, live?: boolean) => void;
  finish: (cancel?: boolean) => void;
  close: () => void;
  pinned: boolean;
  pin: () => void;
}) {
  const [typing, setTyping] = useState<{ key: string; text: string }>();
  const fields: [keyof Clip, string, number, number, number, number][] = [
    ["from", "开始帧", 0, 0, 1e7, 1],
    ["length", "时长（帧）", 1, 1, 1e7, 1],
  ];
  if (clip.text !== undefined) fields.push(["fontSize", "字号", 64, 1, 2000, 1]);
  else if (!clip.image) fields.push(["trim", "素材入点", 0, 0, 1e7, 1]);
  if (!audio)
    fields.push(
      ["x", "X", 0, -1e5, 1e5, 1],
      ["y", "Y", 0, -1e5, 1e5, 1],
      ["scale", "缩放", 1, 0.01, 100, 0.01],
      ["rotation", "旋转 (°)", 0, -180, 180, 1],
      ["opacity", "透明度", 1, 0, 1, 0.01],
    );
  if (clip.asset && !clip.image)
    fields.push(
      ["rate", "倍速", 1, 0.25, 4, 0.05],
      ["volume", "音量", 1, 0, 1, 0.01],
      ["fadeIn", "淡入帧", 0, 0, clip.length, 1],
      ["fadeOut", "淡出帧", 0, 0, clip.length, 1],
    );
  return (
    <aside
      className="rm-panel absolute right-2 top-2 bottom-2 overflow-auto p-2"
      onBlur={() => {
        setTyping(undefined);
        finish();
      }}
      onKeyDown={(e) => {
        if (!(e.target instanceof HTMLInputElement)) return;
        if (e.key === "Escape") {
          finish(true);
          e.target.blur();
        } else if (e.key === "Enter") e.target.blur();
      }}
    >
      <div className="flex items-center justify-between">
        <strong>片段属性</strong>
        <button aria-pressed={pinned} onClick={pin}>
          固定
        </button>
        <button onClick={close}>关闭</button>
      </div>
      <label>
        名称
        <input
          className="ide-control"
          value={clip.name ?? clip.source ?? clip.asset ?? "文字"}
          onChange={(e) => change({ name: e.target.value }, true)}
        />
      </label>
      {clip.text !== undefined && (
        <>
          <label>
            文案
            <input className="ide-control" value={clip.text} onChange={(e) => change({ text: e.target.value }, true)} />
          </label>
          <label>
            字体
            <input
              className="ide-control"
              value={clip.font ?? ""}
              onChange={(e) => change({ font: e.target.value }, true)}
            />
          </label>
          <label>
            颜色
            <input type="color" value={clip.color ?? "#ffffff"} onChange={(e) => change({ color: e.target.value })} />
          </label>
        </>
      )}
      {fields.map(([key, title, fallback, min, max, step]) => {
        const value = Number(clip[key] ?? fallback);
        const sliderMax = sliderLimits[key];
        return (
          <div key={key}>
            <label>
              {title}
              <input
                className="ide-control"
                type="number"
                value={typing?.key === key ? typing.text : value}
                min={min}
                max={max}
                step={step}
                onChange={(e) => {
                  setTyping({ key, text: e.target.value });
                  const next = e.target.valueAsNumber;
                  if (
                    Number.isFinite(next) &&
                    next >= min &&
                    next <= max &&
                    (step !== 1 || Number.isInteger(next)) &&
                    next !== value
                  )
                    change(
                      key === "rate"
                        ? { rate: next, length: Math.max(1, Math.round((clip.length * value) / next)) }
                        : { [key]: next },
                      true,
                    );
                }}
              />
            </label>
            {sliderMax && (
              <input
                type="range"
                className="w-full"
                aria-label={title + "滑块"}
                min={min}
                max={sliderMax}
                step={step}
                value={value}
                onChange={(e) => change({ [key]: e.target.valueAsNumber }, true)}
                onPointerUp={() => finish()}
                onPointerCancel={() => finish(true)}
                onKeyUp={() => finish()}
              />
            )}
          </div>
        );
      })}
      {clip.source &&
        Object.entries(info.props ?? {}).map(([key, fallback]) => {
          const value = clip.props?.[key] ?? fallback;
          return (
            <label key={key}>
              {key}
              <input
                className="ide-control"
                type={typeof value === "boolean" ? "checkbox" : typeof value === "number" ? "number" : "text"}
                checked={value === true}
                value={String(value)}
                onChange={(e) =>
                  change(
                    {
                      props: {
                        ...clip.props,
                        [key]:
                          typeof value === "boolean"
                            ? e.target.checked
                            : typeof value === "number"
                              ? Number(e.target.value)
                              : e.target.value,
                      },
                    },
                    typeof value !== "boolean",
                  )
                }
              />
            </label>
          );
        })}
    </aside>
  );
}
