import { isRecord } from "@/utils/jsonTypes";
import { ReplyCopyButton } from "./ReplyCopyButton";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatPromptDialog, readChatPrompts } from "./ChatPromptDialog";
import { useChatAutoScroll } from "./useChatAutoScroll";
import { summarizeImage } from "./imageSummary";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as ContextMenu from "@radix-ui/react-context-menu";
import { DialogShell } from "@/components/DialogShell";
import { OperationProgress } from "@/components/OperationProgress";
import { ArrowDownToLine, Check, GitBranch, ImagePlus, LoaderCircle, MessageCircle, Pencil, Plus, Save, Send, Settings2, Square, Trash2, X, TextCursorInput } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { chatApi, codexSettingsApi, fsApi, type ChatImage, type ChatOverrides, type CodexSettings } from "@/utils/api";
import { flushGlobalSettings, settingsStorage } from "@/utils/globalSettings";
import { showError } from "@/utils/dialogs";
import { useTransientFeedback } from "@/hooks/useTransientFeedback";

type Message = { role: "user" | "assistant"; content: string; images?: ChatImage[]; mode?: "text" };
type SavedConversation = { id: string; title: string; messages: Message[]; savedAt: number };
const HISTORY_KEY = "nexusdesk-chat-history-v1";
const IMAGE_MODELS = [
  ["gpt-image-2.6", "由平台映射"],
  ["gpt-image-2.6-flare", "快速迭代"],
  ["gpt-image-2.6-sunburst", "精细创作"],
];
const IMAGE_SIZES = {
  auto: "auto",
  "1:1": "1024x1024",
  "16:9": "1536x864",
  "9:16": "864x1536",
  "4:3": "1536x1152",
  "3:4": "1152x1536",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
  "4:5": "1024x1280",
  "5:4": "1280x1024",
  "21:9": "1792x768",
  "3:1": "1536x512",
  "1:3": "512x1536",
};
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const FILE_DRAG_TYPES = ["Files", "application/x-nexusdesk-files", "application/x-nexusdesk-file", "application/x-nexusdesk-logical-file"];

async function referenceFilesFromPaths(paths: string[]): Promise<File[]> {
  if (paths.length > 4) throw new Error("最多上传 4 张参考图片");
  return Promise.all(paths.map(async path  => {
    const name = path.split(/[/\\]/).pop() || "参考图片";
    const extension = name.split(".").pop()?.toLowerCase();
    const type = extension === "png" ? "image/png" : extension === "jpg" || extension === "jpeg" ? "image/jpeg" : extension === "webp" ? "image/webp" : "";
    if (!type) throw new Error("请选择不超过 20 MB 的 PNG、JPEG 或 WebP 图片");
    const bytes = await fsApi.readBinaryFileLimited(path, MAX_IMAGE_BYTES);
    return new File([new Uint8Array(bytes)], name, { type });
  }));
}

function isMessage(value: unknown): value is Message {
  return isRecord(value) && (value.role === "user" || value.role === "assistant")
    && typeof value.content === "string" && (value.mode === undefined || value.mode === "text")
    && (value.images === undefined
      || (Array.isArray(value.images) && value.images.every((image: unknown) =>
        isRecord(image) && typeof image.name === "string" && typeof image.url === "string"
        && (image.summary === undefined || typeof image.summary === "string"))));
}

function isSavedConversation(value: unknown): value is SavedConversation {
  return isRecord(value) && typeof value.id === "string" && typeof value.title === "string"
    && typeof value.savedAt === "number" && Number.isFinite(value.savedAt)
    && Array.isArray(value.messages) && value.messages.every(isMessage);
}

