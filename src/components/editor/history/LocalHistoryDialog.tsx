import { useCallback, useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { DialogShell } from "@/components/DialogShell";
import { fsApi, type LocalHistoryEntry, type TextSnapshot } from "@/utils/api";
import { flushPendingWrites, readOpenFileSnapshot, restoreLocalVersion, useWorkspaceStore } from "@/stores/workspaceStore";
import { EditableGitDiff } from "../git/EditableGitDiff";
import { isBinaryAsset } from "@/utils/assets";
import { samePath } from "@/utils/paths";

export function LocalHistoryDialog({ path, onClose }: { path: string; onClose: () => void }) {
  const [entries, setEntries] = useState<LocalHistoryEntry[]>([]);
  const [selected, setSelected] = useState<number>();
  const [patch, setPatch] = useState("");
  const [contents, setContents] = useState<[string, string]>();
  const [error, setError] = useState("");
  const [listLoading, setListLoading] = useState(true);
  const [contentLoading, setContentLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const listRequest = useRef(0);
  const selectedVersion = useRef<number | undefined>(undefined);
  const writes = useRef(Promise.resolve());
  const disk = useRef<Pick<TextSnapshot, "version" | "encoding">>({});
  const selectVersion = useCallback((id: number | undefined) => {
    const token = ++request.current;
    selectedVersion.current = id;
    setSelected(id); setError(""); setContents(undefined); setPatch("");
    setContentLoading(id !== undefined);
    if (id === undefined) return;
    void Promise.all([fsApi.historyContent(path, id), readOpenFileSnapshot(path)])
      .then(async ([left, snapshot]) => {
        if (token !== request.current) return;
        const diff = await fsApi.compareText(left, snapshot.content);
        if (token !== request.current) return;
        disk.current = snapshot;
        setPatch(diff); setContents([left, snapshot.content]);
      })
      .catch(e => { if (token === request.current) setError(String(e)); })
      .finally(() => { if (token === request.current) setContentLoading(false); });
  }, [path]);
  const load = useCallback(async (background = false) => {
    const token = ++listRequest.current;
    if (!background) setListLoading(true);
    try {
      if (isBinaryAsset(path)) throw new Error("二进制文件不支持本地文本历史");
      if (!background) await flushPendingWrites();
      const items = await fsApi.localHistory(path);
      if (token !== listRequest.current) return;
      setEntries(items);
      if (!background || !items.some(item => item.id === selectedVersion.current)) {
        selectVersion(items[0]?.id);
      }
    } catch (e) {
      if (token === listRequest.current) setError(String(e));
    } finally {
      if (token === listRequest.current) setListLoading(false);
    }
  }, [path, selectVersion]);
  useEffect(() => {
    let disposed = false;
    const requests = [request, listRequest];
    const subscription = listen<string[]>("local-history-changed", ({ payload }) => {
      if (!disposed && payload.some(changed => samePath(changed, path))) void load(true);
    }).catch(console.error);
    void load();
    return () => {
      disposed = true;
      for (const counter of requests) counter.current++;
      void subscription.then(unlisten => unlisten?.());
    };
  }, [load, path]);
  const loading = listLoading || contentLoading;
  const canRestore = selected !== undefined && !!contents && !loading && !busy;
  const restore = async () => {
    if (!canRestore) return;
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
        const { version, encoding } = disk.current;
        if (!version) throw new Error("请重新加载当前文件后再编辑");
        disk.current = await fsApi.writeFileSnapshot(path, newContent, version, { sourceEncoding: encoding });
      })
        .catch(e => setError(String(e)));
    }
  };

  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogShell purpose="detail" className="history-dialog" aria-describedby="local-history-description">
      <div className="flex items-center gap-4 border-b border-ide-panel-border p-3 text-ui-title">
        <Dialog.Title>本地历史</Dialog.Title>
        <span className="flex-1 truncate" title={path}>{path}</span>
        <button disabled={!canRestore} onClick={() => void restore()} className="shrink-0 rounded-sm ide-button ide-button-secondary px-3 py-1.5">恢复此版本</button>
        <Dialog.Close disabled={busy} aria-label="关闭" title="关闭" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm enabled:hover:bg-ide-hover disabled:cursor-not-allowed disabled:opacity-40"><X size={14} /></Dialog.Close>
      </div>
      <Dialog.Description id="local-history-description" className="px-3 py-2 text-ui-sm/4 text-ide-text-secondary">保留最近 30 天的文本版本。恢复时也会保留当前版本。</Dialog.Description>
      {error && <div role="alert" className="px-3 py-2 text-ide-status-red">{error}</div>}
      <div className="flex min-h-0 flex-1">
        <div className="w-56 shrink-0 overflow-auto border-r border-ide-panel-border" aria-label="历史版本">
          {entries.map(entry => <button key={entry.id} disabled={busy || listLoading} aria-pressed={selected === entry.id} onClick={() => {
            if (selected !== entry.id || (!contents && !contentLoading)) selectVersion(entry.id);
          }} className={`block w-full px-3 py-2 text-left text-ui-sm/4 ${selected === entry.id ? "bg-ide-selection-subtle" : "enabled:hover:bg-ide-hover"}`}>
            {new Date(entry.created_at).toLocaleString()}<span className="ml-2 text-ide-text-muted">#{entry.id}</span>
            {entry.external && <span className="ml-2 text-ide-text-muted">外部修改</span>}
          </button>)}
        </div>
        <div className="relative min-w-0 flex-1">
          {loading ? <p className="p-4 text-ui-title">正在加载…</p>
            : contents ? <EditableGitDiff key={`${path}:${selected}`} path={path} patch={patch} contents={contents} title={path} labels={["历史版本", "当前文件"]} onChange={handleChange} />
            : !error && <p className="p-4 text-ui-sm/4 text-ide-text-secondary">暂无本地历史记录。</p>}
        </div>
      </div>
    </DialogShell>
  </Dialog.Root>;
}
