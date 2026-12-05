import { PanelMinimizeButton } from "./PanelMinimizeButton";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Folder, Tags, LocateFixed, Network } from "lucide-react";
import { GraphView } from "@/components/relations/GraphView";
import { PhysicalTree } from "@/components/explorer/PhysicalTree";
import { LogicalTree } from "@/components/explorer/LogicalTree";
import { fileDragKind } from "@/components/explorer/fileDrag";
import { useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { useGraphData } from "@/hooks/useGraphData";
import { fsApi, gitApi } from "@/utils/api";
import { findGitTreeLocation } from "@/utils/gitTreeLocation";
import { findLogicalFile, type HiddenLogicalFiles } from "@/utils/fileTree";
import { findGraphFile } from "@/utils/graphData";
import { isWithinPath, normalizePath } from "@/utils/paths";
import { isRemotePath } from "@/utils/remote";
import { isSnapshot } from "@/utils/snapshot";

const toolClass = "pointer-events-none opacity-0 group-hover/panel:pointer-events-auto group-hover/panel:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 flex h-6 w-6 items-center justify-center shrink-0 rounded text-ide-text-secondary hover:bg-white/10 hover:text-ide-text-on-accent active:bg-white/15";
const emptyHiddenFiles: HiddenLogicalFiles = [];

function getFilePath(tab: Tab | undefined) {
    if (!tab || tab.browser || tab.reverseTree || tab.diffContext || tab.diff !== undefined || tab.revision) return;
    const path = normalizePath(tab.path);
    if (isRemotePath(path) || /^(?:\/|[a-z]:\/)/i.test(path)) return tab.path;
}

export const Sidebar: React.FC = () => {
    const { sidebarMode, setSidebarMode, rootPath, fileTreeData, logicalTreeData, triggerLocate } = useWorkspaceStore();
    const remote = isRemotePath(rootPath);
    const tab = useWorkspaceStore(state => state.focusedPane === "left"
        ? state.leftTabs.find(tab => tab.id === state.activeLeftTabId)
        : state.rightTabs.find(tab => tab.id === state.activeRightTabId));
    const graphData = useGraphData(sidebarMode === "graph" && !remote && !isSnapshot, true);
    const [hiddenLogicalFiles, setHiddenLogicalFiles] = useState<{ root: string | null; files: HiddenLogicalFiles }>();
    const hiddenFiles = hiddenLogicalFiles?.root === rootPath ? hiddenLogicalFiles.files : emptyHiddenFiles;
    const updateHiddenFiles = useCallback((files: HiddenLogicalFiles) => {
        if (useWorkspaceStore.getState().rootPath === rootPath) setHiddenLogicalFiles({ root: rootPath, files });
    }, [rootPath]);
    const gitFile = sidebarMode === "physical" && !remote ? tab?.diffContext : undefined;
    const gitRequest = useMemo(() => rootPath && gitFile ? { file: gitFile } : undefined, [rootPath, gitFile]);
    const [gitTarget, setGitTarget] = useState<{ request: typeof gitRequest; path: string }>();
    useEffect(() => {
        if (!gitRequest) return;
        let active = true;
        const { root, path } = gitRequest.file;
        void gitApi.worktreeFilePath(root, path).then(path => {
            if (active) setGitTarget({ request: gitRequest, path });
        }).catch(() => {});
        return () => { active = false; };
    }, [gitRequest]);

    const filePath = getFilePath(tab);
    const physicalRequest = useMemo(() => rootPath && sidebarMode === "physical" && !gitFile && filePath
        ? { root: rootPath, path: filePath, tree: fileTreeData } : undefined,
    [rootPath, sidebarMode, gitFile, filePath, fileTreeData]);
    const [physicalTarget, setPhysicalTarget] = useState<{ request: typeof physicalRequest; path: string }>();
    useEffect(() => {
        if (!physicalRequest) return;
        let active = true;
        void findGitTreeLocation(physicalRequest.root, physicalRequest.path,
            path => fsApi.readDirectory(path), () => active).then(result => {
            if (active && result.kind === "file") setPhysicalTarget({ request: physicalRequest, path: result.entry.id });
        }).catch(() => {});
        return () => { active = false; };
    }, [physicalRequest]);
    let locatePath: string | undefined;
    if (rootPath) {
        if (sidebarMode === "physical") {
            const path = gitFile ? (gitTarget?.request === gitRequest ? gitTarget?.path : undefined)
                : physicalTarget?.request === physicalRequest ? physicalTarget?.path : undefined;
            if (path && isWithinPath(path, rootPath)) locatePath = path;
        } else if (filePath && !isSnapshot) {
            if (sidebarMode === "logical" && hiddenLogicalFiles?.root === rootPath
                && findLogicalFile(logicalTreeData, filePath, hiddenFiles)) locatePath = filePath;
            if (sidebarMode === "graph" && !remote
                && graphData.categories.some(category => findGraphFile(category, filePath))) locatePath = filePath;
        }
    }
    const locateLabel = gitFile ? "在当前工作区定位" : "定位当前文件";

    const handleModeDragEnter = (event: React.DragEvent, mode: typeof sidebarMode) => {
        if (mode !== "physical" && (remote || isSnapshot)) return;
        const kind = fileDragKind(event.dataTransfer);
        if (!kind || (mode === "physical" && kind !== "linked")) return;
        event.preventDefault();
        setSidebarMode(mode);
    };

    return (
        <div className="sidebar-panel group/panel flex flex-col h-full">
            <div className="sidebar-toolbar workspace-toolbar no-drag-region flex items-center px-1.5 border-b border-ide-panel-border bg-ide-panel-bg text-xs overflow-hidden">
                <button
                    title="物理" aria-label="物理"
                    className={`flex items-center gap-1 px-1.5 py-1 rounded-sm shrink-0 transition-colors ${sidebarMode === "physical" ? "bg-ide-selection text-ide-text-on-accent" : "text-ide-text-secondary hover:text-ide-text-on-accent hover:bg-ide-tab-hover"}`}
                    onClick={() => setSidebarMode("physical")}
                    onDragEnter={event => handleModeDragEnter(event, "physical")}
                    onDragOver={(e) => e.preventDefault()}
                >
                    <Folder size={14} />
                    <span className="sidebar-mode-label">物理</span>
                </button>
                <button
                    title="逻辑" aria-label="逻辑"
                    disabled={isSnapshot}
                    className={`flex items-center gap-1 px-1.5 py-1 rounded-sm ml-0.5 shrink-0 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${sidebarMode === "logical" ? "bg-ide-selection text-ide-text-on-accent" : "text-ide-text-secondary hover:text-ide-text-on-accent hover:bg-ide-tab-hover"}`}
                    onClick={() => setSidebarMode("logical")}
                    onDragEnter={event => handleModeDragEnter(event, "logical")}
                    onDragOver={(e) => e.preventDefault()}
                >
                    <Tags size={14} />
                    <span className="sidebar-mode-label">逻辑</span>
                </button>
                <button
                    title="图谱" aria-label="图谱"
                    disabled={remote || isSnapshot}
                    className={`flex items-center gap-1 px-1.5 py-1 rounded-sm ml-0.5 shrink-0 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${sidebarMode === "graph" ? "bg-ide-selection text-ide-text-on-accent" : "text-ide-text-secondary hover:text-ide-text-on-accent hover:bg-ide-tab-hover"}`}
                    onClick={() => setSidebarMode("graph")}
                    onDragEnter={event => handleModeDragEnter(event, "graph")}
                    onDragOver={event => event.preventDefault()}
                >
                    <Network size={14} />
                    <span className="sidebar-mode-label">图谱</span>
                </button>
                {locatePath && <button
                    type="button"
                    title={locateLabel}
                    aria-label={locateLabel}
                    onClick={() => triggerLocate(locatePath, gitFile, sidebarMode)}
                    className={`ml-auto ${toolClass}`}
                >
                    <LocateFixed size={14} />
                </button>}
                <PanelMinimizeButton panel="left" className={locatePath ? "!ml-0 shrink-0" : "shrink-0"} />
            </div>

            <div className="flex-1 relative overflow-hidden">
                <div className={`absolute inset-0 ${sidebarMode === "physical" ? "block" : "hidden"}`}>
                    <PhysicalTree />
                </div>
                <div className={`absolute inset-0 ${sidebarMode === "logical" ? "block" : "hidden"}`}>
                    <LogicalTree hiddenFiles={hiddenFiles} setHiddenFiles={updateHiddenFiles} />
                </div>
                <div className={`absolute inset-0 ${sidebarMode === "graph" ? "block" : "hidden"}`}>
                    {!remote && <GraphView key={rootPath} active={sidebarMode === "graph"} data={graphData} />}
                </div>
            </div>
        </div>
    );
};
