import { openWorkspaceFile } from "@/utils/workspaceFile";
import { PanelMinimizeButton } from "@/components/layout/PanelMinimizeButton";
import React, { useEffect, useState } from "react";
import { Link, Activity, ChevronDown, ChevronRight } from "lucide-react";
import { fsApi } from "@/utils/api";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { NetworkMonitor } from "@/components/NetworkMonitor";

type FileLink = [string, string];
type Relations = { path: string; root: string | null; backlinks: FileLink[]; outgoing: FileLink[]; error?: string };

export const RelationalView: React.FC = () => {
  const path = useWorkspaceStore(state => {
    const tabs = state.focusedPane === "left" ? state.leftTabs : state.rightTabs;
    const id = state.focusedPane === "left" ? state.activeLeftTabId : state.activeRightTabId;
    return tabs.find(tab => tab.id === id)?.path;
  });
  const root = useWorkspaceStore(state => state.rootPath);
  const indexRevision = useWorkspaceStore(state => state.indexRevision);
  const [relations, setRelations] = useState<Relations | null>(null);
  const [navigationError, setNavigationError] = useState("");
  const [relationsOpen, setRelationsOpen] = useState(true);
  const [captureOpen, setCaptureOpen] = useState(true);

  useEffect(() => {
    let live = true;
    setNavigationError("");
    if (!path) { setRelations(null); return; }
    Promise.all([fsApi.getFileLinks(path, true), fsApi.getFileLinks(path, false)])
      .then(([backlinks, outgoing]) => {
        if (live) setRelations({ path, root, backlinks, outgoing });
      })
      .catch(error => {
        if (live) setRelations({ path, root, backlinks: [], outgoing: [], error: "关联加载失败：" + String(error) });
      });
    return () => { live = false; };
  }, [path, root, indexRevision]);

  // Keep results scoped to the file and project that requested them.
  const current = relations?.path === path && relations?.root === root ? relations : null;
  const nav = async (target: string) => {
    setNavigationError("");
    try {
      await openWorkspaceFile(target);
    } catch (error) { setNavigationError("打开关联文件失败：" + String(error)); }
  };
  const group = (title: string, items: FileLink[]) => (
    <div className="mb-4">
      <div className="text-gray-300 mb-1">{title} ({items.length})</div>
      {items.map(([target, anchor]) => <button key={JSON.stringify([target, anchor])} title={target + (anchor ? "#" + anchor : "")} onClick={() => void nav(target)} className="block w-full pl-4 text-left text-gray-400 hover:text-white truncate">{target.split(/[\\/]/).pop()} {anchor && "#" + anchor}</button>)}
    </div>
  );
  return <div className="group/panel flex h-full w-full min-h-0 flex-col bg-ide-panel-bg">
    <section className={`flex min-h-0 flex-col ${relationsOpen ? (captureOpen ? "max-h-[50%] shrink" : "flex-1") : "shrink-0"}`}>
      <header className="workspace-toolbar flex items-center gap-1 border-b border-ide-panel-border px-2 text-xs font-semibold">
        <button type="button" onClick={() => setRelationsOpen(value => !value)} aria-expanded={relationsOpen} className="flex items-center gap-1 text-gray-200 hover:text-white">
          {relationsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Link size={14} />关联
        </button>
        <PanelMinimizeButton panel="right" className="!ml-auto" />
      </header>
      <div className={`min-h-0 overflow-auto py-2 pl-6 pr-2 text-sm ${relationsOpen ? "" : "hidden"}`}>
      {!path ? <p className="text-gray-500">请选择文件</p> : !current ? <p className="text-gray-500">正在加载关联…</p> : <>{group("反向链接", current.backlinks)}{group("正向链接", current.outgoing)}</>}
      {(current?.error || navigationError) && <p role="alert" className="text-xs text-red-400 break-words">{navigationError || current?.error}</p>}
      </div>
    </section>
    <section className={`flex min-h-0 flex-col border-ide-panel-border ${relationsOpen ? "border-t" : ""} ${captureOpen ? "flex-1" : "shrink-0"}`}>
      <header className="flex h-8 shrink-0 items-center gap-1 px-2 text-xs font-semibold">
        <button type="button" onClick={() => setCaptureOpen(value => !value)} aria-expanded={captureOpen} className="flex items-center gap-1 text-gray-200 hover:text-white">
          {captureOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Activity size={14} />Codex 捕获
        </button>
      </header>
      <div className={`min-h-0 flex-1 ${captureOpen ? "" : "hidden"}`}><NetworkMonitor /></div>
    </section>
  </div>;
};
