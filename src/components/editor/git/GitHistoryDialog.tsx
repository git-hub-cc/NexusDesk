import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { gitApi, type TextEncoding } from "@/utils/api";
import { GitDiffEditor } from "./GitDiffEditor";
import { canReadAsText, isBinaryAsset } from "@/utils/assets";
import { Undo2, X } from "lucide-react";
import { confirmAction } from "@/utils/dialogs";
import { restoreLocalVersion } from "@/stores/workspaceStore";
import { pathName, samePath } from "@/utils/paths";

type History = Awaited<ReturnType<typeof gitApi.pathHistory>>;

export function GitHistoryDialog({ path, directory, onClose }: { path: string; directory: boolean; onClose: () => void }) {
  const [history, setHistory] = useState<History>();
  const [selected, setSelected] = useState("");
  const [preview, setPreview] = useState<{ commit: string; path: string }>();
  const [patch, setPatch] = useState("");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(100);
  const [loading, setLoading] = useState(true);
  const [diffLoading, setDiffLoading] = useState(false);
  const [error, setError] = useState("");
  const [diffError, setDiffError] = useState("");
  const [log, setLog] = useState<Awaited<ReturnType<typeof gitApi.log>>>([]);
  const [operationError, setOperationError] = useState("");
  const [restoredCommit, setRestoredCommit] = useState("");
  const [busy, setBusy] = useState(false);
  const [encoding, setEncoding] = useState<TextEncoding | "">("");
  const entry = history?.entries.find(item => item.commit.id === selected);
  const commit = log.find(item => item.id === selected);
  const entryFile = !directory && history ? entry?.changes.find(change =>
    samePath(`${history.root.replace(/[/\\]+$/, "")}/${change.path}`, path)) : undefined;
  const file = preview?.commit === selected ? preview.path : entryFile?.path ?? entry?.changes[0]?.path ?? "";
  const showRestore = !directory && canReadAsText(path);
  const hasVersion = showRestore && !!entryFile && entryFile.status !== "删除";
  const canRestore = hasVersion && file === entryFile.path && !loading && !busy;
  useEffect(() => {
    let alive = true;
    setLoading(true); setError("");
    void gitApi.pathHistory(path, limit).then(result => {
      if (!alive) return;
      setHistory(result);
      setSelected(previous => result.entries.some(item => item.commit.id === previous) ? previous : result.entries[0]?.commit.id ?? "");
      void gitApi.log(result.root, 2000).then(items => { if (alive) setLog(items); });
    }).catch(e => { if (alive) setError(String(e)); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [path, limit]);
  async function restoreSelected() {
    if (!canRestore || !history) return;
    setBusy(true); setOperationError(""); setRestoredCommit("");
    try {
      await restoreLocalVersion(path, currentEncoding => gitApi.revisionText(history.root, selected, file, encoding || currentEncoding));
      setRestoredCommit(selected);
    } catch (e) {
      const message = String(e);
      setOperationError(message.startsWith("TEXT_ENCODING: ") ? `${message.slice("TEXT_ENCODING: ".length)}，请尝试选择历史版本编码。` : message);
    } finally { setBusy(false); }
  }
  async function undoSelected() {
    if (!commit?.isHead || busy) return;
    const pushed = commit.pushed;
    if (!await confirmAction(pushed
      ? `撤销已推送的提交 ${commit.id.slice(0, 8)}？这会重写远程分支历史，并将提交内容恢复为工作区更改。`
      : `撤销提交 ${commit.id.slice(0, 8)}？提交会从当前分支移除，文件更改会保留在暂存区。`,
    { title: pushed ? "撤销并推送" : "撤销本地提交", confirmLabel: pushed ? "撤销并推送" : "撤销提交", cancelLabel: "取消" })) return;
    if (pushed && !await confirmAction("继续会强制更新远程分支并删除该提交；请确认团队已协调并接受此风险。", { title: "确认强制更新远程", confirmLabel: "确认撤销并强推", cancelLabel: "取消", defaultAction: "cancel" })) return;
    setBusy(true); setOperationError("");
    try {
      if (pushed) await gitApi.undoPushedCommit(history!.root, commit.id);
      else await gitApi.undoCommit(history!.root, commit.id);
      onClose();
    } catch (e) { setOperationError(String(e)); } finally { setBusy(false); }
  }
  useEffect(() => {
    let alive = true;
    setPatch(""); setDiffError("");
    if (!history || !selected || !file) { setDiffLoading(false); return; }
    setDiffLoading(true);
    if (isBinaryAsset(file)) { setPatch("Binary files are not shown as text"); setDiffLoading(false); return; }
    void gitApi.revisionDiff(history.root, selected, file).then(value => { if (alive) setPatch(value); })
      .catch(e => { if (alive) setDiffError(String(e)); }).finally(() => { if (alive) setDiffLoading(false); });
    return () => { alive = false; };
  }, [history, selected, file]);
  const term = query.trim().toLowerCase();
  const filtered = history?.entries.filter(({ commit }) => `${commit.id} ${commit.author} ${commit.message}`.toLowerCase().includes(term)) ?? [];
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogShell purpose="detail" className="history-dialog" aria-describedby="git-history-description">
      <div className="flex items-center gap-4 p-3 border-b border-ide-panel-border text-ui-title">
        <Dialog.Title className="shrink-0">Git 历史</Dialog.Title>
        <span className="truncate flex-1" title={path}>{path}</span>
        {showRestore && <button type="button" disabled={!canRestore} onClick={() => void restoreSelected()} className="min-w-0 truncate rounded-sm ide-button ide-button-secondary px-3 py-1.5" title={`恢复 ${pathName(path)} 到此版本`}>恢复 {pathName(path)} 到此版本</button>}
        {commit?.isHead && <button type="button" disabled={busy} onClick={() => void undoSelected()} className="flex items-center gap-1 px-2 py-1 enabled:hover:bg-ide-hover disabled:opacity-40"><Undo2 size={14} />撤销</button>}
        <Dialog.Close disabled={busy} aria-label="关闭" title="关闭" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm enabled:hover:bg-ide-hover disabled:cursor-not-allowed disabled:opacity-40"><X size={14} /></Dialog.Close>
      </div>
      <Dialog.Description id="git-history-description" className="px-3 py-2 text-ui-sm/4 text-ide-text-secondary">当前分支中影响所选路径的提交 · F7 / Shift+F7 跳转差异{showRestore && " · 恢复文本版本时会保留覆盖前的本地历史"}</Dialog.Description>
      {hasVersion && <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-ui-sm/4 text-ide-text-secondary">
        <label className="flex items-center gap-2">历史版本编码
          <select className="ide-control p-1" value={encoding} disabled={busy} onChange={event => setEncoding(event.target.value as TextEncoding | "")}>
            <option value="">自动（优先识别 BOM）</option>
            <option value="utf8">UTF-8</option>
            <option value="gb18030">GB18030</option>
            <option value="utf16LeNoBom">UTF-16 LE</option>
            <option value="utf16BeNoBom">UTF-16 BE</option>
          </select>
        </label>
        {file !== entryFile.path && <span>请切回 {pathName(path)} 的差异以恢复此版本。</span>}
      </div>}
      {error && <p role="alert" tabIndex={-1} data-allow-text-selection className="p-3 text-ide-status-red select-text">{error}</p>}
      {operationError && <p role="alert" tabIndex={-1} data-allow-text-selection className="p-3 text-ide-status-red select-text">{operationError}</p>}
      {restoredCommit && <p role="status" className="px-3 pb-2 text-ui-sm/4 text-ide-text-secondary">已恢复到版本 {restoredCommit.slice(0, 8)}。</p>}
      <div className="flex min-h-0 flex-1">
        <div className="w-56 shrink-0 min-h-0 flex flex-col border-r border-ide-panel-border">
          <input aria-label="搜索提交" placeholder="搜索提交、作者或哈希…" value={query} onChange={e => setQuery(e.target.value)} className="ide-control m-2 min-w-0 p-2 text-ui-sm/4" />
          <div className="min-h-0 flex-1 overflow-auto" aria-label="提交历史">
            {filtered.map(({ commit }) => <button key={commit.id} disabled={busy} data-allow-text-selection aria-pressed={commit.id === selected} onClick={event => {
              const selection = window.getSelection();
              if (event.detail !== 0 && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
              if (commit.id !== selected) setPreview(undefined);
              setSelected(commit.id);
            }} className={`block w-full select-text px-3 py-2 text-left text-ui-sm/4 ${commit.id === selected ? "bg-ide-selection-subtle" : "enabled:hover:bg-ide-hover"}`}>
              <div className="truncate" title={commit.message}>{commit.message.split("\n")[0]}</div>
              <div className="mt-1 truncate text-ide-text-secondary" title={commit.author}>{commit.author}<span className="ml-2 text-ide-text-muted">{commit.id.slice(0, 8)}</span></div>
              <div className="mt-1 text-ide-text-muted">{new Date(commit.time * 1000).toLocaleString()}</div>
            </button>)}
            {!filtered.length && !loading && !error && <p className="p-3 text-ui-sm/4 text-ide-text-secondary">{term ? "没有匹配的提交" : "暂无影响此路径的 Git 提交"}</p>}
            {loading && <p role="status" className="p-3 text-ui-sm/4">正在加载…</p>}
          </div>
          {!!history?.entries.length && history.entries.length >= limit && limit < 2000 && <button disabled={loading || busy} onClick={() => setLimit(value => value + 100)} className="p-2 text-ui-sm/4 disabled:opacity-40">加载更多</button>}
        </div>
        <div className="flex flex-col flex-1 min-w-0">
          {entry && <>
            <div className="shrink-0 border-b border-ide-panel-border p-3 text-ui-sm/4">
              <textarea
                key={entry.commit.id}
                aria-label="历史提交说明"
                value={entry.commit.message}
                readOnly
                rows={3}
                className="block w-full resize-none ide-control p-2"
              />
              <div data-allow-text-selection className="mt-2 select-text text-ide-text-secondary">{entry.commit.id}</div>
            </div>
            <div className="max-h-32 overflow-auto border-b border-ide-panel-border" aria-label="受影响文件">{entry.changes.map(change => <button key={change.path} disabled={busy} aria-pressed={file === change.path} onClick={() => setPreview({ commit: selected, path: change.path })} className={`block w-full text-left px-3 py-1 text-ui-sm/4 ${file === change.path ? "bg-ide-selection-subtle" : "enabled:hover:bg-ide-hover"}`}><span className="mr-3 text-ide-text-secondary">{change.status}</span>{change.path}</button>)}</div>
          </>}
          <div className="relative flex-1 min-h-0">
            {diffError ? <p role="alert" tabIndex={-1} data-allow-text-selection className="p-3 text-ide-status-red select-text">{diffError}</p> : diffLoading ? <p role="status" className="p-3 text-ui-sm/4">正在加载差异…</p> : file && entry ? <GitDiffEditor key={`${selected}:${file}`} patch={patch} title={file} staged={false} labels={[entry.commit.parents[0]?.slice(0, 8) ?? "空版本", selected.slice(0, 8)]} /> : <p className="p-4 text-ui-sm/4 text-ide-text-secondary">选择提交查看差异</p>}
          </div>
        </div>
      </div>
    </DialogShell>
  </Dialog.Root>;
}
