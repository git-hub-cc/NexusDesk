import { useCallback, useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { DialogShell } from "@/components/DialogShell";
import { fsApi, type LocalHistoryEntry } from "@/utils/api";
import { flushPendingWrites, restoreLocalVersion, useWorkspaceStore } from "@/stores/workspaceStore";
import { EditableGitDiff } from "./EditableGitDiff";
import { isBinaryAsset } from "@/utils/assets";
import { samePath } from "@/utils/paths";

export function LocalHistoryDialog({ path, onClose }: { path: string; onClose: () => void }) {
  const [entries, setEntries] = useState<LocalHistoryEntry[]>([]);
  const [selected, setSelected] = useState<number>();
  const [patch, setPatch] = useState("");
  const [contents, setContents] = useState<[string, string]>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const writes = useRef(Promise.resolve());
  const diskVersion = useRef<string | undefined>(undefined);
  const load = useCallback(async () => {
    if (isBinaryAsset(path)) throw new Error("二进制文件不支持本地文本历史");
    await flushPendingWrites();
    const items = await fsApi.localHistory(path);
    setEntries(items); setSelected(items[0]?.id);
  }, [path]);
  useEffect(() => { let alive = true;
    void load().catch(e => { if (alive) setError(String(e)); }).finally(() => { if (alive) setLoading(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 当前值是请求计数器，卸载时递增以取消全部待返回结果。
    return () => { alive = false; request.current++; };
  }, [path, load]);
  useEffect(() => {
    const token = ++request.current;
    setPatch(""); setContents(undefined); setLoading(true);
    if (isBinaryAsset(path)) { setLoading(false); return; }
    if (selected === undefined) { setLoading(false); return; }
    void Promise.all([fsApi.historyContent(path, selected), fsApi.readFileSnapshot(path)])
      .then(async ([left, snapshot]) => {
        const diff = await fsApi.compareText(left, snapshot.content);
        if (token === request.current) { diskVersion.current = snapshot.version; setPatch(diff); setContents([left, snapshot.content]); }
      })
      .catch(e => { if (token === request.current) setError(String(e)); })
      .finally(() => { if (token === request.current) setLoading(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 选中项变化时使上一轮异步比较失效。
    return () => { request.current++; };
  }, [path, selected]);
  const restore = async () => {
    if (selected === undefined || busy) return;
    setBusy(true); setError("");
    try {
      const content = await fsApi.historyContent(path, selected);
      await restoreLocalVersion(path, content);
      await load();
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };

  const handleChange = (newContent: string) => {
    const state = useWorkspaceStore.getState();
    const tab = [...state.leftTabs, ...state.rightTabs].find(t => samePath(t.path, path)
      && !t.revision && !t.browser && !t.diffReadOnly && !t.diffStaged && !t.readOnly);
    if (tab) {
      const pane = state.leftTabs.includes(tab) ? "left" : "right";
      state.updateTabContent(tab.id, newContent, pane);
    } else {
      // 串行写入，避免较早的编辑覆盖较新的编辑。
      writes.current = writes.current.then(async () => {
        if (!diskVersion.current) throw new Error("请重新加载当前文件后再编辑");
        const result = await fsApi.writeFileSnapshot(path, newContent, diskVersion.current);
        diskVersion.current = result.version;
      })
        .catch(e => setError(String(e)));
    }
  };

  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogShell purpose="detail" className="history-dialog" aria-describedby="local-history-description">
      <div className="flex items-center gap-4 border-b border-ide-panel-border p-3 text-ui-title">
        <Dialog.Title>本地历史</Dialog.Title>
        <span className="flex-1 truncate" title={path}>{path}</span>
        <button disabled={selected === undefined || loading || busy} onClick={() => void restore()} className="shrink-0 rounded-sm ide-button ide-button-secondary px-3 py-1.5">恢复此版本</button>
        <Dialog.Close disabled={busy} aria-label="关闭" title="关闭" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm hover:bg-ide-hover disabled:cursor-not-allowed disabled:opacity-40"><X size={18} /></Dialog.Close>
      </div>
      <Dialog.Description id="local-history-description" className="px-3 py-2 text-ui-sm/4 text-ide-text-secondary">保留最近 30 天的保存记录。恢复时也会保留当前版本。</Dialog.Description>
      {error && <div role="alert" className="px-3 py-2 text-ide-status-red">{error}</div>}
      <div className="flex min-h-0 flex-1">
        <div className="w-56 shrink-0 overflow-auto border-r border-ide-panel-border" aria-label="历史版本">
          {!entries.length && <p className="p-3 text-ui-sm/4 text-ide-text-secondary">{loading ? "正在加载…" : "暂无本地历史记录。"}</p>}
          {entries.map(entry => <button key={entry.id} disabled={busy} aria-pressed={selected === entry.id} onClick={() => { setError(""); setSelected(entry.id); }} className={`block w-full px-3 py-2 text-left text-ui-sm/4 ${selected === entry.id ? "bg-ide-selection-subtle" : "hover:bg-ide-hover"}`}>
            {new Date(entry.created_at).toLocaleString()}<span className="ml-2 text-ide-text-muted">#{entry.id}</span>
          </button>)}
        </div>
        <div className="relative min-w-0 flex-1">{loading ? <p className="p-4 text-ui-title">正在加载…</p> : <EditableGitDiff key={`${path}:${selected}`} path={path} patch={patch} contents={contents} title={path} labels={["历史版本", "当前文件"]} onChange={handleChange} />}</div>
      </div>
    </DialogShell>
  </Dialog.Root>;
}
