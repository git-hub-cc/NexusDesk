(() => {
  if (window.top !== window) return;
  if (location.protocol !== 'https:') return;
  const edgeStore = location.hostname === 'microsoftedge.microsoft.com';
  if (edgeStore) {
    // 商店同时检查 UA-CH 品牌和私有接口，仅在此域名补充 WebView2 缺少的部分。
    const data = navigator.userAgentData;
    if (data && !data.brands.some(item => item.brand.includes('Microsoft Edge'))) {
      const brands = [...data.brands, { brand: 'Microsoft Edge', version: /(?:Edg|Chrome)\/(\d+)/.exec(navigator.userAgent)?.[1] || '142' }];
      const adapted = new Proxy(data, {
        get(target, key) {
          if (key === 'brands') return brands;
          if (key === 'toJSON') return () => ({ brands, mobile: target.mobile, platform: target.platform });
          if (key === 'getHighEntropyValues') return async hints => ({ ...await target.getHighEntropyValues(hints), brands });
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => adapted });
    }
    const chrome = window.chrome ||= {};
    chrome.webstorePrivate ||= { isInIncognitoMode: callback => callback(false) };
  }
  if (!edgeStore && location.hostname !== 'chromewebstore.google.com') return;
  // 在商店处理之前接管安装点击，兼容单页路由跳转。
  window.addEventListener('click', event => {
    const detail = edgeStore ? /^\/addons\/detail\/(?:[^/]+\/)?[a-p]{32}\/?$/ : /^\/detail\/(?:[^/]+\/)?[a-p]{32}\/?$/;
    const detailPage = detail.test(location.pathname);
    if (!detailPage && !(edgeStore && location.pathname.startsWith('/addons/'))) return;
    const button = event.composedPath().find(node => node?.matches?.('button, [role="button"], [id^="installButton-"]'));
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
    const text = (button.getAttribute('aria-label') || button.textContent || '').trim();
    const installButton = edgeStore
      ? /^installButton-[a-p]{32}(?:-|$)/.test(button.id || '') || /^(?:Get|获取|取得|取得擴充功能|Obtenir)$/i.test(text)
      : /^(?:Add to Chrome|Add to Chromium|添加至 Chrome|添加到 Chrome|添加至Chrome|添加到Chrome|添加扩展程序|添加扩展|添加拓展)$/i.test(text);
    if (!installButton) return;
    let source = location.href;
    if (edgeStore && !detailPage) {
      const id = /^installButton-([a-p]{32})(?:-|$)/.exec(button.id || '')?.[1];
      if (!id) return;
      // 搜索页使用按钮对应的详情地址，保持后台仅接受商店详情链接的校验。
      source = 'https://microsoftedge.microsoft.com/addons/detail/' + id;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    location.href = 'nexusdesk-extension://install?source=' + encodeURIComponent(source);
  }, true);
})();
