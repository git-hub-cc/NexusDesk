import { snapshotCommit } from "@/features/workspace/utils/snapshot";
import React, { useEffect, useState } from "react";
import nexusdeskIcon from "@/assets/nexusdesk.svg";
import * as DropdownMenu from "@/utils/nativeDropdownMenu";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { settingsStorage } from "@/utils/globalSettings";
import { Check, X, ChevronDown, Trash2 } from "lucide-react";
import { fsApi, gitApi, type GitCloneAuth } from "@/utils/api";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { openProject } from "@/features/workspace/utils/openProject";
import { CreateProjectDialog } from "./CreateProjectDialog";
import { CloneProjectDialog } from "./CloneProjectDialog";
import { SftpConnectDialog } from "./SftpConnectDialog";
import { confirmAction, showError } from "@/utils/dialogs";
import { pathName, samePath } from "@/utils/paths";

export const TitleBar: React.FC<{ expanded?: boolean }> = ({ expanded = false } = {}) => {
  const appWindow = getCurrentWindow();
  const { closeProject, recentProjects, rootPath, remoteLabel, disconnectRemote } = useWorkspaceStore();
  const projectName = snapshotCommit ? `项目快照 @${snapshotCommit.slice(0, 8)} · 只读` : remoteLabel ? `SFTP · ${remoteLabel}` : rootPath ? rootPath.split(/[/\\]/).filter(Boolean).pop() || rootPath : "NexusDesk";
  const badgeName = remoteLabel || (rootPath ? rootPath.split(/[/\\]/).filter(Boolean).pop() : null) || "NexusDesk";
  const firstCharacter = Array.from(badgeName)[0];
  const projectInitials = /\p{Script=Han}/u.test(firstCharacter) ? firstCharacter : Array.from(badgeName).slice(0, 2).join("").toUpperCase();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [windowError, setWindowError] = useState<string | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [cloneProjectOpen, setCloneProjectOpen] = useState(false);
  const [sftpOpen, setSftpOpen] = useState(false);

  useEffect(() => {
    void appWindow.setTitle(projectName).catch(error => console.error("Failed to update window title:", error));
  }, [appWindow, projectName]);

  const handleOpenFolder = async () => {
    try {
      const selectedPath = await fsApi.openFolderDialog();
      if (selectedPath) {
        if (!rootPath) {
          await openProject(selectedPath);
        } else {
          setSelectedProject(selectedPath);
          setDialogOpen(true);
        }
      }
    } catch (error) {
      showError(`打开文件夹失败：${String(error)}`);
    }
  };

  const createProject = async (path: string) => {
    await fsApi.createPhysicalDir(path);
    await openProject(path);
  };

  const cloneProject = async (requestId: string, url: string, targetPath: string, auth?: GitCloneAuth, onCloned?: () => void) => {
    await gitApi.cloneRepository(requestId, url, targetPath, auth);
    onCloned?.();
    await openProject(targetPath);
  };

  const [missingProjects, setMissingProjects] = useState<Record<string, boolean>>({});

  const refreshRecentProjects = async () => {
    const entries = await Promise.all(recentProjects.filter(path => !path.startsWith("sftp://")).map(async path => {
      try { return [path, !await fsApi.projectDirectoryExists(path)] as const; }
      catch { return [path, false] as const; }
    }));
    setMissingProjects(Object.fromEntries(entries));
  };

  const checkRecentProject = async (path: string) => {
    if (path.startsWith("sftp://")) return true;
    try {
      const exists = await fsApi.projectDirectoryExists(path);
      setMissingProjects(state => ({ ...state, [path]: !exists }));
      if (exists) return true;
      if (await confirmAction(`项目目录不存在或已被移动：\n${path}\n\n是否从最近打开的项目中移除？`, {
        title: "项目不存在", confirmLabel: "移除记录", cancelLabel: "保留记录",
      })) {
        useWorkspaceStore.setState(state => ({ recentProjects: state.recentProjects.filter(item => !samePath(item, path)) }));
      }
    } catch (error) { showError(`无法检查项目目录：${String(error)}`); }
    return false;
  };

  const removeRecentProject = async (path: string) => {
    if (!path.startsWith("sftp://")) {
      try {
        const exists = await fsApi.projectDirectoryExists(path);
        setMissingProjects(state => ({ ...state, [path]: !exists }));
        if (exists && !await confirmAction(`项目仍然存在：\n${path}\n\n确定从最近打开的项目中移除这条记录吗？`, {
          title: "移除最近项目记录", confirmLabel: "移除记录", cancelLabel: "取消",
        })) return;
      } catch (error) {
        showError(`无法检查项目目录：${String(error)}`);
        return;
      }
    } else if (!await confirmAction(`确定从最近打开的项目中移除这条记录吗？\n${path}`, {
      title: "移除最近项目记录", confirmLabel: "移除记录", cancelLabel: "取消",
    })) return;

    useWorkspaceStore.setState(state => ({ recentProjects: state.recentProjects.filter(item => !samePath(item, path)) }));
  };

  const handleRecentSelect = async (path: string) => {
    if (!await checkRecentProject(path)) return;
    if (rootPath && samePath(path, rootPath)) return;
    if (!rootPath) {
      try { await openProject(path); }
      catch (error) { showError(`打开项目失败：${String(error)}`); }
    } else {
      setSelectedProject(path);
      setDialogOpen(true);
    }
  };

  const openInThisWindow = async () => {
    if (selectedProject) {
      if (!await checkRecentProject(selectedProject)) { setDialogOpen(false); return; }
      try {
        await openProject(selectedProject);
      } catch (error) {
        showError(`切换项目失败：${String(error)}`);
        return;
      }
    }
    setDialogOpen(false);
  };

  const openInNewWindow = async () => {
    setWindowError(null);
    try {
      if (selectedProject) {
        if (!await checkRecentProject(selectedProject)) { setDialogOpen(false); return; }
        await openProject(selectedProject, { newWindow: true });
        setDialogOpen(false);
      }
    } catch (error) {
      console.error("Failed to create new window:", error);
      setWindowError(String(error));
    }
  };

  return (
      <div
          data-tauri-drag-region
          className={`drag-region flex h-9 items-center border-r border-ide-panel-border bg-ide-panel-bg select-none ${expanded ? "min-w-0 flex-1 px-2" : "w-11 shrink-0 justify-center"}`}
      >
        <div data-tauri-drag-region className={`drag-region flex min-w-0 w-full items-center text-ui-title text-ide-text-primary ${expanded ? "justify-start" : "justify-center"}`}>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild onBeforeOpen={refreshRecentProjects}>
              <button type="button" aria-label={`项目：${projectName}`} title={projectName} className={`no-drag-region ${expanded ? "project-name-button" : "project-badge"}`}>
                {expanded ? <>
                  <img src={nexusdeskIcon} alt="" className="w-3.5 h-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-left">{projectName}</span>
                  <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
                </> : projectInitials}
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content align="start" sideOffset={8} collisionPadding={8} className="ide-menu w-72 text-ui-title no-drag-region">
                <DropdownMenu.Item className="ide-menu-item" disabled={!!snapshotCommit} onSelect={() => setNewProjectOpen(true)}>新建项目...</DropdownMenu.Item>
                <DropdownMenu.Item className="ide-menu-item" disabled={!!snapshotCommit} onSelect={() => void handleOpenFolder()}>打开项目...</DropdownMenu.Item>
                <DropdownMenu.Item className="ide-menu-item" disabled={!!snapshotCommit} onSelect={() => setSftpOpen(true)}>打开 SFTP...</DropdownMenu.Item>
                {remoteLabel && <DropdownMenu.Item className="ide-menu-item" disabled={!!snapshotCommit} onSelect={() => void disconnectRemote().catch(error => showError(String(error)))}>断开 SFTP 连接</DropdownMenu.Item>}
                <DropdownMenu.Item className="ide-menu-item" disabled={!!snapshotCommit} onSelect={() => setCloneProjectOpen(true)}>克隆 Git 项目...</DropdownMenu.Item>
                <DropdownMenu.Item className="ide-menu-item" disabled={!!snapshotCommit || !rootPath} onSelect={() => void closeProject().catch(error => showError(String(error)))}>关闭项目</DropdownMenu.Item>
                <DropdownMenu.Separator className="h-px my-1 bg-ide-panel-border" />
                <div className="px-2 py-1 text-ui-sm/4 text-ide-text-muted">最近打开的项目</div>
                <section className="native-menu-scroll" aria-label="最近打开的项目">
                {recentProjects.length === 0 && <div className="px-2 py-1 text-ui-sm/4 text-ide-text-secondary">暂无记录</div>}
                {recentProjects.map(path => {
                  const isCurrent = !!rootPath && samePath(path, rootPath);
                  return (
                    <div key={path} className="recent-project-row group flex min-w-0 items-stretch">
                      <DropdownMenu.Item
                        key={path}
                        disabled={!!snapshotCommit}
                        onSelect={() => void handleRecentSelect(path)}
                        className={`ide-menu-item min-w-0 flex-1 flex-col items-start rounded-sm ${isCurrent ? 'bg-ide-selection/30' : ''} ${missingProjects[path] ? 'recent-project-missing' : ''}`}
                        title={missingProjects[path] ? `目录不存在：${path}` : path}
                      >
                        <div className="flex min-w-0 w-full items-center justify-between gap-2">
                          <span className="min-w-0 flex-1 truncate">{path.startsWith("sftp://") ? `SFTP ${settingsStorage.getItem(`sftp-label:${new URL(path).hostname}`) || new URL(path).hostname}` : pathName(path)}</span>
                          {missingProjects[path] && <X size={14} className="shrink-0 text-ide-status-red" aria-label="目录不存在" />}
                          {isCurrent && <Check size={14} className="text-ide-link shrink-0" />}
                        </div>
                        <span className="recent-project-path block w-full min-w-0 truncate text-ui-sm/4 text-ide-text-secondary">{path}</span>
                      </DropdownMenu.Item>
                      <button
                        type="button"
                        aria-label={`删除最近项目记录：${path}`}
                        title="从最近项目中移除"
                        className="recent-project-remove no-drag-region"
                        disabled={!!snapshotCommit}
                        onPointerDown={event => event.stopPropagation()}
                        onClick={event => { event.stopPropagation(); void removeRecentProject(path); }}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
                </section>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>

        <Dialog.Root open={dialogOpen} onOpenChange={open => { setDialogOpen(open); setWindowError(null); }}>
          <DialogShell>
            <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3">
              <Dialog.Title className="font-medium">打开项目</Dialog.Title>
              <Dialog.Close className="rounded-sm ide-compact-icon-button hover:bg-ide-hover"><X size={14} /></Dialog.Close>
            </header>
            <div className="p-4 text-ui-title">
              <p>你想在哪个窗口打开项目？</p>
              <p className="text-ui-sm/4 text-ide-text-secondary mt-1 break-all">{selectedProject}</p>
              {windowError && <p role="alert" className="mt-2 text-ui-title text-ide-status-red break-all">新窗口打开失败：{windowError}</p>}
            </div>
            <footer className="flex justify-end gap-2 border-t border-ide-panel-border px-4 py-3">
              <Dialog.Close className="ide-button ide-button-secondary rounded-sm px-4 py-1.5 text-ui-title">取消</Dialog.Close>
              <button onClick={openInThisWindow} className="ide-button ide-button-secondary rounded-sm px-4 py-1.5 text-ui-title">当前窗口</button>
              <button onClick={openInNewWindow} className="rounded-sm ide-button ide-button-primary px-4 py-1.5 text-ui-title">新窗口</button>
            </footer>
          </DialogShell>
        </Dialog.Root>
        {sftpOpen && <SftpConnectDialog onClose={() => setSftpOpen(false)} />}
        {newProjectOpen && <CreateProjectDialog
          onCreate={createProject}
          onClose={() => setNewProjectOpen(false)}
        />}
        {cloneProjectOpen && <CloneProjectDialog
          onClone={cloneProject}
          onClose={() => setCloneProjectOpen(false)}
        />}
      </div>
  );
};
