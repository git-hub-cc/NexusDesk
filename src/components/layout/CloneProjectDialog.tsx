import * as Dialog from "@radix-ui/react-dialog";
import { DialogShell } from "@/components/DialogShell";
import { OperationProgress } from "@/components/OperationProgress";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { fsApi, gitApi, type GitCloneAuth, type GitProvider, type GitRepository } from "@/utils/api";
import { getProjectSaveLocation, rememberProjectSaveLocation } from "@/features/workspace/utils/projectLocation";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { validateEntryName } from "@/components/explorer/CreateNameDialog";
import { settingsStorage } from "@/utils/globalSettings";

function savedProvider(): GitProvider {
  const value = settingsStorage.getItem("nexusdesk.git.provider");
  return value === "gitlab" || value === "gitee" ? value : "github";
}

interface CloneProjectDialogProps {
  onClone: (requestId: string, url: string, targetPath: string, auth?: GitCloneAuth, onCloned?: () => void) => Promise<void>;
  onClose: () => void;
}

function nameFromUrl(value: string) {
  const clean = value.trim().replace(/[?#].*$/, "").replace(/\/$/, "");
  return clean.split(/[/:\\]/).filter(Boolean).pop()?.replace(/\.git$/i, "") ?? "";
}

export function CloneProjectDialog({ onClone, onClose }: CloneProjectDialogProps) {
  const id = useId();
  const urlInput = useRef<HTMLInputElement>(null);
  const working = useRef(false);
  const activeRequest = useRef<string | null>(null);
  const cancelRequested = useRef(false);
  const [canCancel, setCanCancel] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [location, setLocation] = useState("");
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [error, setError] = useState("");
  const root = useWorkspaceStore(state => state.rootPath);
  const credentialsEdited = useRef(false);
  const [provider, setProvider] = useState<GitProvider>(savedProvider);
  const [token, setToken] = useState(() => settingsStorage.getItem(`nexusdesk.git.${savedProvider()}Token`) || "");
  const [repositories, setRepositories] = useState<GitRepository[]>([]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState("");

  useEffect(() => { void getProjectSaveLocation().then(setLocation).catch(() => {}); }, []);

  useEffect(() => {
    let active = true;
    if (root && !root.startsWith("sftp://") && !settingsStorage.getItem(`nexusdesk.git.${savedProvider()}Token`)) {
      void gitApi.settings(root).then(settings => {
        if (!active || credentialsEdited.current || !settings.token) return;
        const host = /^https:\/\/([^/]+)/i.exec(settings.remote)?.[1]?.toLowerCase();
        const savedProvider = host === "github.com" ? "github" : host === "gitlab.com" ? "gitlab" : host === "gitee.com" ? "gitee" : null;
        if (savedProvider) {
          const savedToken = settingsStorage.getItem(`nexusdesk.git.${savedProvider}Token`) ?? settings.token;
          setProvider(savedProvider); setToken(savedToken);
          settingsStorage.setItem("nexusdesk.git.provider", savedProvider);
          settingsStorage.setItem(`nexusdesk.git.${savedProvider}Token`, savedToken);
        }
      }).catch(() => { /* 未配置 Git 设置的项目也可以克隆仓库。 */ });
    }
    return () => { active = false; };
  }, [root]);

  useEffect(() => {
    let active = true;
    setRepositories([]); setListError(""); setLoaded(false);
    setLoading(!!token.trim());
    const timer = window.setTimeout(() => {
      if (!token.trim()) return;
      void gitApi.listRepositories(provider, token.trim()).then(values => {
        if (active) { setRepositories(values); setLoaded(true); }
      }).catch(cause => { if (active) setListError(String(cause)); })
        .finally(() => { if (active) setLoading(false); });
    }, 600);
    return () => { active = false; window.clearTimeout(timer); };
  }, [provider, token, refresh]);

  const visibleRepositories = repositories.filter(repository => repository.fullName.toLowerCase().includes(filter.trim().toLowerCase()));
  const parent = location.trim();
  const projectName = name.trim();
  const separator = parent.includes("\\") ? "\\" : "/";
  const targetPath = parent && projectName
    ? `${parent}${/[/\\]$/.test(parent) ? "" : separator}${projectName}` : "";

  const updateUrl = (value: string) => {
    setUrl(value);
    if (!name || name === nameFromUrl(url)) setName(nameFromUrl(value));
    setError("");
  };

  const browse = async () => {
    if (working.current) return;
    try {
      const selected = await fsApi.openFolderDialog(location);
      if (selected) { setLocation(selected); rememberProjectSaveLocation(selected); setError(""); }
    } catch (cause) {
      setError(`选择目录失败：${String(cause)}`);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (working.current) return;
    if (!url.trim()) { setError("请输入 Git 仓库链接"); urlInput.current?.focus(); return; }
    const invalid = !projectName ? "请输入项目名称" : validateEntryName(projectName);
    if (invalid) { setError(invalid); return; }
    if (!parent || !/^(?:[a-z]:[/\\]|\/|\\\\[^\\]+\\[^\\]+)/i.test(parent)) {
      setError("请选择或输入完整的保存目录路径"); return;
    }
    working.current = true;
    const requestId = crypto.randomUUID();
    activeRequest.current = requestId;
    cancelRequested.current = false;
    setCanCancel(true);
    setBusy(true);
    setStage("正在克隆仓库");
    setError("");
    try {
      await onClone(requestId, url.trim(), targetPath, token.trim() ? { token: token.trim(), provider } : undefined, () => {
        activeRequest.current = null;
        setCanCancel(false);
        setCanceling(false);
        setStage("正在打开项目");
      });
      onClose();
    } catch (cause) {
      setError(`克隆失败：${String(cause)}`);
    } finally {
      working.current = false;
      activeRequest.current = null;
      setCanCancel(false);
      setCanceling(false);
      setBusy(false);
    }
  };

  const cancelClone = async () => {
    const requestId = activeRequest.current;
    if (!requestId || cancelRequested.current) return;
    cancelRequested.current = true;
    setCanceling(true);
    setStage("正在取消克隆");
    try {
      while (activeRequest.current === requestId) {
        if (await gitApi.cancelClone(requestId)) return;
        await new Promise(resolve => window.setTimeout(resolve, 50));
      }
    } catch (cause) {
      if (activeRequest.current !== requestId) return;
      setError(`取消克隆失败：${String(cause)}`);
      cancelRequested.current = false;
      setCanceling(false);
      setStage("正在克隆仓库");
    }
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !working.current) onClose(); }}>
      <DialogShell wide layout="centered-panel"
        onOpenAutoFocus={event => { event.preventDefault(); urlInput.current?.focus(); }}
        onEscapeKeyDown={event => { if (working.current) event.preventDefault(); }}>
        <header className="flex items-center justify-between border-b border-ide-panel-border px-4 py-3">
          <Dialog.Title className="font-medium">克隆 Git 项目</Dialog.Title>
          <button type="button" disabled={busy && (!canCancel || canceling)} onClick={() => busy ? void cancelClone() : onClose()} aria-label={busy ? "取消克隆" : "关闭"} className="rounded-sm ide-compact-icon-button enabled:hover:bg-ide-hover disabled:opacity-40"><X size={14} /></button>
        </header>
        <form onSubmit={event => void submit(event)} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4" aria-busy={busy}>
          <label htmlFor={`${id}-provider`} className="text-ui-sm/4">代码托管平台</label>
          <select id={`${id}-provider`} value={provider} disabled={busy}
            onChange={event => {
              credentialsEdited.current = true;
              const next = event.target.value as GitProvider;
              setProvider(next); setToken(settingsStorage.getItem(`nexusdesk.git.${next}Token`) || ""); setFilter("");
              settingsStorage.setItem("nexusdesk.git.provider", next);
            }}
            className="ide-control rounded-sm px-3 py-2">
            <option value="github">GitHub</option><option value="gitlab">GitLab</option><option value="gitee">Gitee</option>
          </select>
          <label htmlFor={`${id}-token`} className="text-ui-sm/4">访问 Token</label>
          <div className="flex gap-2">
            <input id={`${id}-token`} type="password" value={token} disabled={busy} autoComplete="off" spellCheck={false}
              placeholder="输入 Token，自动列出我的项目"
              onChange={event => {
                credentialsEdited.current = true; setToken(event.target.value);
                settingsStorage.setItem(`nexusdesk.git.${provider}Token`, event.target.value);
                settingsStorage.setItem("nexusdesk.git.provider", provider);
              }}
              className="min-w-0 flex-1 ide-control rounded-sm px-3 py-2" />
            <button type="button" disabled={busy || loading || !token.trim()} onClick={() => setRefresh(value => value + 1)}
              className="ide-button ide-button-secondary rounded-sm px-3 py-2">刷新</button>
          </div>
          <p className="text-ui-sm/4 text-ide-text-secondary">Token 按平台保存在本机，需有读取仓库的权限。留空可直接通过链接克隆；克隆成功后也会保存到该项目的 Git 设置。</p>
          {loading && <OperationProgress label="正在获取我的项目" />}
          {listError && <p role="alert" className="text-ui-sm/4 text-ide-status-red">{listError}</p>}
          {loaded && <section className="flex flex-col gap-2" aria-label="我的项目">
            <label htmlFor={`${id}-filter`} className="text-ui-sm/4">我的项目（{repositories.length}）</label>
            <input id={`${id}-filter`} value={filter} disabled={busy} placeholder="搜索项目" onChange={event => setFilter(event.target.value)}
              className="ide-control rounded-sm px-3 py-2" />
            <div className="max-h-40 overflow-y-auto rounded-sm border border-ide-panel-border">
              {visibleRepositories.map(repository => <button key={repository.cloneUrl} type="button" disabled={busy}
                aria-pressed={url === repository.cloneUrl}
                onClick={() => { updateUrl(repository.cloneUrl); setName(nameFromUrl(repository.cloneUrl)); }}
                className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-ui-sm/4 enabled:hover:bg-ide-hover disabled:opacity-40 ${url === repository.cloneUrl ? "bg-ide-selection-subtle text-ide-accent" : ""}`}>
                <span className="min-w-0 break-all">{repository.fullName}</span><span className="shrink-0 text-ide-text-secondary">{repository.private ? "私有" : "公开"}</span>
              </button>)}
              {!visibleRepositories.length && <p className="p-3 text-ui-sm/4 text-ide-text-secondary">{repositories.length ? "没有匹配的项目" : "该 Token 下没有可访问的个人项目"}</p>}
            </div>
          </section>}
          <label htmlFor={`${id}-url`} className="text-ui-sm/4">Git 仓库链接</label>
          <input ref={urlInput} id={`${id}-url`} value={url} disabled={busy} autoComplete="url" spellCheck={false}
            placeholder="https:// 或 git@..."
            onChange={event => updateUrl(event.target.value)}
            className="w-full ide-control rounded-sm px-3 py-2" />
          <label htmlFor={`${id}-name`} className="text-ui-sm/4">项目名称</label>
          <input id={`${id}-name`} value={name} disabled={busy} autoComplete="off" spellCheck={false}
            onChange={event => { setName(event.target.value); setError(""); }}
            className="w-full ide-control rounded-sm px-3 py-2" />
          <label htmlFor={`${id}-location`} className="text-ui-sm/4">保存位置</label>
          <div className="flex gap-2">
            <input id={`${id}-location`} value={location} disabled={busy} autoComplete="off" spellCheck={false}
              placeholder="选择或输入父目录路径"
              onChange={event => { setLocation(event.target.value); rememberProjectSaveLocation(event.target.value); setError(""); }}
              className="min-w-0 flex-1 ide-control rounded-sm px-3 py-2" />
            <button type="button" disabled={busy} onClick={() => void browse()} className="shrink-0 ide-button ide-button-secondary rounded-sm px-3 py-2">浏览...</button>
          </div>
          {targetPath && <p className="break-all text-ui-sm/4 text-ide-text-secondary">克隆到：{targetPath}</p>}
          {busy && <OperationProgress label={stage} />}
          {error && <p role="alert" className="break-words text-ui-sm/4 text-ide-status-red">{error}</p>}
          <footer className="mt-2 flex justify-end gap-2">
            {busy ? <button type="button" disabled={!canCancel || canceling} onClick={() => void cancelClone()} className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">{canceling ? "正在取消…" : "取消克隆"}</button> : <Dialog.Close className="ide-button ide-button-secondary rounded-sm px-4 py-1.5">取消</Dialog.Close>}
            <button type="submit" disabled={busy || !url.trim() || !targetPath} className="rounded-sm ide-button ide-button-primary px-4 py-1.5">{busy ? `${stage}…` : "克隆"}</button>
          </footer>
        </form>
      </DialogShell>
    </Dialog.Root>
  );
}
