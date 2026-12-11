import { File, FileCode, FileJson, FileText, Image, FileArchive, FileAudio, FileVideo, Settings, Folder, FolderOpen, FileType, FolderCode, FolderCog, FolderGit2, FolderClosed, FolderCheck, FileSpreadsheet, Database, Braces, FileTerminal, Globe } from "lucide-react";
import { isAudio } from "@/utils/assets";

export function FileIcon({ name, directory = false, open = false }: { name: string; directory?: boolean; open?: boolean }) {
  if (directory) {
    const lower = name.toLowerCase();
    const [ClosedIcon, color] = ["src", "source", "lib", "utils", "components"].includes(lower) ? [FolderCode, "var(--ide-link)"]
      : ["test", "tests", "__tests__", "spec"].includes(lower) ? [FolderCheck, "var(--ide-success)"]
      : ["assets", "images", "public", "static"].includes(lower) ? [Folder, "var(--ide-syntax-type)"]
      : lower === ".git" ? [FolderGit2, "var(--ide-syntax-keyword)"]
      : [".idea", ".vscode", ".config", "config", ".nexus"].includes(lower) ? [FolderCog, "var(--ide-syntax-meta)"]
      : ["node_modules", "vendor", "target", "dist", "build"].includes(lower) ? [FolderClosed, "color-mix(in srgb, var(--ide-syntax-keyword) 50%, var(--ide-text-muted))"]
      : [Folder, "var(--ide-warning)"];
    const Icon = open ? FolderOpen : ClosedIcon;
    return <Icon size={14} className="shrink-0" style={{ color }} aria-hidden="true" />;
  }
  const lower = name.toLowerCase();
  const ext = lower.split(".").pop() ?? "";
  const [Icon, color] = lower === ".gitignore" || /^(dockerfile|makefile|\.env.*)$/.test(lower)
    ? [Settings, "var(--ide-syntax-meta)"]
    : ["json", "jsonc"].includes(ext) ? [FileJson, "var(--ide-warning)"]
    : ext === "tsx" ? [Braces, "var(--ide-link)"]
    : ext === "jsx" ? [Braces, "var(--ide-syntax-component)"]
    : ["ts", "mts", "cts"].includes(ext) ? [FileCode, "var(--ide-link)"]
    : ext === "qml" ? [FileCode, "var(--ide-success)"]
    : ["sh", "bash", "zsh", "ps1", "bat", "cmd"].includes(ext) ? [FileTerminal, "var(--ide-success)"]
    : ["sql", "db", "sqlite", "sqlite3"].includes(ext) ? [Database, "var(--ide-warning)"]
    : ["csv", "tsv", "xls", "xlsx"].includes(ext) ? [FileSpreadsheet, "var(--ide-success)"]
    : ["css", "scss", "sass", "less"].includes(ext) ? [FileCode, "var(--ide-syntax-type)"]
    : ["js", "jsx", "mjs", "cjs"].includes(ext) ? [FileCode, "var(--ide-warning)"]
    : ["rs"].includes(ext) ? [FileCode, "var(--ide-syntax-keyword)"]
    : ["py", "java", "c", "h", "cpp", "go", "vue", "html", "css", "scss", "sh", "ps1", "sql"].includes(ext) ? [FileCode, "var(--ide-syntax-string)"]
    : ["md", "mdx", "txt"].includes(ext) ? [FileText, "var(--ide-link-muted)"]
    : ["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"].includes(ext) ? [Image, "var(--ide-syntax-type)"]
    : ["zip", "tar", "gz", "7z", "rar"].includes(ext) ? [FileArchive, "color-mix(in srgb, var(--ide-warning) 55%, var(--ide-syntax-meta))"]
    : isAudio(name) || ext === "ogg" ? [FileAudio, "var(--ide-syntax-type)"]
    : ["mp4", "webm", "mov"].includes(ext) ? [FileVideo, "var(--ide-syntax-type)"]
    : ["toml", "yaml", "yml", "ini", "xml", "lock"].includes(ext) ? [Settings, "var(--ide-syntax-meta)"]
    : ["ttf", "woff", "woff2", "otf"].includes(ext) ? [FileType, "var(--ide-syntax-meta)"]
    : ["http", "rest"].includes(ext) ? [Globe, "var(--ide-accent)"]
    : [File, "var(--ide-text-secondary)"];
  return <Icon size={14} className="shrink-0" style={{ color }} aria-hidden="true" />;
}
