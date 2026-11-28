const supportedExtensions = new Set(["docx", "xlsx", "xls", "csv", "pdf", "pptx", "doc", "ppt"]);

export function documentExtension(path: string): string {
    return path.split(/[/\\]/).pop()?.split(".").pop()?.toLowerCase() ?? "";
}

export function isConvertibleDocument(path: string): boolean {
    return supportedExtensions.has(documentExtension(path));
}
