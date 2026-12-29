import type { Clip, TextLayer, TextStyle } from "./timeline";
import { useState } from "react";

export function Properties({
  clip,
  layers,
  layer,
  choose,
  updateLayer,
  dockLeft,
  finish,
  close,
  pinned,
  pin,
}: {
  clip: Clip;
  layers: TextLayer[];
  layer?: TextLayer;
  choose: (id: string) => void;
  updateLayer: (patch?: Partial<TextStyle>, live?: boolean) => void;
  dockLeft: boolean;
  finish: (cancel?: boolean) => void;
  close: () => void;
  pinned: boolean;
  pin: () => void;
}) {
  const [typing, setTyping] = useState<{ key: string; text: string }>();
  const current = layer && { ...layer, ...clip.overrides?.[layer.id] };
  return (
    <aside
      className={"rm-panel absolute top-2 bottom-2 overflow-auto p-2 " + (dockLeft ? "left-2" : "right-2")}
      onBlur={() => {
        setTyping(undefined);
        finish();
      }}
      onKeyDown={(e) => {
        if (
          e.nativeEvent.isComposing ||
          !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
        )
          return;
        if (e.key === "Escape") {
          finish(true);
          e.target.blur();
        } else if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.target.blur();
      }}
    >
      <div className="flex items-center justify-between">
        <strong>片段属性</strong>
        <button aria-pressed={pinned} onClick={pin}>
          固定
        </button>
        <button onClick={close}>关闭</button>
      </div>
      {layers.length === 0 ? <p>当前片段没有文字图层</p> : (
        <fieldset>
          <label>
            文字图层
            <select className="ide-control" value={layer?.id ?? ""} onChange={(e) => choose(e.target.value)}>
              <option value="">选择文字</option>
              {layers.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          {current && (
            <>
              <label>
                文案
                <textarea
                  className="ide-control"
                  rows={3}
                  value={current.text}
                  onChange={(e) => updateLayer({ text: e.target.value }, true)}
                />
              </label>
              {(["fontSize", "fontWeight"] as const).map((key) => (
                <label key={key}>
                  {key === "fontSize" ? "字号" : "字重"}
                  <input
                    type="number"
                    className="ide-control"
                    min={1}
                    max={key === "fontSize" ? 2000 : 1000}
                    value={typing?.key === key ? typing.text : current[key]}
                    onChange={(e) => {
                      setTyping({ key, text: e.target.value });
                      if (e.target.validity.valid && Number.isInteger(e.target.valueAsNumber))
                        updateLayer({ [key]: e.target.valueAsNumber }, true);
                    }}
                  />
                </label>
              ))}
              <label>
                颜色
                <input type="color" value={current.color} onChange={(e) => updateLayer({ color: e.target.value })} />
              </label>
              {(["x", "y"] as const).map((key) => (
                <label key={key}>
                  文字 {key.toUpperCase()} 偏移
                  <input
                    type="number"
                    className="ide-control"
                    step="any"
                    value={typing?.key === key ? typing.text : (current[key] ?? 0)}
                    onChange={(e) => {
                      setTyping({ key, text: e.target.value });
                      if (Number.isFinite(e.target.valueAsNumber)) updateLayer({ [key]: e.target.valueAsNumber }, true);
                    }}
                  />
                </label>
              ))}
              <button onClick={() => updateLayer({ x: 0, y: 0 })}>重置位置</button>
              <button disabled={!clip.overrides?.[current.id]} onClick={() => updateLayer()}>
                恢复图层默认值
              </button>
            </>
          )}
        </fieldset>
      )}
    </aside>
  );
}
