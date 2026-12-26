import { useMemo } from "react";
import * as DropdownMenu from "@/utils/nativeDropdownMenu";
import { changeFileFormat, useWorkspaceStore } from "@/stores/workspaceStore";
import type { TextEncoding } from "@/utils/api";
import { isNonLocalFilePath } from "@/utils/paths";
import { showError } from "@/utils/dialogs";
import { detectLineEnding, type LineEnding } from "@/utils/lineEndings";
import { isSnapshot } from "@/features/workspace/utils/snapshot";

const encodings: Record<TextEncoding, string> = {
  utf8: "UTF-8",
  utf8Bom: "UTF-8 BOM",
  utf16Le: "UTF-16 LE BOM",
  utf16Be: "UTF-16 BE BOM",
  utf16LeNoBom: "UTF-16 LE",
  utf16BeNoBom: "UTF-16 BE",
  gb18030: "GB18030",
};
const separators: Record<LineEnding, string> = { LF: "LF (Unix)", CRLF: "CRLF (Windows)", CR: "CR (经典 Mac)" };
const reloadEncodings: TextEncoding[] = ["utf8Bom", "utf16Le", "utf16Be", "gb18030"];
const triggerClass = "h-full px-2 enabled:hover:bg-ide-hover focus-visible:bg-ide-hover disabled:opacity-40";

export function FileFormatStatusBar() {
  const tab = useWorkspaceStore(state => state.focusedPane === "left"
    ? state.leftTabs.find(tab => tab.id === state.activeLeftTabId)
    : state.rightTabs.find(tab => tab.id === state.activeRightTabId));
  const ending = useMemo(() => detectLineEnding(tab?.encoding ? tab.content ?? "" : ""), [tab?.encoding, tab?.content]);
  if (isSnapshot || !tab || tab.browser || tab.reverseTree || tab.revision || tab.diff !== undefined
    || tab.readOnly || isNonLocalFilePath(tab.path) || (!tab.encoding && !tab.encodingError)) return null;
  const disabled = tab.formatChanging || !!tab.saveError;
  const apply = (change: Parameters<typeof changeFileFormat>[1]) => {
    void changeFileFormat(tab.path, change).catch(error => showError(String(error).replace("TEXT_ENCODING: ", "")));
  };
  const selectedEnding = ending ?? tab.preferredLineEnding;
  return <footer aria-label="文件状态栏" className="flex shrink-0 justify-end border-t border-ide-panel-border bg-ide-panel-bg px-2 text-ui-xs text-ide-text-secondary">
    {!tab.encodingError && <DropdownMenu.Root>
      <DropdownMenu.Trigger className={triggerClass} disabled={disabled} data-allow-keyboard-focus aria-label={`换行格式 ${selectedEnding ?? "无换行"}`}>
        {selectedEnding ?? "无换行"}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" className="ide-menu" aria-label="换行格式">
          {(Object.keys(separators) as LineEnding[]).map(value =>
            <DropdownMenu.Item key={value} checked={value === selectedEnding} onSelect={() => apply({ lineEnding: value })}>
              {separators[value]}
            </DropdownMenu.Item>)}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>}
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className={`${triggerClass} py-1`} disabled={tab.formatChanging} data-allow-keyboard-focus aria-label={`文件编码 ${tab.encoding ? encodings[tab.encoding] : "未知"}`}>
        {tab.encoding ? encodings[tab.encoding] : "选择编码"}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" className="ide-menu" aria-label="文件编码">
          {reloadEncodings.map(value =>
            <DropdownMenu.Item key={value} onSelect={() => apply({ reload: value })}>
              以 {encodings[value].replace(" BOM", "")} 重新打开
            </DropdownMenu.Item>)}
          {!tab.encodingError && <DropdownMenu.Separator />}
          {!tab.encodingError && (Object.keys(encodings) as TextEncoding[]).map(value =>
            <DropdownMenu.Item key={value} disabled={disabled || value === tab.encoding} onSelect={() => apply({ encoding: value })}>
              转换并保存为 {encodings[value]}
            </DropdownMenu.Item>)}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  </footer>;
}
