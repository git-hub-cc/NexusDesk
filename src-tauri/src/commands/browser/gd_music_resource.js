// eslint-disable-next-line no-unused-vars -- 由 Rust 拼接调用。
function pollGdMusicResource(key, url) {
  if (location.origin !== "https://music.gdstudio.org" || document.readyState === "loading") {
    return null;
  }
  if (Object.hasOwn(window, key)) {
    const result = window[key];
    if (result !== null) delete window[key];
    return result;
  }
  window[key] = null;
  void (async () => {
    try {
      const response = await fetch(url, {
        mode: "same-origin",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      const mitigation = response.headers.get("cf-mitigated");
      window[key] = {
        status: response.type === "opaqueredirect" ? 302 : response.status,
        mitigation,
        ray: response.headers.get("cf-ray"),
        contentType: response.headers.get("content-type"),
        body: response.ok && mitigation?.toLowerCase() !== "challenge" ? await response.text() : "",
      };
    } catch (error) {
      window[key] = { error: error.name === "TimeoutError" ? "请求超时" : "无法获取资源" };
    }
  })();
  return null;
}
