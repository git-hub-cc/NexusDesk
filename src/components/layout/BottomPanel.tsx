import { useHorizontalOverflow } from "@/hooks/useHorizontalOverflow";
import { DEFAULT_BROWSER_MCP_PROMPT, readCodexBrowserMcpEnabled, readCodexBrowserMcpPrompt, useCodexBrowserMcp } from "@/hooks/useCodexBrowserMcp";
// src/components/layout/BottomPanel.tsx
import { PanelMinimizeButton } from "./PanelMinimizeButton";
import { isSnapshot } from "@/features/workspace/utils/snapshot";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { gitApi } from "@/utils/api";
import { ClipboardCheck, GitBranch, Terminal, X, CircleDot, ChevronDown, Pin } from "lucide-react";
import ClaudeIcon from "@/assets/cli/claude-outline.svg?react";
import CodexBrowserOutline from "@/assets/cli/codex-browser.svg?react";
import CopilotIcon from "@/assets/cli/copilot-outline.svg?react";
import GeminiIcon from "@/assets/cli/gemini-outline.svg?react";
import OpenAIIcon from "@/assets/cli/openai.svg?react";
import { DndContext, DragOverlay, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent, type Modifier } from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable, type SortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useShallow } from "zustand/react/shallow";
import * as DropdownMenu from "@/utils/nativeDropdownMenu";
import * as ContextMenu from "@/utils/nativeMenu";
import { useLayoutStore } from "@/stores/layoutStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { isRemotePath } from "@/features/workspace/utils/remote";
import { settingsStorage } from "@/utils/globalSettings";
import { openBrowserAndWait } from "@/features/browser/utils/browserPool";
import { AUTO_REVIEW_COMMIT_PLACEHOLDER, AUTO_REVIEW_PROMPT_KEY, DEFAULT_AUTO_REVIEW_PROMPT, resolveAutoReviewPrompt } from "@/features/codex/utils/codexReview";
import { getTerminalIcon, useTerminalStore, type SessionInfo, type TerminalProfile } from "@/stores/terminalStore";
import { GitPanel } from "@/components/git/GitPanel";
import { PanelErrorBoundary } from "@/components/AppErrorBoundary";
import { TerminalSession } from "./TerminalSession";
import { invoke } from "@tauri-apps/api/core";

function SessionTab({ id, pinned, children }: { id: string; pinned: boolean; children: React.ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: pinned });
  return <div ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} {...attributes} {...listeners} className={`flex h-full shrink-0 items-center ${isDragging ? "opacity-20" : ""}`}>
    {children}
  </div>;
}

function CodexBrowserIcon({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <CodexBrowserOutline width={24} height={24} />
      <OpenAIIcon x={7} y={10} width={10.8} height={10.8} />
    </svg>
  );
}

function ToolIcon({ icon }: { icon?: string }) {
  if (icon === "codex-browser") return <CodexBrowserIcon className="h-3.5 w-3.5 shrink-0" />;
  if (icon === "codex") return <OpenAIIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  if (icon === "claude") return <ClaudeIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  if (icon === "gemini") return <GeminiIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  if (icon === "copilot") return <CopilotIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  return <Terminal size={14} />;
}

function getSessionLabel(session: SessionInfo, browserTitle?: string) {
  if (session.browserTabId) return browserTitle || codexBrowserProfile.name;
  const directory = session.cwd?.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return directory || session.name;
}

function SessionTabLabel({ session, label, exited, active }: { session: SessionInfo; label: string; exited: boolean; active: boolean }) {
  return <>
    {exited ? <CircleDot size={14} className={active ? undefined : "text-ide-text-muted"} /> : session.name.includes("自动审核") ? <ClipboardCheck size={14} /> : <ToolIcon icon={getTerminalIcon(session)} />}
    <span className="truncate">{label}</span>
    {session.isPinned && <Pin size={14} className="shrink-0 text-ide-text-secondary rotate-45" />}
  </>;
}

