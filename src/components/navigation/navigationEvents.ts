import type { NavigationData } from "./navigationData";

export const NAVIGATION_DATA_CHANGED = "nexusdesk-navigation-data-changed";

export function subscribeNavigationData(onChange: (data: NavigationData) => void): () => void {
  const update = (event: Event) => onChange((event as CustomEvent<NavigationData>).detail);
  window.addEventListener(NAVIGATION_DATA_CHANGED, update);
  return () => window.removeEventListener(NAVIGATION_DATA_CHANGED, update);
}

export function navigationDataRequest() {
  let revision = 0;
  let disposed = false;
  return {
    changed: () => { revision++; },
    dispose: () => { disposed = true; },
    async load<T>(request: () => Promise<T>, apply: (value: T) => void): Promise<void> {
      const current = ++revision;
      const value = await request();
      if (!disposed && current === revision) apply(value);
    },
  };
}
