import { useLayoutEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import Plyr from "plyr";
import "plyr/dist/plyr.css";
import plyrSprite from "../../../node_modules/plyr/dist/plyr.svg?url";
import type { Tab } from "@/stores/workspaceStore";
import { playRequestedMedia, type MediaPlaybackRequest } from "@/stores/mediaPlaybackRequest";

function AudioPlayer({ path, active, playbackRequest }: { path: string; active: boolean; playbackRequest?: MediaPlaybackRequest }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // Plyr 销毁时会替换媒体节点，每次初始化都在宿主中创建新节点。
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.preload = "metadata";
    host.replaceChildren(audio);
    const player = new Plyr(audio, {
      controls: ["play", "progress", "current-time", "duration", "mute", "volume"],
      invertTime: false,
      toggleInvert: false,
      iconUrl: plyrSprite,
      i18n: {
        play: "播放",
        pause: "暂停",
        seek: "播放进度",
        seekLabel: "{currentTime} / {duration}",
        currentTime: "当前时间",
        duration: "总时长",
        mute: "静音",
        unmute: "取消静音",
        volume: "音量",
      },
    });
    const ready = () => setStatus("ready");
    const failed = () => setStatus("error");
    audio.addEventListener("loadedmetadata", ready);
    audio.addEventListener("error", failed);
    try {
      audio.src = convertFileSrc(path);
    } catch {
      failed();
    }

    return () => {
      audio.removeEventListener("loadedmetadata", ready);
      audio.removeEventListener("error", failed);
      audio.pause();
      player.destroy();
      host.replaceChildren();
    };
  }, [path]);

  useLayoutEffect(() => {
    const audio = hostRef.current?.querySelector("audio");
    if (!active) audio?.pause();
    if (active) playRequestedMedia(audio, playbackRequest);
  }, [active, playbackRequest]);

  return (
    <>
      {status !== "ready" && <div className="asset-audio-status" role="status">
        {status === "loading" ? "音频加载中…" : "无法读取或解码此音频文件"}
      </div>}
      <div ref={hostRef} className="asset-audio-player" hidden={status !== "ready"} />
    </>
  );
}

export function AudioTabPreview({ tab, active, playbackRequest }: { tab: Tab; active: boolean; playbackRequest?: MediaPlaybackRequest }) {
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  if (!visited && !active) return null;

  return (
    <div className="absolute inset-0 flex flex-col bg-ide-bg select-none" hidden={!active}
      style={{ display: active ? undefined : "none" }}>
      <div className="workspace-toolbar markdown-toolbar flex justify-between gap-2 px-4 border-b border-ide-panel-border text-ui-sm/4 text-ide-text-secondary">
        <span className="truncate" title={tab.path}>{tab.path}</span>
        <span className="shrink-0">音频预览</span>
      </div>
      <div className="asset-audio-preview">
        <AudioPlayer key={tab.path} path={tab.path} active={active} playbackRequest={playbackRequest} />
      </div>
    </div>
  );
}
