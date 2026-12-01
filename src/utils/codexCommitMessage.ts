import { fsApi, gitApi } from "./api";
import { samePath } from "./paths";

const drafts = new Map<string, string>();
const updates = new Map<string, Promise<void>>();
export const commitDraftEvent = "commit-draft-updated";
export const getCommitDraft = (root: string) => drafts.get(root);
export function rememberCommitDraft(root: string, message: string) {
  drafts.set(root, message);
}

export async function codexCommitMessagePath(root: string): Promise<string> {
  const gitDir = await gitApi.directory(root);
  return `${gitDir.replace(/[\\/]$/, "")}/nexusdesk_commit_msg.txt`;
}

export async function fillCodexCommitMessage(root: string, message: string, workspaceRoot?: string | null): Promise<void> {
  if (!message.trim() || message.trimStart().startsWith("/")) return;
  const gitDir = await gitApi.directory(root);
  // 子目录会话与所属工作区共用草稿，嵌套仓库和独立 worktree 保持隔离。
  if (workspaceRoot && !samePath(root, workspaceRoot)) {
    const workspaceGitDir = await gitApi.directory(workspaceRoot).catch(() => undefined);
    if (workspaceGitDir && samePath(gitDir, workspaceGitDir)) root = workspaceRoot;
  }
  const previous = updates.get(root) ?? Promise.resolve();
  const update = previous.catch(() => {}).then(async () => {
    const path = `${gitDir.replace(/[\\/]$/, "")}/nexusdesk_commit_msg.txt`;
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
