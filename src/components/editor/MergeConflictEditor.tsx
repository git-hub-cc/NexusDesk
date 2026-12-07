import { useState } from "react";
import { Check } from "lucide-react";
import { fsApi, gitApi } from "@/utils/api";
import type { Tab } from "@/stores/workspaceStore";

export function MergeConflictEditor({ tab }: { tab: Tab }) {
  const conflict = tab.mergeConflict!;
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState(tab.content ?? "");
  const accept = (text: string) => setResult(text);
  const save = async () => {
    setSaving(true); setNotice("");
    try {
      const fullPath = await gitApi.worktreeFilePath(conflict.root, tab.path);
      await fsApi.writeFile(fullPath, result);
      await gitApi.resolveConflict(conflict.root, tab.path);
      setNotice("已保存并标记为已解决");
    } catch (error) { setNotice(String(error)); }
    finally { setSaving(false); }
  };
  const lines = (text: string) => text.split("\n");
  const remote = lines(conflict.theirs);
  const local = lines(conflict.ours);
  const base = lines(conflict.base);
  const remoteChanged = changedLines(base, remote);
  const localChanged = changedLines(base, local);
  const remoteConflict = new Set([...remoteChanged].filter(index => localChanged.has(index) && remote[index] !== local[index]));
  const localConflict = new Set([...localChanged].filter(index => remoteChanged.has(index) && remote[index] !== local[index]));
  return <div className="absolute inset-0 flex min-h-0 flex-col">
    <div className="workspace-toolbar flex flex-wrap items-center gap-2 border-b border-ide-panel-border px-3 py-2 text-ui-sm/4">
      <strong className="min-w-0 flex-1 truncate">合并冲突 · {tab.path}</strong>
      <button className="ide-button ide-button-secondary rounded-sm px-2 py-1" onClick={() => accept(conflict.theirs)}>全部采用远程</button>
      <button className="ide-button ide-button-secondary rounded-sm px-2 py-1" onClick={() => accept(conflict.ours)}>全部采用本地</button>
      <button disabled={saving} className="ide-button ide-button-primary flex items-center gap-1 rounded-sm px-2 py-1" onClick={() => void save()}><Check size={14} />保存并标记已解决</button>
    </div>
    <div className="grid min-h-0 flex-1 grid-cols-3 divide-x divide-ide-panel-border">
      {(["远程版本", "本地版本"] as const).map((label, column) => <section key={label} className="flex min-w-0 min-h-0 flex-col">
        <h3 className={`shrink-0 border-b border-ide-panel-border px-3 py-2 text-ui-sm/4 ${column ? "text-ide-info" : "text-ide-success"}`}>{label}</h3>
        <div tabIndex={0} aria-label={`${label}，可选择并复制文本`} className="min-h-0 flex-1 overflow-auto font-mono text-ui-sm/4 leading-[var(--ide-diff-line-height)] select-text" data-allow-text-selection>
          {(column ? local : remote).map((line, index) => <div key={index} className={`flex min-h-[var(--ide-diff-line-height)] whitespace-pre ${(column ? localConflict : remoteConflict).has(index) ? column ? "git-diff-removed" : "git-diff-added" : ""}`}><span className="sticky left-0 w-12 shrink-0 border-r border-ide-panel-border bg-ide-bg pr-2 text-right text-ide-text-muted select-none">{index + 1}</span><code className="px-2">{line || " "}</code></div>)}
        </div>
      </section>)}
      <section className="flex min-w-0 min-h-0 flex-col">
        <h3 className="shrink-0 border-b border-ide-panel-border px-3 py-2 text-ui-sm/4 text-ide-status-yellow">合并结果 · 可编辑</h3>
        <textarea aria-label="合并结果" value={result} onChange={event => accept(event.target.value)} className="min-h-0 flex-1 resize-none bg-ide-bg p-3 font-mono text-ui-sm/4 leading-[var(--ide-diff-line-height)] outline-none" />
      </section>
    </div>
    {notice && <div role="status" className="border-t border-ide-panel-border px-3 py-1 text-ui-sm/4 text-ide-status-green">{notice}</div>}
  </div>;
}

function changedLines(base: string[], version: string[]) {
  const changed = new Set<number>();
  const length = Math.max(base.length, version.length);
  for (let index = 0; index < length; index++) {
    if (base[index] !== version[index]) changed.add(index);
  }
  return changed;
}