function readHistory(): SavedConversation[] {
  try {
    const value: unknown = JSON.parse(settingsStorage.getItem(HISTORY_KEY) ?? localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter(isSavedConversation) : [];
  } catch { return []; }
}

function conversationTitle(messages: Message[]) {
  const first = messages.find(message => message.role === "user");
  return first?.content.slice(0, 48) || first?.images?.[0]?.name || "未命名对话";
}

function matchPrompt(name: string, query: string) {
  const value = name.toLowerCase();
  const ranges: { start: number; end: number }[] = [];
  const start = value.indexOf(query);
  if (start >= 0) {
    if (query) ranges.push({ start, end: start + query.length });
    const rank = value === query ? 0 : start === 0 ? 1 : 2;
    return { name, rank, ranges };
  }

  let offset = 0;
  for (const character of query) {
    const index = value.indexOf(character, offset);
    if (index < 0) return null;
    offset = index + character.length;
    ranges.push({ start: index, end: offset });
  }
  return { name, rank: 3, ranges };
}

function renderPromptMatch({ name, ranges }: NonNullable<ReturnType<typeof matchPrompt>>) {
  if (!ranges.length) return name;

  const parts: { text: string; matched: boolean }[] = [];
  let offset = 0;
  let rangeIndex = 0;
  for (const character of name) {
    const end = offset + character.toLowerCase().length;
    while (rangeIndex < ranges.length && ranges[rangeIndex].end <= offset) rangeIndex++;
    const matched = rangeIndex < ranges.length && ranges[rangeIndex].start < end;
    const previous = parts.at(-1);
    if (previous?.matched === matched) previous.text += character;
    else parts.push({ text: character, matched });
    offset = end;
  }
  return parts.map(({ text, matched }, index) => matched
    ? <mark key={index} className="ide-search-match">{text}</mark>
    : text);
}

export function ChatEditor({ active }: { active: boolean }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [history, setHistory] = useState<SavedConversation[]>(readHistory);
  const historyRef = useRef(history);
  const imageSummaries = useRef(new Map<string, Promise<string>>());
  const completedImageSummaries = useRef(new Map<string, string>());
  const [activeHistoryId, setActiveHistoryId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [prompts, setPrompts] = useState(readChatPrompts);
  const [promptDialogOpen, setPromptDialogOpen] = useState(false);
  const [promptMenuOpen, setPromptMenuOpen] = useState(false);
  const [promptIndex, setPromptIndex] = useState(0);
  const query = input.slice(1).toLowerCase();
  const matches = promptMenuOpen && input.startsWith("/") && !input.includes("\n")
    ? Array.from(prompts.keys(), name => matchPrompt(name, query))
      .filter(match => match !== null)
      .sort((first, second) => first.rank - second.rank)
    : [];
  const selectedPromptIndex = Math.min(promptIndex, matches.length - 1);
  const selectedPrompt = matches[selectedPromptIndex]?.name;
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [settings, setSettings] = useState<CodexSettings | null>(null);
  const [overrides, setOverrides] = useState<ChatOverrides>({ format: "responses" });
  const [mode, setMode] = useState<"text" | "image">("text");
  const [imageOverrides, setImageOverrides] = useState<ChatOverrides>({});
  const [imageModel, setImageModel] = useState("gpt-image-2.6-flare");
  const [imageSize, setImageSize] = useState(IMAGE_SIZES["1:1"]);
  const [customSize, setCustomSize] = useState("");
  const [imageCount, setImageCount] = useState(1);
  const [imageQuality, setImageQuality] = useState("");
  const model = imageModel === "custom" ? imageOverrides.model?.trim() : imageModel;
  const size = imageSize === "custom" ? customSize.trim().replace(/\s*[xX×]\s*/, "x") : imageSize;
  const imageError = !model ? "请填写自定义模型 ID" : size !== "auto" && !/^[1-9]\d*x[1-9]\d*$/.test(size)
    ? "请输入宽 × 高，例如 1280x720" : "";
  const [textAttachments, setTextAttachments] = useState<ChatImage[]>([]);
  const [imageAttachments, setImageAttachments] = useState<ChatImage[]>([]);
  const [attachments, setAttachments] = mode === "image"
    ? [imageAttachments, setImageAttachments] : [textAttachments, setTextAttachments];
  const attachmentLabel = mode === "image" ? "参考图" : "图片";
  const canSend = !!input.trim() || (mode === "text" && attachments.length > 0);
  const [readingImages, setReadingImages] = useState(false);
  const imageImportLock = useRef(false);
  const [draggingImages, setDraggingImages] = useState(false);
  const dragDepth = useRef(0);
  const [preview, setPreview] = useState<ChatImage | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const requestOverrides = mode === "image" ? imageOverrides : overrides;
  const [showConfig, setShowConfig] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [selectedMessages, setSelectedMessages] = useState<number[]>([]);
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selectedText, setSelectedText] = useState("");
  const selectionCopied = useTransientFeedback(activeHistoryId);
  const conversation = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const composerRevision = useRef(0);
  const composerHistory = useRef<{ index: number; draft: string } | null>(null);
  const { conversationScroll, following, jumpToBottom } = useChatAutoScroll(conversation, messages, busy);
  const activeRequest = useRef<{ id: string; cancelled: boolean; ready: boolean } | null>(null);
  const [textRequest, setTextRequest] = useState(false);
  const stop = () => {
    const request = activeRequest.current;
    if (!request) return;
    request.cancelled = true;
    setStage("正在停止");
    if (request.ready) void chatApi.cancel(request.id).catch(reason => setError(String(reason)));
  };
  useEffect(() => () => {
    const request = activeRequest.current;
    if (request) {
      request.cancelled = true;
      if (request.ready) void chatApi.cancel(request.id).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void codexSettingsApi.read().then(value => { if (!disposed) setSettings(value); }).catch(reason => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; };
  }, [active]);
  useEffect(() => {
    const syncHistory = () => {
      setPrompts(readChatPrompts());
      const latest = readHistory();
      historyRef.current = latest;
      setHistory(latest);
    };
    window.addEventListener("global-settings-changed", syncHistory);
    window.addEventListener("storage", syncHistory);
    return () => {
      window.removeEventListener("global-settings-changed", syncHistory);
      window.removeEventListener("storage", syncHistory);
    };
  }, []);
  const updateOverride = (key: keyof ChatOverrides, value: string) => (mode === "image" ? setImageOverrides : setOverrides)(current => ({ ...current, [key]: value || undefined }));
  useEffect(() => {
    const retainedUrls = new Set([
      ...history.flatMap(item => item.messages.flatMap(message => message.images ?? [])),
      ...messages.flatMap(message => message.images ?? []),
      ...textAttachments,
      ...imageAttachments,
    ].map(image => image.url));
    for (const url of imageSummaries.current.keys()) {
      if (!retainedUrls.has(url)) imageSummaries.current.delete(url);
    }
    for (const url of completedImageSummaries.current.keys()) {
      if (!retainedUrls.has(url)) completedImageSummaries.current.delete(url);
    }
  }, [history, messages, textAttachments, imageAttachments]);
  useEffect(() => {
    dragDepth.current = 0;
    setDraggingImages(false);
  }, [active, mode, busy, readingImages]);
  useEffect(() => {
    const clearDrag = () => { dragDepth.current = 0; setDraggingImages(false); };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    window.addEventListener("blur", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
      window.removeEventListener("blur", clearDrag);
    };
  }, []);

  const addImages = async (source: File[] | (() => Promise<File[]>)) => {
    if (!active || imageImportLock.current) return;
    imageImportLock.current = true;
    setReadingImages(true);
    try {
      const files = typeof source === "function" ? await source() : source;
      if (!files.length) return;
      if (attachments.length + files.length > 4) throw new Error(`最多上传 4 张${attachmentLabel}`);
      if (files.some(file => !IMAGE_TYPES.includes(file.type) || !file.size || file.size > MAX_IMAGE_BYTES)) {
        throw new Error("请选择不超过 20 MB 的 PNG、JPEG 或 WebP 图片");
      }
      composerRevision.current += 1;
      const images = await Promise.all(files.map((file, index) => new Promise<ChatImage>((resolve, reject) => {
        const reader = new FileReader();
        const extension = file.type === "image/jpeg" ? "jpg" : file.type.split("/")[1];
        reader.onload = () => resolve({ name: file.name || `粘贴图片-${Date.now()}-${index + 1}.${extension}`, url: String(reader.result) });
        reader.onerror = () => reject(new Error("读取图片失败，请重新选择"));
        reader.onabort = () => reject(new Error("图片读取已取消，请重试"));
        reader.readAsDataURL(file);
      })));
      setAttachments(current => [...current, ...images]);
      setError("");
      setNotice(`已添加 ${images.length} 张${attachmentLabel}`);
    } catch (reason) { setError(String(reason).replace(/^Error: /, "")); }
    finally { imageImportLock.current = false; setReadingImages(false); }
  };
  const pasteImages = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (!files.length) {
      for (const item of Array.from(event.clipboardData.items)) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    const text = event.clipboardData.getData("text/plain");
    if (imageImportLock.current && !files.length && text) return;
    const target = event.currentTarget;
    const value = target.value;
    const start = target.selectionStart;
    const end = target.selectionEnd;
    event.preventDefault();
    if (imageImportLock.current) return;
    const pasteText = () => {
      if (!text) return;
      const from = target.value === value ? start : target.selectionStart;
      const to = target.value === value ? end : target.selectionEnd;
      composerHistory.current = null;
      composerRevision.current += 1;
      setInput(current => current.slice(0, from) + text + current.slice(to));
      requestAnimationFrame(() => target.setSelectionRange(from + text.length, from + text.length));
    };
    void addImages(async () => {
      if (files.length) return files;
      let paths: string[];
      try { paths = (await fsApi.readFileClipboard()).paths; }
      catch (reason) {
        if (!text) throw reason;
        pasteText();
        return [];
      }
      if (paths.length) return referenceFilesFromPaths(paths);
      pasteText();
      return [];
    });
  };
  const isFileDrag = (event: React.DragEvent) => event.dataTransfer.types.some(type => FILE_DRAG_TYPES.includes(type));
  const dropImages = (event: React.DragEvent) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth.current = 0;
    setDraggingImages(false);
    const files = Array.from(event.dataTransfer.files);
    const pathsData = event.dataTransfer.getData("application/x-nexusdesk-files");
    const path = event.dataTransfer.getData("application/x-nexusdesk-file") || event.dataTransfer.getData("application/x-nexusdesk-logical-file");
    void addImages(async () => {
      if (!pathsData && !path) return files;
      const paths: unknown = pathsData ? JSON.parse(pathsData) : path ? [path] : [];
      if (!Array.isArray(paths) || !paths.every(item => typeof item === "string")) throw new Error("无法读取拖入的图片");
      return referenceFilesFromPaths(paths);
    });
  };
  const handleUseReference = (image: ChatImage) => {
    if (imageImportLock.current) return;
    if (imageAttachments.length >= 4) { setError("最多上传 4 张参考图片"); return; }
    composerRevision.current += 1;
    setMode("image");
    setImageAttachments(current => [...current, image]);
    setNotice("已添加参考图片，请输入修改要求");
    composer.current?.focus();
  };
  const updateHistory = async (update: (current: SavedConversation[]) => SavedConversation[]) => {
    const write = () => {
      const next = update(readHistory()).map(item => ({
        ...item,
        messages: item.messages.map(message => ({
          ...message,
          images: message.images?.map(image => ({
            ...image,
            summary: image.summary ?? completedImageSummaries.current.get(image.url),
          })),
        })),
      }));
      settingsStorage.setItem(HISTORY_KEY, JSON.stringify(next));
      historyRef.current = next;
      setHistory(next);
    };
    try {
      if (navigator.locks) await navigator.locks.request(`${HISTORY_KEY}-write`, write);
      else write();
      await flushGlobalSettings();
      const latest = readHistory();
      historyRef.current = latest;
      setHistory(latest);
      return true;
    } catch {
      setError("对话历史保存失败，请检查数据库或本机存储状态");
      return false;
    }
  };
  const saveSnapshot = (savedMessages: Message[], title = conversationTitle(savedMessages)) => {
    if (!savedMessages.length) return;
    const entry = { id: crypto.randomUUID(), title: title.trim() || "未命名对话", messages: savedMessages, savedAt: Date.now() };
    void updateHistory(current => [entry, ...current]);
    setNotice("对话已保存");
  };
  const openSaveDialog = (throughIndex = messages.length - 1) => {
    setSelectedMessages(messages.map((_, index) => index).filter(index => index <= throughIndex));
    setSaveOpen(true);
  };
  const openRenameDialog = (item: SavedConversation) => {
    setRenameTarget(item.id);
    setRenameValue(item.title);
  };
  const renameConversation = () => {
    const title = renameValue.trim();
    if (!renameTarget || !title) return;
    void updateHistory(current => current.map(item => item.id === renameTarget ? { ...item, title } : item));
    setRenameTarget(null);
  };
  const restoreComposerDraft = () => {
    const cursor = composerHistory.current;
    if (cursor) setInput(cursor.draft);
    composerHistory.current = null;
  };
  const deleteConversation = async (item: SavedConversation) => {
    if (!await updateHistory(current => current.filter(entry => entry.id !== item.id))) return;
    if (activeHistoryId === item.id) {
      restoreComposerDraft();
      setMessages([]);
      setActiveHistoryId(null);
      setError("");
      setNotice("");
    }
  };
  const clearAttachments = () => {
    setTextAttachments([]);
    setImageAttachments([]);
  };
  const branchAt = (index: number) => {
    if (busy || imageImportLock.current) return;
    saveSnapshot(messages);
    clearAttachments();
    setMessages(messages.slice(0, index + 1));
    setActiveHistoryId(null);
    setError("");
    composerHistory.current = null;
    setInput("");
    setNotice("已基于此回复创建分支");
    composer.current?.focus();
  };
  const ensureImageSummary = (image: ChatImage): Promise<string> => {
    if (image.summary) return Promise.resolve(image.summary);
    const existing = imageSummaries.current.get(image.url);
    if (existing) return existing;
    const pending = summarizeImage(image, { ...overrides }).catch(() => {
      setNotice("部分图片摘要生成失败，后续对话将标记为图片信息不可用，可重新添加图片后发送");
      return "图片摘要生成失败，图片内容不可用，请勿推测图片细节。";
    }).then(summary => {
      // 图片移除后，迟到的摘要不能重新写入缓存或历史。
      if (imageSummaries.current.get(image.url) !== pending) return summary;
      completedImageSummaries.current.set(image.url, summary);
      const applySummary = (items: Message[]) => items.map(message => ({
        ...message,
        images: message.images?.map(item => item.url === image.url ? { ...item, summary } : item),
      }));
      setMessages(applySummary);
      if (historyRef.current.some(item => item.messages.some(message => message.images?.some(item => item.url === image.url)))) {
        void updateHistory(current => current.map(item => ({ ...item, messages: applySummary(item.messages) })));
      }
      return summary;
    });
    imageSummaries.current.set(image.url, pending);
    return pending;
  };
  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    const content = input.trim();
    if (!canSend || busy || imageImportLock.current) return;
    if (mode === "image" && imageError) {
      setShowConfig(true);
      return;
    }
    composerHistory.current = null;
    jumpToBottom();
    const sentRevision = composerRevision.current;
    if (mode === "image") {
      const previousMessages = messages;
      const references = attachments;
      const next: Message[] = [...messages, { role: "user", content, images: references.length ? references : undefined }];
      setActiveHistoryId(null);
      setMessages(next); setInput(""); setBusy(true); setError(""); setNotice("");
      setAttachments([]);
      setStage(references.length ? "正在修改图片" : "正在生成图片");
      try {
        const images = await chatApi.images(content, references, {
          ...imageOverrides, model, count: imageCount, quality: imageQuality || undefined,
        }, size);
        setMessages([...next, { role: "assistant", content: references.length ? "图片修改完成" : "图片生成完成", images }]);
      } catch (reason) {
        setMessages(previousMessages);
        if (composerRevision.current === sentRevision) {
          setInput(content);
          setAttachments(references);
        }
        setError(String(reason).replace(/^Error: /, ""));
      } finally { setBusy(false); composer.current?.focus(); }
      return;
    }
    const previousMessages = messages;
    const next: Message[] = [...messages, { role: "user", content, images: attachments.length ? attachments : undefined, mode: "text" }];
    setActiveHistoryId(null);
    setMessages([...next, { role: "assistant", content: "" }]); setInput(""); setBusy(true); setError(""); setNotice("");
    setTextAttachments([]);
    setStage("正在等待回复");
    const requestId = `chat-${Date.now()}-${Math.random().toString(36).slice(2)}`; const assistantIndex = next.length; let reply = ""; let streamFailed = false; let streamError = "";
    const request = { id: requestId, cancelled: false, ready: false };
    activeRequest.current = request;
    setTextRequest(true);
    let frame = 0;
    const flush = () => {
      frame = 0;
      if (activeRequest.current !== request || request.cancelled) return;
      setMessages(current => current.map((message, index) => index === assistantIndex ? { ...message, content: reply } : message));
    };
    const cleanup: (() => void)[] = [];
    try {
      cleanup.push(await listen<string>(`chat-stream-${requestId}`, event => {
        if (!event.payload || request.cancelled || activeRequest.current !== request) return;
        if (!reply) setStage("正在接收回复");
        reply += event.payload;
        if (!frame) frame = requestAnimationFrame(flush);
      }));
      cleanup.push(await listen<string>(`chat-stream-error-${requestId}`, event => {
        if (request.cancelled || activeRequest.current !== request) return;
        streamFailed = true; streamError = event.payload; setError(event.payload);
      }));
      await chatApi.prepare(requestId);
      request.ready = true;
      if (request.cancelled) await chatApi.cancel(requestId);
      // 新图片并行生成摘要；历史图片只使用摘要，不重复发送原图。
      next.at(-1)?.images?.forEach(image => { void ensureImageSummary(image); });
      const context = (await Promise.all(next.slice(-40)
        .map(async ({ role, content, images, mode }, index, items) => {
          const textImages = role === "user" && mode === "text" ? images : undefined;
          const firstSend = index === items.length - 1;
          const summaries = !firstSend && textImages?.length
            ? await Promise.all(textImages.map(async (image, imageIndex) =>
              `[图片 ${imageIndex + 1}：${image.name}]\n${await ensureImageSummary(image)}`)) : [];
          return {
            role,
            content: [content, ...summaries].filter(Boolean).join("\n\n"),
            imageUrls: firstSend ? textImages?.map(image => image.url) : undefined,
          };
        })))
        .filter(message => message.content.trim() || message.imageUrls?.length)
        .slice(-40);
      await chatApi.complete(requestId, context, overrides);
    }
    catch (reason) { if (!request.cancelled) { streamFailed = true; streamError = String(reason).replace(/^Error: /, ""); setError(streamError); } }
    finally {
      if (frame) cancelAnimationFrame(frame);
      cleanup.forEach(unlisten => unlisten());
      setMessages(current => current.map((message, index) => index === assistantIndex ? { ...message, content: reply } : message));
      if (request.cancelled) setNotice("已停止生成");
      else if ((streamFailed || !reply.trim()) && !reply.trim()) {
        setMessages(previousMessages);
        if (composerRevision.current === sentRevision) {
          setInput(content);
          setTextAttachments(attachments);
        }
        if (!streamError) setError("AI 未返回有效内容，请检查接口格式后重试");
      }
      activeRequest.current = null;
      setTextRequest(false);
      setBusy(false); composer.current?.focus();
    }
  };

  const fillPrompt = (name: string) => {
    const content = prompts.get(name);
    if (content === undefined) return;
    composerRevision.current += 1;
    composerHistory.current = null;
    setInput(content);
    setPromptMenuOpen(false);
    composer.current?.focus();
  };

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const target = event.currentTarget;
    if (selectedPrompt && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        fillPrompt(selectedPrompt);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setPromptMenuOpen(false);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        const index = (selectedPromptIndex + step + matches.length) % matches.length;
        setPromptIndex(index);
        document.getElementById(`chat-prompt-option-${index}`)?.scrollIntoView({ block: "nearest" });
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      target.form?.requestSubmit();
      return;
    }
    const older = event.key === "ArrowUp";
    if ((!older && event.key !== "ArrowDown") || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;

    const cursor = composerHistory.current;
    const { value, selectionStart, selectionEnd } = target;
    if (selectionStart !== selectionEnd || (!older && !cursor)) return;
    // 回填后光标在末尾，可继续浏览。移动光标后，保留多行文本的方向键行为。
    if (!cursor || selectionStart !== value.length) {
      const adjacentText = older ? value.slice(0, selectionStart) : value.slice(selectionEnd);
      if (adjacentText.includes("\n")) return;
    }

    const position = cursor?.index ?? messages.length;
    const step = older ? -1 : 1;
    for (let index = position + step; index >= 0 && index < messages.length; index += step) {
      const message = messages[index];
      if (message.role !== "user" || !message.content.trim()) continue;
      event.preventDefault();
      composerHistory.current = { index, draft: cursor?.draft ?? value };
      composerRevision.current += 1;
      target.setSelectionRange(value.length, value.length);
      setInput(message.content);
      return;
    }
    if (!cursor) return;
    event.preventDefault();
    if (!older) {
      composerRevision.current += 1;
      restoreComposerDraft();
    }
  };

  const modelLabel = mode === "image" ? model || "请填写自定义模型 ID" : overrides.model || settings?.model || "使用 Codex 设置中的模型";

  const openSelectionMenu = (event: MouseEvent<HTMLElement>) => {
    const selection = window.getSelection();
    const inConversation = (node: Node | null) => event.currentTarget.contains(node);
    if (!(event.target instanceof Element) || !event.target.closest(".chat-markdown") || !selection
      || selection.isCollapsed || !inConversation(selection.anchorNode) || !inConversation(selection.focusNode)) {
      event.preventDefault();
      return;
    }
    const text = selection.toString();
    if (text) setSelectedText(text);
    else event.preventDefault();
  };

  return <div className={`chat-page absolute inset-0 flex bg-ide-bg text-ide-text-primary ${active ? "" : "hidden"}`}>
    <aside className="chat-history" aria-label="保存的对话">
      <div className="chat-history-heading workspace-toolbar"><strong>历史记录</strong></div>
      <div className="chat-history-list">{history.map(item => <div className={`chat-history-row ${activeHistoryId === item.id ? "is-active" : ""}`} key={item.id}><button type="button" className="chat-history-item" disabled={busy || readingImages} title={item.title} onClick={() => { restoreComposerDraft(); clearAttachments(); setMessages(item.messages); setActiveHistoryId(item.id); setError(""); setNotice(""); }}><span>{item.title}</span><small>{new Date(item.savedAt).toLocaleString()}</small></button><button type="button" className="chat-icon-button chat-history-rename" title="重命名对话" aria-label={`重命名对话：${item.title}`} onClick={() => openRenameDialog(item)}><Pencil size={13} /></button><button type="button" className="chat-icon-button chat-history-delete" title="删除对话" aria-label={`删除对话：${item.title}`} disabled={busy || readingImages} onClick={() => void deleteConversation(item)}><Trash2 size={13} /></button></div>)}{!history.length && <p className="chat-history-empty">保存或创建分支后，对话会显示在这里。</p>}</div>
    </aside>
    <section className="chat-workspace">
      <header className="chat-header workspace-toolbar">
        <div className="chat-heading">
          <MessageCircle size={16} />
          <h2>对话</h2>
          <p title={modelLabel}>{modelLabel}</p>
        </div>
        <div className="chat-header-actions"><span className={`chat-config-state ${settings ? "is-ready" : ""}`}><span />{settings ? "配置已读取" : "读取配置中"}</span><button type="button" className="chat-icon-button" title="对话设置" aria-label="对话设置" onClick={() => setShowConfig(value => !value)}><Settings2 size={16} /></button><button type="button" className="chat-icon-button" title="新对话" aria-label="新对话" disabled={(!messages.length && !textAttachments.length && !imageAttachments.length) || busy || readingImages} onClick={() => { restoreComposerDraft(); clearAttachments(); setMessages([]); setActiveHistoryId(null); setError(""); setNotice(""); composer.current?.focus(); }}><Plus size={16} /></button></div>
      </header>
      {showConfig && <section className="chat-config-panel" aria-label="对话请求设置">
        <div className="chat-config-title"><strong>请求设置</strong><button type="button" className="chat-icon-button" title="关闭" aria-label="关闭" onClick={() => setShowConfig(false)}><X size={15} /></button></div>
        <label>API 地址<input className="ide-control" value={requestOverrides.api ?? ""} onChange={event => updateOverride("api", event.target.value)} placeholder={settings?.proxyUrl || "留空使用当前 API 地址"} spellCheck={false} /></label>
        <label>API Key<input className="ide-control" type="password" value={requestOverrides.key ?? ""} onChange={event => updateOverride("key", event.target.value)} placeholder="sk-xxxx" autoComplete="new-password" /></label>
        {mode === "image" ? <>
          <label>图片模型<select data-allow-native-focus className="ide-control" value={imageModel} onChange={event => setImageModel(event.target.value)}>
            {IMAGE_MODELS.map(([id, description]) => <option key={id} value={id}>{id}（{description}）</option>)}
            <option value="custom">自定义模型</option>
          </select></label>
          {imageModel === "custom" && <label>模型 ID<input className="ide-control" value={imageOverrides.model ?? ""} onChange={event => updateOverride("model", event.target.value)} placeholder="填写平台提供的模型 ID" spellCheck={false} /></label>}
          <label>图片尺寸<select data-allow-native-focus className="ide-control" value={imageSize} onChange={event => setImageSize(event.target.value)}>
            {Object.entries(IMAGE_SIZES).map(([ratio, pixels]) => <option key={ratio} value={pixels}>{ratio === "auto" ? "自动" : `${ratio}（${pixels.replace("x", " × ")}）`}</option>)}
            <option value="custom">自定义尺寸</option>
          </select></label>
          {imageSize === "custom" && <label>宽 × 高（像素）<input className="ide-control" value={customSize} onChange={event => setCustomSize(event.target.value)} placeholder="1280x720" /></label>}
          <div className="chat-image-options">
            <label>生成数量<select data-allow-native-focus className="ide-control" value={imageCount} onChange={event => setImageCount(Number(event.target.value))}>
              {[1, 2, 3, 4].map(count => <option key={count} value={count}>{count} 张</option>)}
            </select></label>
            <label>图片质量<select data-allow-native-focus className="ide-control" value={imageQuality} onChange={event => setImageQuality(event.target.value)}>
              <option value="">平台默认</option><option value="auto">自动</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option>
            </select></label>
          </div>
          {imageError && <p role="alert" className="chat-config-hint">{imageError}</p>}
          <p className="chat-config-hint">地址和 Key 留空使用 Codex 配置。可填写基础地址或完整图片接口地址。模型和参数支持情况以平台为准。</p>
        </> : <>
          <label>模型<input className="ide-control" value={overrides.model ?? ""} onChange={event => updateOverride("model", event.target.value)} placeholder={settings?.model || "留空使用当前模型"} spellCheck={false} /></label>
          <label>参数格式<select data-allow-native-focus className="ide-control" value={overrides.format ?? "responses"} onChange={event => updateOverride("format", event.target.value)}><option value="responses">Responses（input）</option><option value="chat">Chat Completions（messages）</option></select></label>
          <p className="chat-config-hint">参数格式仅对后续消息生效。</p>
        </>}
      </section>}
      <div className="chat-conversation-area">
        <ContextMenu.Root onOpenChange={open => { if (!open) setSelectedText(""); }}>
          <ContextMenu.Trigger asChild onContextMenu={openSelectionMenu}>
            <main className="chat-conversation" ref={conversation} tabIndex={0} data-allow-text-selection aria-live="polite">{!messages.length && <div className="chat-empty"><MessageCircle size={24} /><h3>开始新对话</h3><p>可发送文字和图片，也可切换图片模式生成或修改图片。请求参数可在右上角设置。</p></div>}{messages.map((message, index) => <article key={`${index}-${message.role}`} className={`chat-message ${message.role === "user" ? "is-user" : "is-assistant"}`}><div className="chat-message-label">{message.role === "user" ? "你" : "助手"}</div>{message.content && <ChatMarkdown content={message.content} />}{!!message.images?.length && <div className="chat-images">{message.images.map((image, imageIndex) => <figure key={imageIndex}><button type="button" className="chat-image-preview" title="查看图片" onClick={() => setPreview(image)}><img src={image.url} alt={image.name} loading="lazy" onLoad={() => { const container = conversation.current; if (container && conversationScroll.current.atBottom) container.scrollTop = container.scrollHeight; }} /></button><figcaption><span>{image.name}</span><button type="button" disabled={readingImages} onClick={() => handleUseReference(image)}>用作参考图</button></figcaption></figure>)}</div>}{message.role === "assistant" && message.content && <div className="chat-message-actions"><ReplyCopyButton key={`${activeHistoryId ?? "draft"}-${index}`} content={message.content} images={message.images} /><button type="button" className="chat-icon-button" title="保存对话" aria-label="保存对话" disabled={busy} onClick={() => openSaveDialog(index)}><Save size={14} /></button><button type="button" className="chat-icon-button" title="从此处分支" aria-label="从此处分支" disabled={busy || readingImages} onClick={() => branchAt(index)}><GitBranch size={14} /></button></div>}</article>)}{busy && (
        <OperationProgress
          label={stage}
          className="chat-working"
          elapsedLabel={stage === "正在接收回复" ? "已用时" : "已等待"}
          action={textRequest && (
            <button type="button" className="chat-icon-button" title="停止生成" aria-label="停止生成" onClick={stop}>
              <Square size={12} fill="currentColor" aria-hidden="true" />
            </button>
          )}
        />
      )}{(error || notice) && <p className={error ? "chat-error" : "chat-notice"} role={error ? "alert" : "status"}>{error || notice}</p>}</main>
          </ContextMenu.Trigger>
          {selectedText && <ContextMenu.Portal>
            <ContextMenu.Content data-panel-menu aria-label="对话文本操作" collisionPadding={8} className="ide-menu text-ui-sm/4">
              <ContextMenu.Item className="ide-menu-item" onSelect={async () => {
                selectionCopied.clear();
                try {
                  await navigator.clipboard.writeText(selectedText);
                  selectionCopied.show();
                } catch { void showError("复制选中文本失败，请重试。"); }
              }}>复制选中文本</ContextMenu.Item>
            </ContextMenu.Content>
          </ContextMenu.Portal>}
        </ContextMenu.Root>
      {selectionCopied.visible && <div role="status" className="pointer-events-none absolute bottom-3 left-3 z-10 rounded-sm bg-ide-panel-bg px-3 py-2 text-ui-sm/4 text-ide-status-green">已复制</div>}
      {!following && <button type="button" className="chat-jump-bottom" title="回到底部" aria-label="回到底部" onClick={jumpToBottom}><ArrowDownToLine size={18} aria-hidden="true" /></button>}</div>
      <form className={`chat-composer ide-control-shell ${composerExpanded ? "is-expanded" : ""} ${draggingImages ? "is-dragging-images" : ""}`} onSubmit={event => void send(event)}
        onDragEnter={event => {
          if (!isFileDrag(event)) return;
          event.preventDefault(); event.stopPropagation();
          if (!imageImportLock.current) { dragDepth.current += 1; setDraggingImages(true); }
        }}
        onDragOver={event => {
          if (!isFileDrag(event)) return;
          event.preventDefault(); event.stopPropagation();
          event.dataTransfer.dropEffect = imageImportLock.current ? "none" : "copy";
        }}
        onDragLeave={event => {
          if (!isFileDrag(event)) return;
          event.stopPropagation();
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (!dragDepth.current) setDraggingImages(false);
        }} onDrop={dropImages}>
        {draggingImages && <p className="chat-drop-hint" role="status">松开以添加{attachmentLabel}</p>}
        <div className="chat-composer-tools"><select data-allow-native-focus className="ide-control" aria-label="对话模式" value={mode} disabled={readingImages} onChange={event => { composerRevision.current += 1; setMode(event.target.value as "text" | "image"); }}><option value="text">文字对话</option><option value="image">图片生成 / 修改</option></select><input ref={fileInput} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden onChange={event => { void addImages(Array.from(event.target.files ?? [])); event.target.value = ""; }} /><button type="button" className="chat-icon-button" title={`添加${attachmentLabel}`} aria-label={`添加${attachmentLabel}`} disabled={readingImages || attachments.length >= 4} onClick={() => fileInput.current?.click()}>
          {readingImages ? <LoaderCircle size={16} className="animate-spin" /> : <ImagePlus size={16} />}
        </button><button type="button" className="chat-icon-button" title="预存提示词" aria-label="预存提示词" onClick={() => setPromptDialogOpen(true)}><TextCursorInput size={16} /></button><span>支持粘贴或拖入{attachmentLabel}（最多 4 张）</span></div>
        {!!attachments.length && <div className="chat-attachments">{attachments.map((image, index) => <div key={index}><button type="button" title={`查看${attachmentLabel}`} onClick={() => setPreview(image)}><img src={image.url} alt={image.name} /></button><button type="button" className="chat-icon-button" aria-label={`移除${attachmentLabel}：${image.name}`} disabled={readingImages} onClick={() => { composerRevision.current += 1; setAttachments(current => current.filter((_, itemIndex) => itemIndex !== index)); }}><X size={12} /></button></div>)}</div>}
        {matches.length > 0 && <div id="chat-prompt-options" role="listbox" aria-label="匹配的提示词" className="ide-menu max-h-36">
          {matches.map((match, index) => <button type="button" role="option" tabIndex={-1} key={match.name} id={`chat-prompt-option-${index}`}
            className="ide-menu-item chat-prompt-option w-full" aria-selected={selectedPromptIndex === index}
            onMouseDown={event => event.preventDefault()} onClick={() => fillPrompt(match.name)}><span>/{renderPromptMatch(match)}</span></button>)}
        </div>}
        <textarea id="chat-message-input" ref={composer} aria-autocomplete="list" aria-controls={selectedPrompt ? "chat-prompt-options" : undefined} aria-activedescendant={selectedPrompt ? `chat-prompt-option-${selectedPromptIndex}` : undefined} onBlur={() => setPromptMenuOpen(false)} onFocus={() => setPromptMenuOpen(true)} onPaste={pasteImages} value={input} onChange={event => { composerHistory.current = null; composerRevision.current += 1; setPromptIndex(0); setPromptMenuOpen(true); setInput(event.target.value); }} onKeyDown={handleComposerKeyDown} placeholder={mode === "image" ? (attachments.length ? "描述如何修改参考图片…" : "描述要生成的图片…") : "发送消息…"} aria-label="消息内容" rows={3} /><div className="chat-composer-footer"><span>/ 选择提示词 · Shift + Enter 换行{messages.some(message => message.role === "user" && message.content.trim()) && " · ↑ / ↓ 历史输入"}</span><button type="button" className="chat-composer-toggle" aria-expanded={composerExpanded} aria-controls="chat-message-input" onClick={() => setComposerExpanded(value => !value)}>{composerExpanded ? "折叠" : "展开"}</button><button className="ide-button ide-button-primary" type="submit" title="发送消息" aria-label="发送消息" disabled={busy || readingImages || !canSend}>{busy ? <LoaderCircle size={15} className="animate-spin" /> : <Send size={15} />}</button></div></form>
    </section>
    {promptDialogOpen && <ChatPromptDialog prompts={prompts} onChange={setPrompts} onClose={() => setPromptDialogOpen(false)} />}
    <Dialog.Root open={preview !== null} onOpenChange={open => { if (!open) setPreview(null); }}><DialogShell wide className="chat-image-dialog"><header><Dialog.Title>{preview?.name || "图片预览"}</Dialog.Title><Dialog.Close className="chat-icon-button" aria-label="关闭"><X size={16} /></Dialog.Close></header><Dialog.Description className="sr-only">查看对话中的图片</Dialog.Description>{preview && <img src={preview.url} alt={preview.name} />}</DialogShell></Dialog.Root>
    <Dialog.Root open={saveOpen} onOpenChange={setSaveOpen}><DialogShell wide className="chat-save-dialog">
        <header><div><Dialog.Title>保存对话</Dialog.Title><Dialog.Description>选择要保存的对话内容</Dialog.Description></div><Dialog.Close className="chat-icon-button" aria-label="关闭"><X size={16} /></Dialog.Close></header>
        <div className="chat-save-actions"><button type="button" onClick={() => setSelectedMessages(messages.map((_, index) => index))}>全选</button><button type="button" onClick={() => setSelectedMessages([])}>清空</button></div>
        <div className="chat-save-list">{messages.map((message, index) => <label key={`${index}-${message.role}`}><input type="checkbox" checked={selectedMessages.includes(index)} onChange={event => setSelectedMessages(current => event.target.checked ? [...current, index].sort((a, b) => a - b) : current.filter(item => item !== index))} /><span><strong>{message.role === "user" ? "你" : "助手"}</strong><span>{message.content || (message.images?.length ? "图片消息" : "（暂无内容）")}{message.images?.length ? `（含 ${message.images.length} 张图片）` : ""}</span></span></label>)}</div>
        <footer><Dialog.Close className="ide-button ide-button-secondary rounded-sm px-3 py-1.5 text-ui-sm/4">取消</Dialog.Close><button type="button" className="chat-save-confirm ide-button ide-button-primary" disabled={!selectedMessages.length} onClick={() => { saveSnapshot(selectedMessages.map(index => messages[index])); setSaveOpen(false); }}>{selectedMessages.length ? <Check size={14} /> : <Save size={14} />}保存所选内容</button></footer>
      </DialogShell></Dialog.Root>
    <Dialog.Root open={renameTarget !== null} onOpenChange={open => { if (!open) setRenameTarget(null); }}><DialogShell className="chat-rename-dialog">
        <header><Dialog.Title>重命名对话</Dialog.Title><Dialog.Close className="chat-icon-button" aria-label="关闭"><X size={16} /></Dialog.Close></header>
        <form onSubmit={event => { event.preventDefault(); renameConversation(); }}><label htmlFor="chat-rename-input">对话名称</label><input className="ide-control" id="chat-rename-input" autoFocus value={renameValue} onChange={event => setRenameValue(event.target.value)} maxLength={100} /><footer><Dialog.Close className="ide-button ide-button-secondary rounded-sm px-3 py-1.5 text-ui-sm/4">取消</Dialog.Close><button type="submit" className="chat-save-confirm ide-button ide-button-primary" disabled={!renameValue.trim()}><Check size={14} />保存名称</button></footer></form>
      </DialogShell></Dialog.Root>
  </div>;
}
