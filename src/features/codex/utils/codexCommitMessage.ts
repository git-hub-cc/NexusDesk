import { invoke } from "@tauri-apps/api/core";
import { gitApi } from "../../../utils/api";

const drafts = new Map<string, string>();
export const commitDraftEvent = "commit-draft-updated";
export const getCommitDraft = (root: string) => drafts.get(root);
export function rememberCommitDraft(root: string, message: string) {
  drafts.set(root, message);
  void invoke("codex_commit_draft_save", { root, message }).catch(error => console.warn("提交说明保存失败", String(error)));
}

export function receiveCommitDraft(root: string, message: string) {
  drafts.set(root, message);
  window.dispatchEvent(new CustomEvent(commitDraftEvent, { detail: { root, message } }));
}

export async function codexCommitMessagePath(root: string): Promise<string> {
  const gitDir = await gitApi.directory(root);
  return `${gitDir.replace(/[\\/]$/, "")}/nexusdesk_commit_msg.txt`;
}
