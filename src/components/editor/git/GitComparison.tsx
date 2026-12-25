import { useCallback, useEffect, useRef, useState } from "react";
import { gitApi } from "@/utils/api";
import { canCompareAsText } from "@/utils/assets";
import { isSnapshot } from "@/features/workspace/utils/snapshot";
import { flushPendingWrites, useWorkspaceStore, type Tab } from "@/stores/workspaceStore";
import { EditableGitDiff } from "./EditableGitDiff";
import { GitDiffEditor } from "./GitDiffEditor";

let navigationToken = 0;

export function GitComparison({ tab, pane, onChange }: { tab: Tab; pane: "left" | "right"; onChange: (text: string) => void }) {
  const navigating = useRef(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(0);
  const [unavailableDirections, setUnavailableDirections] = useState<ReadonlySet<number>>(() => new Set());
  const navigationGeneration = useRef(0);
  const invalidateNavigation = useCallback(() => {
    navigationGeneration.current++;
    setUnavailableDirections(directions => directions.size ? new Set() : directions);
    setNotice(message => message === "已是第一处差异" || message === "已是最后一处差异" ? "" : message);
  }, []);
  const displayed = useRef<{ left: string; right: string } | null>(null);
  useEffect(() => {
    const context = tab.diffContext;
    if (!context || tab.revision || isSnapshot) return;
    let generation = 0;
    const refresh = async (event: Event) => {
      if (event instanceof CustomEvent && event.detail !== context.root) return;
      invalidateNavigation();
      if (tab.isDirty || tab.saveError) return;
      const request = ++generation;
      const mode = tab.diffStaged ? "staged" : "local";
      try {
        const patch = await gitApi.diff(context.root, context.path, mode);
        if (request !== generation) return;
        const readOnly = /^deleted file mode /m.test(patch) || (tab.diffStaged &&
          (await gitApi.status(context.root)).some(file => file.path === context.path && file.unstaged));
        if (request !== generation) return;
        let reload = !!readOnly !== !!tab.diffReadOnly;
        if (!readOnly && displayed.current && !/^(?:Binary files |GIT binary patch)/m.test(patch)) {
          const snapshot = await gitApi.comparisonSnapshot(context.root, context.path, mode);
          if (request !== generation) return;
          reload = snapshot.left !== displayed.current?.left || snapshot.content !== displayed.current?.right
            || snapshot.version !== tab.diskVersion;
        }
        if (!reload && patch === tab.diff) return;
        const update = (tabs: Tab[]) => tabs.map(item => item === tab && !item.isDirty
          ? { ...item, diff: patch, diffReadOnly: !!readOnly, reloadToken: (item.reloadToken ?? 0) + Number(reload) } : item);
        useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
      } catch (error) { if (request === generation) setNotice(String(error)); }
    };
    window.addEventListener("workspace-status-refresh", refresh);
    window.addEventListener("git-comparison-refresh", refresh);
    return () => {
      generation++;
      window.removeEventListener("workspace-status-refresh", refresh);
      window.removeEventListener("git-comparison-refresh", refresh);
    };
  }, [tab, invalidateNavigation]);
  const boundary = async (direction: number) => {
    const context = tab.diffContext;
    if (!context || navigating.current || unavailableDirections.has(direction)) return;
    navigating.current = true; setBusy(direction); setNotice("");
    try {
      await flushPendingWrites();
      const generation = navigationGeneration.current;
      const staged = !!tab.diffStaged;
      const files = tab.revision ? await gitApi.revisionChanges(context.root, tab.revision)
        : (await gitApi.status(context.root)).filter(file => !file.conflict && (file.staged || (!staged && file.unstaged)));
      const ordered = files.filter(file => canCompareAsText(file.path)).sort((a, b) => a.path.localeCompare(b.path));
      const current = ordered.findIndex(file => file.path === context.path);
      // 在同一比较范围内继续，不循环回到第一个文件。
      const candidates = current >= 0 ? (direction > 0 ? ordered.slice(current + 1) : ordered.slice(0, current).reverse())
        : ordered.filter(file => direction > 0 ? file.path.localeCompare(context.path) > 0 : file.path.localeCompare(context.path) < 0).sort((a, b) => direction * a.path.localeCompare(b.path));
      const match = candidates.length ? await gitApi.findTextDiff(context.root, candidates.map(file => file.path), staged ? "staged" : "local", tab.revision) : null;
      const store = useWorkspaceStore.getState();
      if ((pane === "left" ? store.activeLeftTabId : store.activeRightTabId) !== tab.id || store.rootPath !== context.root) return;
      if (match) {
        const [path, patch] = match;
        const file = candidates.find(file => file.path === path)!;
        store.setFocusedPane(pane);
        store.openTab({
          id: tab.revision ? `git-revision:${context.root}:${tab.revision}:${file.path}` : `git-diff:${context.root}:${file.path}:${staged ? "staged" : "local"}`,
          path: !tab.revision && "worktreePath" in file && typeof file.worktreePath === "string" ? file.worktreePath : file.path,
          title: `${file.path.split("/").pop()} ${tab.revision ? `@${tab.revision.slice(0, 8)}` : staged ? "(已暂存)" : "(本地更改)"}`,
          diff: patch, diffStaged: staged, diffReadOnly: file.status === "删除" || (staged && "unstaged" in file && file.unstaged === true), revision: tab.revision,
          diffLabels: tab.diffLabels, diffContext: { root: context.root, path: file.path },
          diffEntry: { edge: direction > 0 ? "first" : "last", token: ++navigationToken },
        });
        return;
      }
      if (generation !== navigationGeneration.current) return;
      setUnavailableDirections(directions => new Set(directions).add(direction));
      setNotice(direction > 0 ? "已是最后一处差异" : "已是第一处差异");
    } catch (error) { setNotice(String(error)); }
    finally { navigating.current = false; setBusy(0); }
  };
  const editable = !isSnapshot && !tab.readOnly && !tab.revision && (!tab.diffStaged || !!tab.diffContext) && !tab.diffReadOnly && !/^(?:Binary files |GIT binary patch)/m.test(tab.diff ?? "");
  const props = { patch: tab.diff ?? "", title: tab.title, labels: tab.diffLabels ?? (tab.diffStaged ? ["HEAD · 提交前", "暂存区 · 即将提交"] as [string, string] : ["HEAD · 最近提交", "工作区 · 当前文件"] as [string, string]), initialEdge: tab.diffEntry?.edge,
    onBoundary: tab.diffContext ? boundary : undefined, navigationBusy: busy !== 0, unavailableDirections };
  const navigationNotice = busy ? (busy > 0 ? "正在查找下一处差异…" : "正在查找上一处差异…") : notice;
  return <>
    {editable ? <EditableGitDiff key={tab.reloadToken ?? 0} {...props} path={tab.path}
      saveStatus={tab.isDirty ? "正在自动保存…" : tab.diffStaged ? "已自动保存 · 本地文件和暂存区同步" : "已自动保存"}
      saveError={tab.saveError}
      loadSnapshot={tab.diffContext ? async () => {
        const context = tab.diffContext!;
        const snapshot = await gitApi.comparisonSnapshot(context.root, context.path, tab.diffStaged ? "staged" : "local");
        const update = (tabs: Tab[]) => tabs.map(item => item.id === tab.id
          ? { ...item, path: snapshot.path, diffIndexVersion: tab.diffStaged ? snapshot.indexVersion : undefined } : item);
        useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
        return snapshot;
      } : undefined}
      initialContent={tab.isDirty ? tab.content : undefined} onChange={content => {
        if (displayed.current) displayed.current.right = content;
        invalidateNavigation();
        onChange(content);
      }} onLoad={snapshot => {
      if ("left" in snapshot && typeof snapshot.left === "string") {
        displayed.current = { left: snapshot.left, right: tab.isDirty ? tab.content ?? snapshot.content : snapshot.content };
      }
      const update = (tabs: Tab[]) => tabs.map(item => item.id === tab.id && !item.isDirty
        ? { ...item, content: snapshot.content, diskVersion: snapshot.version } : item);
      useWorkspaceStore.setState(state => ({ leftTabs: update(state.leftTabs), rightTabs: update(state.rightTabs) }));
    }} /> : <GitDiffEditor {...props} staged={!!tab.diffStaged} />}
    {navigationNotice && <div role="status" className="git-diff-navigation-notice" onClick={() => setNotice("")}>{navigationNotice}</div>}
  </>;
}
