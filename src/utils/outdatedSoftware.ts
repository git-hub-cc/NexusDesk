interface OutdatedSoftware {
  id: string;
  versions: readonly string[];
  message: string;
}

// 仅记录已确认不可用的版本，避免 WinGet 更新后继续提示新版过时。
export const OUTDATED_SOFTWARE: readonly OutdatedSoftware[] = [
  {
    id: "Tencent.WeChat",
    versions: ["3.9.12.57"],
    message: "版本较旧，无法使用。WinGet 中的版本可能未持续更新，请前往微信官网下载最新版。",
  },
];

export function getOutdatedSoftwareMessage(id: string, version?: string): string | undefined {
  if (!version) return undefined;
  return OUTDATED_SOFTWARE.find(item =>
    item.id.toLowerCase() === id.toLowerCase() && item.versions.includes(version.trim()),
  )?.message;
}
