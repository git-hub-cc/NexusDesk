import { fsApi, gitApi } from "./api";

const drafts = new Map<string, string>();
const updates = new Map<string, Promise<void>>();
export const commitDraftEvent = "commit-draft-updated";
export const getCommitDraft = (root: string) => drafts.get(root);
export function rememberCommitDraft(root: string, message: string) {
  drafts.set(root, message);
}

function isComposerPlaceholder(message: string): boolean {
  return /^Ask Codex to do anything[.…]*$/i.test(message.trim());
}

export async function codexCommitMessagePath(root: string): Promise<string> {
  const gitDir = await gitApi.directory(root);
  return `${gitDir.replace(/[\\/]$/, "")}/nexusdesk_commit_msg.txt`;
}

export async function fillCodexCommitMessage(root: string, message: string): Promise<void> {
  if (!message.trim() || message.trimStart().startsWith("/") || isComposerPlaceholder(message)) return;
  const previous = updates.get(root) ?? Promise.resolve();
  const update = previous.catch(() => {}).then(async () => {
    const path = await codexCommitMessagePath(root);
    let saved = drafts.get(root);
    if (saved === undefined) {
      try { saved = await fsApi.readFile(path); } catch { saved = ""; }
    }
    // I/O 后再次检查，确保追加的草稿包含用户的编辑。
    const current = drafts.get(root) ?? saved;
    const next = current.trim() ? `${current}\n${message}` : message;
    await fsApi.writeFile(path, next);
    drafts.set(root, next);
    window.dispatchEvent(new CustomEvent(commitDraftEvent, { detail: { root, message: next } }));
  });
  updates.set(root, update);
  await update.finally(() => {
    if (updates.get(root) === update) updates.delete(root);
  });
}

export function codexComposerInput(buffer: {
  baseY: number; cursorY: number;
  getLine(row: number): { isWrapped: boolean; translateToString(trim?: boolean): string } | undefined;
}): string | undefined {
  const lines: string[] = [];
  for (let row = buffer.baseY + buffer.cursorY; row >= buffer.baseY; row--) {
    const line = buffer.getLine(row);
    if (!line) return;
    const text = line.translateToString(true);
    const prompt = /^\s*› ?(.*)$/.exec(text);
    if (prompt) {
      // 光标可能位于输入中间，需同时读取光标后的自动换行内容。
      for (let next = buffer.baseY + buffer.cursorY + 1; ; next++) {
        const continuation = buffer.getLine(next);
        if (!continuation?.isWrapped) break;
        lines.push(continuation.translateToString(true));
      }
      const message = [prompt[1], ...lines].join("").trim();
      return message && !isComposerPlaceholder(message) ? message : undefined;
    }
    if (!line.isWrapped) return;
    lines.unshift(text);
  }
}

export function captureCodexSubmission(
  buffer: Parameters<typeof codexComposerInput>[0],
  root: string | null,
  synchronized: boolean,
): { root: string; message: string } | undefined {
  if (!root || !synchronized) return;
  const message = codexComposerInput(buffer);
  return message ? { root, message } : undefined;
}
