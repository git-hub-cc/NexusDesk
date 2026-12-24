import { PanelMinimizeButton } from "@/components/layout/PanelMinimizeButton";
import { RelatedFileCard } from "./RelatedFileCard";
import React, { useEffect, useState } from "react";
import { Link, Activity, ChevronDown, ChevronRight } from "lucide-react";
import { fsApi } from "@/utils/api";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { NetworkMonitor } from "@/components/NetworkMonitor";
import { isWithinPath } from "@/utils/paths";

type FileLink = [string, string];
type Relations = { path: string; root: string | null; backlinks: FileLink[]; outgoing: FileLink[]; error?: string };

export const RelationalView: React.FC = () => {
  const tab = useWorkspaceStore(state => {
    const tabs = state.focusedPane === "left" ? state.leftTabs : state.rightTabs;
    const id = state.focusedPane === "left" ? state.activeLeftTabId : state.activeRightTabId;
    return tabs.find(item => item.id === id);
  });
  const path = tab?.reverseTree?.sourcePath || tab?.path;
  const root = useWorkspaceStore(state => state.rootPath);
  const pane = useWorkspaceStore(state => state.focusedPane);
  const indexRevision = useWorkspaceStore(state => state.indexRevision);
  const isUnsupportedView = !!tab?.browser || (!!path && !!root && !isWithinPath(path, root));
  const [relations, setRelations] = useState<Relations | null>(null);
  const [navigationError, setNavigationError] = useState("");
  const [relationsOpen, setRelationsOpen] = useState(true);
  const [captureOpen, setCaptureOpen] = useState(true);

  useEffect(() => {
    let live = true;
    setNavigationError("");
    if (!path || isUnsupportedView) { setRelations(null); return; }
    Promise.all([fsApi.getFileLinks(path, true), fsApi.getFileLinks(path, false)])
      .then(([backlinks, outgoing]) => {
        if (live) setRelations({ path, root, backlinks, outgoing });
      })
      .catch(error => {
        if (live) setRelations({ path, root, backlinks: [], outgoing: [], error: "关联加载失败：" + String(error) });
      });
    return () => { live = false; };
  }, [path, root, indexRevision, isUnsupportedView]);

  // 将结果限定在发起请求的文件和项目范围内。
  const current = relations?.path === path && relations?.root === root ? relations : null;
  const group = (title: string, items: FileLink[]) => (
    <div className="mb-4">
      <div className="text-ide-text-primary mb-1">{title} ({items.length})</div>
      <div className="flex flex-col gap-1">
        {items.map(([target, anchor]) => <RelatedFileCard key={JSON.stringify([target, anchor])}
          path={target} anchor={anchor} root={root} pane={pane} onError={setNavigationError} />)}
      </div>
    </div>
  );
  return <div className="group/panel flex h-full w-full min-h-0 flex-col bg-ide-panel-bg">
    <section className={`flex min-h-0 flex-col ${relationsOpen ? (captureOpen ? "max-h-[50%] shrink" : "flex-1") : "shrink-0"}`}>
      <header className="workspace-toolbar flex gap-1 border-b border-ide-panel-border px-2 text-ui-sm/4 font-semibold">
        <button type="button" onClick={() => setRelationsOpen(value => !value)} aria-expanded={relationsOpen} className="flex items-center gap-1 text-ide-text-primary hover:text-ide-text-on-accent">
          {relationsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Link size={14} />关联
        </button>
        <PanelMinimizeButton panel="right" className="!ml-auto" />
      </header>
      <div className={`min-h-0 overflow-auto py-2 pl-6 pr-2 text-ui-title ${relationsOpen ? "" : "hidden"}`}>
      {!path ? <p className="text-ide-text-muted">请选择文件</p> : isUnsupportedView ? <p role="status" className="text-ide-status-yellow">不支持关联显示</p> : !current ? <p className="text-ide-text-muted">正在加载关联…</p> : <>{group("反向链接", current.backlinks)}{group("正向链接", current.outgoing)}</>}
      {(current?.error || navigationError) && <p role="alert" className="text-ui-sm/4 text-ide-status-red break-words">{navigationError || current?.error}</p>}
      </div>
    </section>
    <section className={`flex min-h-0 flex-col border-ide-panel-border ${relationsOpen ? "border-t" : ""} ${captureOpen ? "flex-1" : "shrink-0"}`}>
      <header className="flex h-8 shrink-0 items-center gap-1 px-2 text-ui-sm/4 font-semibold">
        <button type="button" onClick={() => setCaptureOpen(value => !value)} aria-expanded={captureOpen} className="flex items-center gap-1 text-ide-text-primary hover:text-ide-text-on-accent">
          {captureOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Activity size={14} />Codex 捕获
        </button>
      </header>
      <div className={`min-h-0 flex-1 ${captureOpen ? "" : "hidden"}`}><NetworkMonitor /></div>
    </section>
  </div>;
};
