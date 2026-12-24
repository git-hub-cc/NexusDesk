import React, { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useDroppable } from "@dnd-kit/core";
import { BrowserEditor } from "../browser/BrowserEditor";
import { MarkdownEditor, VideoTabPreview } from "../markdown/MarkdownEditor";
import { AudioTabPreview } from "../media/AudioTabPreview";
import { useMediaPlaybackRequest } from "@/stores/mediaPlaybackRequest";
import { ImageEditor } from "../media/ImageEditor";
import { HttpEditor } from "../http/HttpEditor";
import { DocumentPreview } from "../documents/DocumentPreview";
import { DatabaseEditor } from "../database/DatabaseEditor";
import { isAudio, isDatabase, isImage, isVideo, isPreviewDocument } from "@/utils/assets";
import { isNonLocalFilePath } from "@/utils/paths";
import { MIRROR_HOME, isFileConflict, resolveFileConflict, useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { confirmAction, showError } from "@/utils/dialogs";

function FileConflictNotice({ tab }: { tab: Tab }) {
  const [busy, setBusy] = useState(false);
  if (!isFileConflict(tab.saveError) || tab.revision || tab.diffReadOnly || tab.diffStaged) return null;
  const resolve = async (action: "compare" | "reload" | "overwrite") => {
    setBusy(true);
    try {
      if (action !== "compare" && !await confirmAction(action === "reload"
        ? "载入磁盘版本将丢弃当前未保存的编辑。请先查看差异并保留需要的内容。"
        : "将使用当前编辑内容覆盖磁盘版本。覆盖前会保留磁盘版本的本地历史。", {
        title: action === "reload" ? "载入磁盘版本" : "覆盖保存",
        confirmLabel: action === "reload" ? "载入磁盘版本" : "覆盖保存", cancelLabel: "取消",
      })) return;
      await resolveFileConflict(tab.path, action);
    } catch (error) { showError(String(error)); }
    finally { setBusy(false); }
  };
  return <div role="alert" className="flex shrink-0 flex-wrap items-center gap-3 border-b border-ide-panel-border bg-ide-warning/10 px-3 py-2 text-ui-sm/4 text-ide-status-yellow">
    <span className="flex-1">文件已被外部修改，自动保存已暂停。当前编辑内容已保留。</span>
    <button disabled={busy} className="disabled:opacity-40" onClick={() => void resolve("compare")}>查看差异</button>
    <button disabled={busy} className="disabled:opacity-40" onClick={() => void resolve("reload")}>载入磁盘版本</button>
    <button disabled={busy} className="disabled:opacity-40" onClick={() => void resolve("overwrite")}>覆盖保存</button>
  </div>;
}

interface EditorGroupPanelProps {
  groupId: string;
}

function TextTabPanel({ tab, pane, active }: { tab: Tab; pane: "left" | "right"; active: boolean }) {
  const visited = useRef(false);
  if (active) visited.current = true;
  if (!visited.current) return null;

  // 保留文档及其视口直到标签页关闭；保持其
  // 布局也可在光标位于其他位置时保留滚动偏移。
  return <div className="absolute inset-0 flex flex-col"
    // 保持非活动编辑器挂载以保留光标和撤销状态，但停止
    // 绘制它们，避免图预览透过活动标签页显示。
    style={{ display: active ? "flex" : "none", visibility: active ? "visible" : "hidden", pointerEvents: active ? "auto" : "none" }}
    aria-hidden={!active} inert={!active}>
    <FileConflictNotice tab={tab} />
    <div className="relative min-h-0 flex-1" inert={tab.formatChanging}>
      {tab.encodingError
        ? <div role="alert" className="p-4 text-ui-sm text-ide-text-muted">无法识别文件编码。请从底部状态栏选择编码重新打开。</div>
        : isDatabase(tab.path) && tab.diff === undefined && !tab.revision
        ? <DatabaseEditor key={tab.path} tab={tab} pane={pane} active={active} />
        : isPreviewDocument(tab.path) && tab.diff === undefined && !tab.revision
        ? <DocumentPreview path={tab.path} active={active} />
        : /\.(http|rest)$/i.test(tab.path) && tab.diff === undefined && !tab.revision
        ? <HttpEditor tab={tab} pane={pane} active={active} />
        : <MarkdownEditor tabId={tab.id} pane={pane} active={active} />}
    </div>
  </div>;
}

export const EditorGroupPanel: React.FC<EditorGroupPanelProps> = ({ groupId }) => {
  const pane = groupId === "right" ? "right" : "left";
  const setFocusedPane = useWorkspaceStore(state => state.setFocusedPane);
  const activeTabId = useWorkspaceStore(state => pane === "left" ? state.activeLeftTabId : state.activeRightTabId);
  const showAutoRefreshNotice = useWorkspaceStore(state => {
    const tab = (pane === "left" ? state.leftTabs : state.rightTabs).find(item => item.id === activeTabId);
    return !!tab && !tab.browser && !tab.reverseTree && !tab.revision && tab.diff === undefined && isNonLocalFilePath(tab.path);
  });
  const playbackRequest = useMediaPlaybackRequest(request =>
    request?.pane === pane && request.tabId === activeTabId ? request : undefined);
  const videoTabs = useWorkspaceStore(useShallow(state => (pane === "left" ? state.leftTabs : state.rightTabs).filter(tab => isVideo(tab.path) && tab.diff === undefined && !tab.revision)));
  const audioTabs = useWorkspaceStore(useShallow(state => (pane === "left" ? state.leftTabs : state.rightTabs).filter(tab => !tab.browser && isAudio(tab.path) && tab.diff === undefined && !tab.revision)));
  const imageTabs = useWorkspaceStore(useShallow(state => (pane === "left" ? state.leftTabs : state.rightTabs).filter(tab => isImage(tab.path) && !/\.svg$/i.test(tab.path) && tab.diff === undefined && !tab.revision)));
  const browserTabs = useWorkspaceStore(useShallow(state => (pane === "left" ? state.leftTabs : state.rightTabs).filter(tab => tab.browser)));
  const textTabs = useWorkspaceStore(useShallow(state => (pane === "left" ? state.leftTabs : state.rightTabs).filter(tab =>
    !tab.browser && (tab.diff !== undefined || tab.revision || (!isVideo(tab.path) && !isAudio(tab.path) && (!isImage(tab.path) || /\.svg$/i.test(tab.path)))))));

  // 设置该区域为可放置区域 (Droppable)
  const { setNodeRef, isOver } = useDroppable({
    id: groupId,
    data: { type: "group", groupId },
  });


  return (
    <div
      ref={setNodeRef}
      className={`flex flex-col h-full w-full relative ${isOver ? "bg-ide-hover" : ""}`}
      onClick={() => { setFocusedPane(pane); }}
    >
      {showAutoRefreshNotice && (
        <div role="status" className="shrink-0 border-b border-ide-panel-border px-3 py-2 text-ui-xs text-ide-text-muted">
          非本地文件不支持自动更新。
        </div>
      )}
      <div className="flex-1 overflow-hidden relative" data-editor-mirror-host={pane}>
        {browserTabs.filter(tab => tab.browser?.url !== MIRROR_HOME).map(tab => <BrowserEditor key={tab.id} tab={tab} pane={pane} active={tab.id === activeTabId} />)}
        {videoTabs.map(tab => <VideoTabPreview key={tab.id} tab={tab} active={tab.id === activeTabId}
          playbackRequest={tab.id === activeTabId ? playbackRequest : undefined} />)}
        {audioTabs.map(tab => <AudioTabPreview key={tab.id} tab={tab} active={tab.id === activeTabId}
          playbackRequest={tab.id === activeTabId ? playbackRequest : undefined} />)}
        {imageTabs.map(tab => <div key={tab.id} className={`absolute inset-0 ${tab.id === activeTabId ? "" : "hidden"}`}>
          <ImageEditor path={tab.path} sourceUrl={tab.path.startsWith("android://") ? tab.content : undefined} />
        </div>)}
        {textTabs.map(tab => <TextTabPanel key={tab.id} tab={tab} pane={pane} active={tab.id === activeTabId} />)}
        {!activeTabId && (
          <div className="absolute inset-0 flex items-center justify-center text-ide-text-muted bg-ide-bg">
            <div className="text-center">
              <div className="editor-empty-brand mb-4">NexusDesk</div>
              <div className="text-ui-title">欢迎使用 NexusDesk... 请在左上角打开项目或页面。</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
