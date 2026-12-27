export const AUTO_REVIEW_PROMPT_KEY = "nexusdesk.codex.autoReviewPrompt";
const LEGACY_DEFAULT_AUTO_REVIEW_PROMPT = "变更集，是否引入新问题";
export const AUTO_REVIEW_COMMIT_PLACEHOLDER = "{{commitId}}";
export const DEFAULT_AUTO_REVIEW_PROMPT = `${AUTO_REVIEW_COMMIT_PLACEHOLDER}${LEGACY_DEFAULT_AUTO_REVIEW_PROMPT}`;

export function resolveAutoReviewPrompt(savedPrompt: string | null): string {
  return savedPrompt === LEGACY_DEFAULT_AUTO_REVIEW_PROMPT
    ? DEFAULT_AUTO_REVIEW_PROMPT
    : savedPrompt?.replaceAll("{{}}", AUTO_REVIEW_COMMIT_PLACEHOLDER) ?? DEFAULT_AUTO_REVIEW_PROMPT;
}
