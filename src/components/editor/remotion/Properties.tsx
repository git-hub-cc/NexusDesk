import type { Clip, Info } from "./timeline";

export function Properties({
  clip,
  info,
  audio,
  change,
  close,
  pinned,
  pin,
}: {
  clip: Clip;
  info: Info;
  audio: boolean;
  change: (patch: Partial<Clip>) => void;
  close: () => void;
  pinned: boolean;
  pin: () => void;
}) {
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
    <aside className="rm-panel absolute right-2 top-2 bottom-2 overflow-auto p-2">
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
          onChange={(e) => change({ name: e.target.value })}
        />
      </label>
      {clip.text !== undefined && (
        <>
          <label>
            文案
            <input className="ide-control" value={clip.text} onChange={(e) => change({ text: e.target.value })} />
          </label>
          <label>
            字体
            <input className="ide-control" value={clip.font ?? ""} onChange={(e) => change({ font: e.target.value })} />
          </label>
          <label>
            颜色
            <input type="color" value={clip.color ?? "#ffffff"} onChange={(e) => change({ color: e.target.value })} />
          </label>
        </>
      )}
      {fields.map(([key, title, fallback, min, max, step]) => {
        const value = Number(clip[key] ?? fallback);
        return (
          <label key={key}>
            {title}
            <input
              key={value}
              className="ide-control"
              type="number"
              defaultValue={value}
              min={min}
              max={max}
              step={step}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              onBlur={(e) => {
                const next = e.target.valueAsNumber;
                if (!Number.isFinite(next) || next < min || next > max || (step === 1 && !Number.isInteger(next))) {
                  e.target.value = String(value);
                } else if (next !== value)
                  change(
                    key === "rate"
                      ? { rate: next, length: Math.max(1, Math.round((clip.length * value) / next)) }
                      : { [key]: next },
                  );
              }}
            />
          </label>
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
                  change({
                    props: {
                      ...clip.props,
                      [key]:
                        typeof value === "boolean"
                          ? e.target.checked
                          : typeof value === "number"
                            ? Number(e.target.value)
                            : e.target.value,
                    },
                  })
                }
              />
            </label>
          );
        })}
    </aside>
  );
}