const restrictSessionTabDrag: Modifier = ({ activeNodeRect, containerNodeRect, transform }) => {
  if (!activeNodeRect || !containerNodeRect) return transform;

  const minX = containerNodeRect.left - activeNodeRect.left;
  const maxX = containerNodeRect.right - activeNodeRect.right;
  return { ...transform, x: Math.max(minX, Math.min(transform.x, maxX)), y: containerNodeRect.top - activeNodeRect.top };
};

const sessionTabClass = "group flex h-full shrink-0 items-center border-r border-ide-panel-border";
const sessionTabLabelClass = "flex h-full min-w-0 flex-1 items-center gap-2 px-3 [&>svg]:shrink-0";
const sessionTabCloseClass = "mr-0.5 flex size-6 shrink-0 items-center justify-center rounded-sm text-ide-text-secondary";

const sessionSortingStrategy: SortingStrategy = args => {
  const pinnedCount = useTerminalStore.getState().sessions.filter(session => session.isPinned).length;
  return args.index < pinnedCount ? null : horizontalListSortingStrategy(args);
};

const codexBrowserProfile = { id: "codex-browser", name: "Codex · 网页", command: "codex", icon: "codex-browser" };

export function BottomPanel({ visible, onOpenTerminalSettings }: { visible: boolean; onOpenTerminalSettings: () => void }) {
  const { bottomPanelTab: activeTab, setBottomPanelTab } = useLayoutStore();
  const { profiles, sessions, activeSessionId, focusRequest, createSession, removeSession, setActiveSessionId, reorderSessions, toggleSessionPin, launchError, clearLaunchError, autoResizeTerminal, setAutoResizeTerminal } = useTerminalStore();
  const sessionLabels = useWorkspaceStore(useShallow(state => Object.fromEntries(sessions.map(session => {
    const tabId = session.browserTabId;
    if (!tabId) return [session.id, getSessionLabel(session)];
    const tab = state.leftTabs.find(tab => tab.id === tabId) ?? state.rightTabs.find(tab => tab.id === tabId);
    const browser = tab?.browser;
    const browserTitle = browser && !/^about:blank(?:[?#]|$)/i.test(browser.url) ? browser.documentTitle : undefined;
    return [session.id, getSessionLabel(session, browserTitle)];
  }))));
  const [gitInstalled, setGitInstalled] = useState<boolean | null>(null);
  const gitActive = visible && activeTab === "git";
  const [gitOpened, setGitOpened] = useState(false);
  useEffect(() => {
    if (gitActive && gitInstalled) setGitOpened(true);
  }, [gitActive, gitInstalled]);
  const [exitedSessions, setExitedSessions] = useState<Record<string, boolean>>({});
  const [autoReviewEnabled, setAutoReviewEnabled] = useState(() => settingsStorage.getItem("nexusdesk.codex.autoReview") === "true");
  const [browserMcpEnabled] = useCodexBrowserMcp();
  const [reviewing, setReviewing] = useState(false);
  const autoReviewing = useRef(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [tabsElement, setTabsElement] = useState<HTMLDivElement | null>(null);
  const hasTabOverflow = useHorizontalOverflow(tabsElement);
  const setTabsRef = useCallback((node: HTMLDivElement | null) => {
    tabsRef.current = node;
    setTabsElement(node);
  }, []);
  const [draggedSessionId, setDraggedSessionId] = useState<string | null>(null);
  const draggedSession = sessions.find(session => session.id === draggedSessionId);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));


  useEffect(() => {
    const container = tabsRef.current;
    const active = container?.querySelector<HTMLElement>(`[data-session-id="${activeSessionId}"]`);
    if (!container || !active) return;
    const parent = container.getBoundingClientRect();
    const item = active.getBoundingClientRect();
    if (item.left < parent.left) container.scrollLeft -= parent.left - item.left;
    else if (item.right > parent.right) container.scrollLeft += item.right - parent.right;
  }, [activeSessionId, sessions]);

  const handleSessionDragEnd = ({ active, over }: DragEndEvent) => {
    setDraggedSessionId(null);
    if (!over || active.id === over.id) return;
    if (sessions.find(session => session.id === active.id)?.isPinned || sessions.find(session => session.id === over.id)?.isPinned) return;
    reorderSessions(sessions.findIndex(session => session.id === active.id), sessions.findIndex(session => session.id === over.id));
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
  };

  const closeSessions = (ids: string[]) => {
    ids.forEach(id => {
      removeSession(id);
      setExitedSessions(prev => { const next = { ...prev }; delete next[id]; return next; });
    });
    if (ids.length === sessions.length && gitInstalled) setBottomPanelTab("git");
  };

  useEffect(() => {
    const updateAutoReview = () => setAutoReviewEnabled(settingsStorage.getItem("nexusdesk.codex.autoReview") === "true");
    window.addEventListener("global-settings-changed", updateAutoReview);
    return () => window.removeEventListener("global-settings-changed", updateAutoReview);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void gitApi.isInstalled().catch(() => false).then(installed => {
      if (!cancelled) setGitInstalled(installed);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (gitInstalled === false && activeTab === "git") setBottomPanelTab("terminal");
    // 按项目恢复布局，但不持久化终端会话。
    if (gitInstalled === true && activeTab === "terminal" && sessions.length === 0) setBottomPanelTab("git");
  }, [gitInstalled, activeTab, sessions.length, setBottomPanelTab]);

  const handleExit = (id: string) => {
    setExitedSessions(prev => ({ ...prev, [id]: true }));
  };

  const addSession = async (profile: TerminalProfile) => {
    if (await createSession(profile, useWorkspaceStore.getState().rootPath)) {
      const id = useTerminalStore.getState().activeSessionId;
      setExitedSessions(prev => { const next = { ...prev }; delete next[id]; return next; });
      setBottomPanelTab("terminal");
    }
  };
  const runCodexReview = async () => {
    if (autoReviewing.current) return;
    autoReviewing.current = true;
    setReviewing(true);
    try {
      const root = useWorkspaceStore.getState().rootPath;
      if (!root || isRemotePath(root)) throw new Error("自动审核仅支持本地 Git 仓库");
      const changes = await gitApi.status(root);
      let commitId: string;
      if (changes.length) {
        for (const change of changes) await gitApi.stage(root, change.path, true);
        commitId = await gitApi.commit(root, "自动审核：提交 Codex 变更");
      } else {
        const [latestCommit] = await gitApi.log(root, 1);
        if (!latestCommit) throw new Error("仓库中没有可审核的提交");
        commitId = latestCommit.id;
      }
      const prompt = resolveAutoReviewPrompt(settingsStorage.getItem(AUTO_REVIEW_PROMPT_KEY)).trim() || DEFAULT_AUTO_REVIEW_PROMPT;
      const reviewText = prompt.replaceAll(AUTO_REVIEW_COMMIT_PLACEHOLDER, commitId).replace(/\p{Cc}+/gu, " ");
      const reviewProfile = { id: "codex-auto-review", name: "Codex 自动审核", command: "codex --no-alt-screen" };
      if (await createSession(reviewProfile, root, reviewText)) {
        const id = useTerminalStore.getState().activeSessionId;
        setExitedSessions(prev => { const next = { ...prev }; delete next[id]; return next; });
        setBottomPanelTab("terminal");
      }
    } catch (error) {
      useTerminalStore.setState({ launchError: `自动审核失败：${String(error)}` });
      setBottomPanelTab("terminal");
    } finally {
      autoReviewing.current = false;
      setReviewing(false);
    }
  };
  const openCodexWithBrowser = async () => {
    try {
      if (!await readCodexBrowserMcpEnabled()) return;
    } catch (error) {
      useTerminalStore.setState({ launchError: `无法读取浏览器 MCP 设置：${String(error)}` });
      setBottomPanelTab("terminal");
      return;
    }
    const workspace = useWorkspaceStore.getState();
    const browserTabId = `browser:${crypto.randomUUID()}`;
    const url = `about:blank#codex-${crypto.randomUUID()}`;
    try {
      await openBrowserAndWait(browserTabId, { focusOnCreate: false }, () => workspace.openTab({
        id: browserTabId, path: browserTabId, title: "Codex · 新网页",
        browser: { root: workspace.rootPath ?? "", url, automation: true },
      }, { pane: workspace.focusedPane }));
    } catch (error) {
      useTerminalStore.setState({ launchError: `无法打开 Codex 网页：${String(error)}` });
      setBottomPanelTab("terminal");
      return;
    }
    let browserConfig: string[];
    try {
      browserConfig = await invoke<string[]>("codex_browser_mcp_enable", { initialUrl: url });
    } catch (error) {
      useTerminalStore.setState({ launchError: `无法配置浏览器 MCP：${String(error)}` });
      setBottomPanelTab("terminal");
      return;
    }
    const configArgs = browserConfig.map(value => `-c '${value.replace(/'/g, "''")}'`).join(" ");
    const profile = { ...codexBrowserProfile, command: `codex ${configArgs} --no-alt-screen` };
    const prompt = await readCodexBrowserMcpPrompt().catch(() => DEFAULT_BROWSER_MCP_PROMPT);
    if (await createSession(profile, workspace.rootPath, prompt, browserTabId)) {
      const id = useTerminalStore.getState().activeSessionId;
      setExitedSessions(prev => { const next = { ...prev }; delete next[id]; return next; });
      setBottomPanelTab("terminal");
    }
  };
  const terminalProfile = profiles.find(profile => profile.id === "shell") ?? { id: "shell", name: "终端", command: "" };
  const codexProfile = profiles.find(profile => profile.id === "codex"
    || /\bcodex\b/i.test(profile.command)
    || profile.name.toLowerCase() === "codex")
    ?? { id: "codex", name: "Codex", command: "codex" };
  const launchProfiles = [terminalProfile, codexProfile, ...profiles.filter(profile => profile !== terminalProfile && profile !== codexProfile)];
  const browserLaunchLabel = "打开 Codex 并打开新网页";
  if (isSnapshot) return <div className="flex flex-col h-full">
    <div className="flex items-center justify-between px-3 h-8 shrink-0 border-b border-ide-panel-border text-ui-sm/4"><span>历史快照 · 只读（终端已禁用）</span><PanelMinimizeButton panel="bottom" /></div>
    <div className="flex-1 min-h-0"><PanelErrorBoundary panelName="Git 面板"><GitPanel /></PanelErrorBoundary></div>
  </div>;

  return <div className="group/panel flex flex-col h-full">
    <div className="flex h-9 shrink-0 items-center justify-between border-b border-ide-panel-border bg-ide-tab-bg pr-2 text-ui-sm/4">
      <div className="bottom-panel-tabs flex h-full min-w-0 flex-1 items-stretch" onKeyDownCapture={handleTabKeyDown}>
        {gitInstalled && <button className={`${sessionTabClass} workbench-tab-width gap-2 px-3 ${activeTab === "git" ? "bg-ide-tab-active-bg text-ide-text-on-accent" : "text-ide-text-secondary hover:bg-ide-tab-hover hover:text-ide-text-on-accent"}`} onClick={() => setBottomPanelTab("git")}><GitBranch size={14} />版本控制</button>}
        <DndContext
          sensors={sensors}
          modifiers={[restrictSessionTabDrag]}
          collisionDetection={closestCenter}
          onDragStart={({ active }) => setDraggedSessionId(String(active.id))}
          onDragEnd={handleSessionDragEnd}
          onDragCancel={() => setDraggedSessionId(null)}
        >
          <div ref={setTabsRef} className="flex h-full w-max min-w-0 flex-[0_1_auto] items-stretch overflow-x-auto overflow-y-hidden" style={{ scrollbarWidth: "none" }}>
          <SortableContext items={sessions.map(session => session.id)} strategy={sessionSortingStrategy}>
          {sessions.map(session => {
          const isActive = activeTab === "terminal" && activeSessionId === session.id;

          const sessionLabel = sessionLabels[session.id];
          return <ContextMenu.Root key={session.id}><SessionTab id={session.id} pinned={!!session.isPinned}><ContextMenu.Trigger asChild>
             <div data-session-id={session.id} title={session.browserTabId ? sessionLabel : session.cwd || session.name} className={`${sessionTabClass} workbench-tab-width ${isActive ? "bg-ide-tab-active-bg text-ide-text-on-accent" : "text-ide-text-secondary hover:bg-ide-tab-hover hover:text-ide-text-on-accent"}`}>
             <button className={`${sessionTabLabelClass} ${session.isPinned ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"}`} onClick={() => { setActiveSessionId(session.id); setBottomPanelTab("terminal"); }}>
               <SessionTabLabel session={session} label={sessionLabel} exited={!!exitedSessions[session.id]} active={isActive} />
            </button>
             <button aria-label={`关闭 ${sessionLabel} 会话`} title={`关闭 ${sessionLabel} 会话`} className={`${sessionTabCloseClass} hover:bg-ide-hover hover:text-ide-text-on-accent active:bg-ide-selection-inactive ${isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}`} onClick={() => {
              removeSession(session.id);
              setExitedSessions(prev => { const next = { ...prev }; delete next[session.id]; return next; });
              if (sessions.length === 1 && gitInstalled) setBottomPanelTab("git");
            }}><X size={14} /></button>
            </div>
          </ContextMenu.Trigger></SessionTab>
          <ContextMenu.Portal>
            <ContextMenu.Content aria-label="终端标签操作" className="ide-menu w-48 text-ui-title" onClick={event => event.stopPropagation()}>
              {session.icon === "codex-browser" && <ContextMenu.Item className="ide-menu-item" onSelect={() => void (async () => {
                if (await createSession({ ...codexBrowserProfile, command: session.command }, session.cwd, undefined, session.browserTabId)) {
                  removeSession(session.id);
                  setBottomPanelTab("terminal");
                }
              })()}>开始新对话（保留网页）</ContextMenu.Item>}
              <ContextMenu.Item className="ide-menu-item" onSelect={() => toggleSessionPin(session.id)}>{session.isPinned ? "取消固定" : "固定"}</ContextMenu.Item>
              <ContextMenu.Separator className="h-px bg-ide-border my-1 mx-2" />
              <ContextMenu.Item className="ide-menu-item" onSelect={() => closeSessions(sessions.filter(item => item.id !== session.id && !item.isPinned).map(item => item.id))}>关闭其他</ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => closeSessions(sessions.slice(0, sessions.indexOf(session)).filter(item => !item.isPinned).map(item => item.id))}>关闭左侧</ContextMenu.Item>
              <ContextMenu.Item className="ide-menu-item" onSelect={() => closeSessions(sessions.slice(sessions.indexOf(session) + 1).filter(item => !item.isPinned).map(item => item.id))}>关闭右侧</ContextMenu.Item>
            </ContextMenu.Content>
          </ContextMenu.Portal>
          </ContextMenu.Root>
        })}
          </SortableContext>
          </div>
          <DragOverlay dropAnimation={null} className="pointer-events-none" style={{ maxWidth: tabsElement?.clientWidth }}>
            {draggedSession && <div aria-hidden="true" className={`${sessionTabClass} w-full cursor-grabbing bg-ide-tab-active-bg text-ui-sm/4 text-ide-text-on-accent shadow-popover opacity-90`}>
              <span className={sessionTabLabelClass}><SessionTabLabel session={draggedSession} label={sessionLabels[draggedSession.id]} exited={!!exitedSessions[draggedSession.id]} active /></span>
              <span className={sessionTabCloseClass}><X size={14} /></span>
            </div>}
          </DragOverlay>
        </DndContext>
        {hasTabOverflow && <DropdownMenu.Root>
          <DropdownMenu.Trigger className="flex h-full w-8 shrink-0 items-center justify-center text-ide-text-secondary hover:bg-ide-tab-hover hover:text-ide-text-on-accent" aria-label="显示所有面板标签" title="显示所有面板标签"><ChevronDown size={14} /></DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={4} className="ide-menu ide-menu-tab-list w-64">
              {gitInstalled && <DropdownMenu.Item className={`ide-menu-item ${activeTab === "git" ? "bg-ide-selection/30 text-ide-text-on-accent" : ""}`} onSelect={() => setBottomPanelTab("git")}>版本控制</DropdownMenu.Item>}
              {sessions.map(session => <DropdownMenu.Item key={session.id} title={session.browserTabId ? sessionLabels[session.id] : session.cwd || session.name} className={`ide-menu-item ${activeTab === "terminal" && activeSessionId === session.id ? "bg-ide-selection/30 text-ide-text-on-accent" : ""}`} onSelect={() => { setActiveSessionId(session.id); setBottomPanelTab("terminal"); }}>{sessionLabels[session.id]}</DropdownMenu.Item>)}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>}
        {launchProfiles.map((profile, index) => {
          const isCodex = index === 1;
          const name = profile.name.trim() || (isCodex ? "Codex" : "终端");
          const label = `启动 ${name}`;
          return <button key={isCodex ? "launch-codex" : `profile-${profile.id}`} type="button" title={label} aria-label={label} onClick={() => void addSession(profile)} className="flex h-full shrink-0 items-center gap-1.5 px-3 text-ide-text-secondary hover:bg-ide-tab-hover hover:text-ide-text-on-accent">
            <ToolIcon icon={getTerminalIcon(profile)} />
          </button>;
        })}
        {browserMcpEnabled && <button type="button" title={browserLaunchLabel} aria-label={browserLaunchLabel} onClick={() => void openCodexWithBrowser()} className="flex h-full shrink-0 items-center gap-1.5 px-2 text-ide-text-secondary hover:bg-ide-tab-hover hover:text-ide-text-on-accent">
          <CodexBrowserIcon className="h-3.5 w-3.5 shrink-0" />
        </button>}
        {autoReviewEnabled && <button type="button" title="审核 Codex 变更" aria-label="审核 Codex 变更" disabled={reviewing} onClick={() => void runCodexReview()} className="flex h-full shrink-0 items-center gap-1.5 px-3 text-ide-text-secondary enabled:hover:bg-ide-tab-hover enabled:hover:text-ide-text-on-accent disabled:cursor-wait disabled:opacity-50">
          <ClipboardCheck size={14} />
        </button>}
        <div className="h-full min-w-0 flex-1" />
      </div>
      <div className="flex gap-1 shrink-0">
        {activeTab === "terminal" && <label title="自动适应终端面板尺寸" className="flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-sm px-1 text-ide-text-secondary hover:bg-ide-hover hover:text-ide-text-on-accent opacity-0 group-hover/panel:opacity-100 transition-opacity">
          <input type="checkbox" aria-label="自动调整终端尺寸" checked={autoResizeTerminal} disabled={!activeSessionId || !!exitedSessions[activeSessionId]} onChange={event => setAutoResizeTerminal(event.target.checked)} className="h-3 w-3 accent-ide-accent disabled:cursor-not-allowed" />
          <span>自动</span>
        </label>}
        <PanelMinimizeButton panel="bottom" />
      </div>
    </div>
    {launchError && <div role="alert" className="flex items-center gap-2 px-3 py-2 text-ui-sm/4 text-ide-status-red">
      <span className="flex-1">{launchError}</span>
      <button onClick={onOpenTerminalSettings} className="underline shrink-0">修改配置</button>
      <button className="ide-compact-icon-button" onClick={clearLaunchError} aria-label="关闭错误提示"><X size={14} /></button>
    </div>}
    <div className="flex-1 min-h-0 overflow-hidden">
      {gitInstalled && (gitOpened || gitActive) && <div hidden={!gitActive} className="h-full">
        <PanelErrorBoundary panelName="Git 面板"><GitPanel active={gitActive} /></PanelErrorBoundary>
      </div>}
      {sessions.map(session => {
        const active = visible && activeTab === "terminal" && activeSessionId === session.id;
        return <TerminalSession key={session.id} session={session} active={active}
          focusRequest={active && focusRequest?.sessionId === session.id ? focusRequest : undefined}
          autoResize={autoResizeTerminal} onExit={handleExit} />;
      })}
    </div>
  </div>;
}
