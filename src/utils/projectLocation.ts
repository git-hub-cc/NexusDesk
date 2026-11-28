import { fsApi } from "@/utils/api";

const STORAGE_KEY = "note.project-save-location";

export async function getProjectSaveLocation(): Promise<string> {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)?.trim();
    if (saved) return saved;
  } catch { /* 受限 WebView 中存储可能不可用。 */ }
  return fsApi.desktopDirectory();
}

export function rememberProjectSaveLocation(path: string) {
  const location = path.trim();
  if (!location) return;
  try { localStorage.setItem(STORAGE_KEY, location); } catch { /* 保持当前对话框可用。 */ }
}
