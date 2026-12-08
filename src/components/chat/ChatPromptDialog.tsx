import { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Pencil, Plus, Trash2, X } from "lucide-react";
import { DialogShell } from "@/components/DialogShell";
import { flushGlobalSettings, settingsStorage } from "@/utils/globalSettings";
import { isRecord } from "@/utils/jsonTypes";

const PROMPTS_KEY = "nexusdesk-chat-prompts-v1";

export function readChatPrompts(): Map<string, string> {
  const prompts = new Map<string, string>();
  try {
    const stored: unknown = JSON.parse(settingsStorage.getItem(PROMPTS_KEY) ?? "{}");
    if (isRecord(stored)) {
      for (const [name, content] of Object.entries(stored)) {
        if (name.trim() && typeof content === "string" && content.trim()) prompts.set(name, content);
      }
    }
  } catch { /* 首次使用或数据损坏时显示空列表。 */ }
  return prompts;
}

export function ChatPromptDialog({ prompts, onChange, onClose }: {
  prompts: Map<string, string>;
  onChange: (value: Map<string, string>) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const option = name.trim();
  const query = search.trim().toLowerCase();
  const visiblePrompts = Array.from(prompts.keys()).filter(key => `/${key}`.toLowerCase().includes(query));

  function selectPrompt(key: string) {
    setSelected(key);
    setName(key);
    setContent(prompts.get(key) ?? "");
    setError("");
    setSaved(false);
  }

  async function persist(remove: boolean) {
    setSaved(false);
    const next = readChatPrompts();
    if (!remove && option !== selected && next.has(option)) {
      setError("此选项名称已存在。");
      return;
    }
    if (selected) next.delete(selected);
    if (!remove) next.set(option, content);
    setSaving(true);
    try {
      settingsStorage.setItem(PROMPTS_KEY, JSON.stringify(Object.fromEntries(next)));
      await flushGlobalSettings();
      onChange(readChatPrompts());
      if (remove) {
        onClose();
      } else {
        setSelected(option);
        setName(option);
        setError("");
        setSaved(true);
        if (!`/${option}`.toLowerCase().includes(query)) setSearch("");
      }
    } catch (reason) {
      onChange(readChatPrompts());
      setError(`保存失败：${String(reason)}`);
    } finally { setSaving(false); }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <DialogShell purpose="detail" className="chat-rename-dialog chat-prompt-dialog" onOpenAutoFocus={event => {
      event.preventDefault();
      (prompts.size ? searchInput : nameInput).current?.focus();
    }}>
      <header>
        <Dialog.Title>预存提示词</Dialog.Title>
        <Dialog.Close className="chat-icon-button" aria-label="关闭" disabled={saving} tabIndex={0} data-allow-keyboard-focus><X size={16} /></Dialog.Close>
      </header>
      <Dialog.Description className="sr-only">保存选项名称和完整提示词，在对话输入框输入 / 后选择回填。</Dialog.Description>
      <div className="chat-prompt-layout">
        <section className="chat-prompt-browser" aria-label="提示词列表">
          <div className="chat-prompt-toolbar">
            <input ref={searchInput} className="ide-control" type="search" aria-label="搜索提示词名称" placeholder="搜索名称"
              value={search} autoComplete="off" onChange={event => setSearch(event.target.value)} disabled={saving || !prompts.size} />
            <button type="button" className="chat-save-confirm ide-button ide-button-secondary" disabled={saving}
              tabIndex={0} data-allow-keyboard-focus onClick={() => { selectPrompt(""); nameInput.current?.focus(); }}>
              <Plus size={14} aria-hidden="true" />新增
            </button>
          </div>
          <div className="chat-prompt-list">
            {visiblePrompts.length ? (
              <ul>
                {visiblePrompts.map(key => <li key={key}>
                  <div className="chat-prompt-row-wrap">
                  <button type="button" className="chat-prompt-row" aria-pressed={key === selected} title={`/${key}`}
                    disabled={saving} tabIndex={0} data-allow-keyboard-focus onClick={event => {
                      if (key !== selected) selectPrompt(key);
                      if (event.detail === 0) nameInput.current?.focus();
                    }}>
                    <span className="truncate">/{key}</span>
                  </button>
                  <span className="chat-prompt-row-actions"><button type="button" className="chat-icon-button" title="编辑提示词" aria-label={`编辑提示词 /${key}`} onClick={() => { selectPrompt(key); nameInput.current?.focus(); }}><Pencil size={13} /></button><button type="button" className="chat-icon-button" title="删除提示词" aria-label={`删除提示词 /${key}`} onClick={async () => { const next = readChatPrompts(); next.delete(key); setSaving(true); try { settingsStorage.setItem(PROMPTS_KEY, JSON.stringify(Object.fromEntries(next))); await flushGlobalSettings(); onChange(readChatPrompts()); if (selected === key) { setSelected(""); setName(""); setContent(""); } } catch (reason) { setError(`删除失败：${String(reason)}`); } finally { setSaving(false); } }}><Trash2 size={13} /></button></span>
                  </div>
                </li>)}
              </ul>
            ) : <p className="px-2 py-1 text-ui-sm text-ide-text-secondary" role="status">
              {prompts.size ? "没有匹配的提示词。" : "暂无预存提示词。"}
            </p>}
          </div>
        </section>
        <form className="chat-prompt-editor" onSubmit={event => {
          event.preventDefault();
          if (!saving && option && content.trim()) void persist(false);
        }}>
          <label htmlFor="chat-prompt-name">选项名称</label>
          <input ref={nameInput} className="ide-control chat-prompt-name-input" aria-invalid={error === "此选项名称已存在。"} id="chat-prompt-name" placeholder="例如：总结" value={name} autoComplete="off"
            onChange={event => {
              const nextName = event.target.value;
              setName(nextName);
              setError(nextName.trim() && nextName.trim() !== selected && prompts.has(nextName.trim()) ? "此选项名称已存在。" : "");
              setSaved(false);
            }} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); if (!saving && option && content.trim()) void persist(false); } }} disabled={saving} />
          <label htmlFor="chat-prompt-content" className="flex items-center justify-between gap-2">完整提示词<span className="text-ui-xs text-ide-text-secondary">Shift + Enter 换行</span></label>
        <textarea id="chat-prompt-content" className="ide-control rounded-sm p-2" rows={5} value={content}
            onChange={event => { setContent(event.target.value); setSaved(false); }} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (!saving && option && content.trim()) void persist(false); } }} disabled={saving} />
          {error && <p role="alert" className="text-ide-status-red">{error}</p>}
          <footer>
            <span role="status" className="mr-auto text-ui-xs text-ide-text-secondary">{saved ? "已保存" : ""}</span>
            <button type="submit" className="chat-save-confirm ide-button ide-button-primary" tabIndex={0} data-allow-keyboard-focus
              disabled={saving || !option || !content.trim()}>保存提示词</button>
          </footer>
        </form>
      </div>
    </DialogShell>
  </Dialog.Root>;
}
