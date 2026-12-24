const supportedExtensions = new Set(["docx", "xlsx", "xls", "csv", "pdf", "pptx", "doc", "ppt"]);
const ocrExtensions = new Set(["pdf", "png", "jpg", "jpeg", "webp", "bmp", "gif"]);

export function documentExtension(path: string): string {
    return path.split(/[/\\]/).pop()?.split(".").pop()?.toLowerCase() ?? "";
}

export function isConvertibleDocument(path: string): boolean {
    return supportedExtensions.has(documentExtension(path));
}

export function isOcrDocument(path: string): boolean {
    return ocrExtensions.has(documentExtension(path));
}
