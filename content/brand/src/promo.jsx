import React from "react";
import {
  AbsoluteFill,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
const C = {
  blue: "#4285F4",
  red: "#EA4335",
  yellow: "#FBBC04",
  green: "#34A853",
  ink: "#202124",
  muted: "#5F6368",
  paper: "#F8F9FA",
};
const features = [
  [
    "01",
    "代码，尽在掌控",
    "编辑器 · 文件管理 · 终端",
    "Compose with clarity",
    C.blue,
  ],
  [
    "02",
    "一个工作台，多种创作",
    "浏览器 · 音乐 · 视频",
    "Make room for every idea",
    C.red,
  ],
  [
    "03",
    "本地优先，专注流畅",
    "语音识别 · 桌面集成",
    "Your tools, in one place",
    C.green,
  ],
];
function Wordmark() {
  return (
    <div
      style={{
        fontSize: 27,
        fontWeight: 650,
        letterSpacing: -1.2,
        color: C.ink,
      }}
    >
      {" "}
      <span style={{ color: C.blue }}>N</span>exusDesk
    </div>
  );
}
function Window({ frame }) {
  return (
    <div
      style={{
        width: 790,
        height: 470,
        background: "#fff",
        borderRadius: 22,
        boxShadow: "0 28px 90px #20212424",
        overflow: "hidden",
        border: "1px solid #e8eaed",
        transform: `translateY(${interpolate(frame, [0, 90], [45, 0], { extrapolateRight: "clamp" })}px)`,
      }}
    >
      <div
        style={{
          height: 46,
          background: "#f8f9fa",
          borderBottom: "1px solid #e8eaed",
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "0 18px",
        }}
      >
        {[C.red, C.yellow, C.green].map((x) => (
          <i
            key={x}
            style={{ width: 9, height: 9, borderRadius: 9, background: x }}
          />
        ))}
        <span style={{ marginLeft: 14, color: "#5f6368", fontSize: 13 }}>
          NexusDesk — 工作台
        </span>
      </div>
      <div style={{ display: "flex", height: "calc(100% - 46px)" }}>
        <div
          style={{
            width: 58,
            background: "#f8f9fa",
            borderRight: "1px solid #eee",
            padding: 18,
            color: C.blue,
            fontSize: 20,
          }}
        >
          ▣<br />
          <br />⌕<br />
          <br />♫<br />
          <br />▤
        </div>
        <div
          style={{
            width: 190,
            padding: 18,
            borderRight: "1px solid #eee",
            fontSize: 13,
            color: C.muted,
            lineHeight: 2.2,
          }}
        >
          工作区
          <br />⌄ 项目文件
          <br />　 src
          <br />
          　　App.jsx
          <br />
          　　App.css
          <br />　 package.json
          <br />　 README.md
        </div>
        <div
          style={{
            padding: 25,
            flex: 1,
            fontFamily: "monospace",
            fontSize: 14,
            lineHeight: 2,
            color: C.muted,
          }}
        >
          <b style={{ color: C.ink }}>App.jsx</b>
          <br />
          <span style={{ color: C.blue }}>import</span> React{" "}
          <span style={{ color: C.blue }}>from</span> 'react';
          <br />
          <br />
          <span style={{ color: C.red }}>function</span> Workspace() {"{"}
          <br />　<span style={{ color: C.blue }}>return</span> (<br />
          　　&lt;Studio tools={["code", "media"]} /&gt;
          <br />
          　);
          <br />
          {"}"}
          <br />
          <br />
          <span style={{ color: C.green }}>
            // Everything you need, together.
          </span>
        </div>
      </div>
    </div>
  );
}
export function Promo() {
  const f = useCurrentFrame(),
    { fps } = useVideoConfig();
  const scene = Math.floor(f / 150),
    p = (f % 150) / 150;
  const enter = spring({ frame: f % 150, fps, config: { damping: 18 } });
  return (
    <AbsoluteFill
      style={{
        background: C.paper,
        color: C.ink,
        fontFamily: "Arial, sans-serif",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          opacity: 0.45,
          backgroundImage: "radial-gradient(#dadce0 1px,transparent 1px)",
          backgroundSize: "28px 28px",
        }}
      />
      <div style={{ position: "absolute", top: 52, left: 86 }}>
        <Wordmark />
      </div>
      <div
        style={{
          position: "absolute",
          right: 88,
          top: 62,
          color: C.muted,
          fontSize: 14,
          letterSpacing: 2,
        }}
      >
        A DESKTOP WORKSPACE, REIMAGINED
      </div>
      {scene < 3 ? (
        <>
          <div
            style={{
              position: "absolute",
              left: 110,
              top: 260,
              width: 670,
              opacity: enter,
              transform: `translateY(${(1 - enter) * 32}px)`,
            }}
          >
            <div
              style={{
                fontSize: 15,
                fontWeight: 700,
                color: features[scene][4],
                letterSpacing: 2,
                marginBottom: 26,
              }}
            >
              {features[scene][2].toUpperCase()}
            </div>
            <div
              style={{
                fontSize: 67,
                fontWeight: 650,
                letterSpacing: -3,
                lineHeight: 1.12,
              }}
            >
              {features[scene][1]}
            </div>
            <div style={{ fontSize: 21, color: C.muted, marginTop: 24 }}>
              {features[scene][3]}
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 40 }}>
              {[C.blue, C.red, C.yellow, C.green].map((c, i) => (
                <div
                  key={c}
                  style={{
                    height: 5,
                    width: interpolate(p, [0, 0.5, 1], [30, 58, 30]),
                    borderRadius: 8,
                    background: c,
                  }}
                />
              ))}
            </div>
          </div>
          <div
            style={{
              position: "absolute",
              right: 90,
              top: 290,
              transform: `scale(${0.9 + enter * 0.1})`,
            }}
          >
            <Window frame={f % 150} />
          </div>
        </>
      ) : (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <div style={{ fontSize: 78, fontWeight: 650, letterSpacing: -4 }}>
            Make space to <span style={{ color: C.blue }}>make</span>.
          </div>
          <div style={{ fontSize: 25, color: C.muted, marginTop: 25 }}>
            NexusDesk · 让灵感与工具，在同一处相遇
          </div>
          <div
            style={{
              marginTop: 55,
              display: "flex",
              alignItems: "center",
              gap: 14,
            }}
          >
            <Wordmark />
            <span style={{ color: "#dadce0" }}>·</span>
            <span style={{ color: C.muted }}>你的创作工作台</span>
          </div>
        </div>
      )}
      <div
        style={{
          position: "absolute",
          bottom: 44,
          left: 88,
          right: 88,
          height: 1,
          background: "#dadce0",
        }}
      />
      <div
        style={{
          position: "absolute",
          bottom: 20,
          left: 88,
          fontSize: 12,
          color: "#80868b",
        }}
      >
        NEXUSDESK / BUILT FOR YOUR FLOW
      </div>
      <div
        style={{
          position: "absolute",
          bottom: 20,
          right: 88,
          fontSize: 12,
          color: "#80868b",
        }}
      >
        0{Math.min(scene + 1, 4)} — 04
      </div>
    </AbsoluteFill>
  );
}
