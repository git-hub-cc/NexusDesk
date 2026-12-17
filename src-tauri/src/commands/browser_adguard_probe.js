(() => {
  if (window.top !== window || window.__nexusAdguardProbe) return;
  window.__nexusAdguardProbe = true;
  const deadline = Date.now() + 10_000;
  const check = async () => {
    try {
      // AdGuard 5.6 的 IsInit 在过滤引擎 start 完成之后设置。
      const initialized = await window.chrome.runtime.sendMessage({
        handlerName: 'app',
        type: 'getIsAppInitialized',
      });
      if (initialized === true) {
        location.href = '__READY_URL__';
        return;
      }
    } catch {
      // 后台服务仍在启动时，下一次轮询重新唤醒并查询。
    }
    if (Date.now() < deadline) setTimeout(check, 100);
  };
  void check();
})();
