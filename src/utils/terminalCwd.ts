export function terminalCwdFromOsc7(value: string, windows: boolean): string | undefined {
  try {
    const uri = new URL(value);
    if (uri.protocol !== "file:") return undefined;

    let path = decodeURIComponent(uri.pathname);
    if (windows) {
      path = path.replace(/\//g, "\\");
      if (uri.hostname) return `\\\\${uri.hostname}${path}`;
      return path.replace(/^\\([A-Za-z]:)/, "$1");
    }
    return uri.hostname ? `//${uri.hostname}${path}` : path;
  } catch {
    return undefined;
  }
}
