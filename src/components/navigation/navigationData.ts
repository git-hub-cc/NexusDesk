import { isRecord, stableJson } from "@/utils/jsonTypes";
import { NAVIGATION_DATA_CHANGED } from "./navigationEvents";
import resourceDataUrl from "@/assets/navigation/data/01资源.json?url";
import serviceDataUrl from "@/assets/navigation/data/02服务.json?url";
import { settingsStorage } from "@/utils/globalSettings";

export type NavigationSite = {
  id: string;
  title: string;
  url: string;
  desc?: string;
  icon?: string | { sprite: string; x: number; y: number; width: number; height: number; spriteWidth: number; spriteHeight: number };
  proxy?: boolean;
};

export type NavigationCategory = { categoryId: string; categoryName: string; sites: NavigationSite[] };
export type NavigationData = { categories: NavigationCategory[] };

const STORAGE_KEY = "nexusdesk-navigation-data-v1";
const sourceFiles = [serviceDataUrl, resourceDataUrl];
const FIRST_SERVICE_CATEGORY_ID = "wenjianchuanshuyugeshizhuanhuan";
export const CUSTOM_CATEGORY_ID = "custom-user-sites";

export function navigationFaviconUrl(value: string): string {
  const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname) throw new Error("请输入 HTTP 或 HTTPS 网站地址");
  return `${url.origin}/favicon.ico`;
}

export function findNavigationBookmark(data: NavigationData, url: string): NavigationSite | undefined {
  return data.categories.find(category => category.categoryId === CUSTOM_CATEGORY_ID)?.sites.find(site => {
    try { return new URL(site.url).href === new URL(url).href; }
    catch { return false; }
  });
}

export function upsertNavigationSite(data: NavigationData, categoryId: string, site: NavigationSite): NavigationData {
  let categories = data.categories;
  if (!categories.some(category => category.categoryId === categoryId)) {
    if (categoryId !== CUSTOM_CATEGORY_ID) throw new Error("导航分类已不存在，请重新打开后再试");
    categories = [{ categoryId, categoryName: "我的导航", sites: [] }, ...categories];
  }
  return { categories: categories.map(category => {
    if (category.categoryId !== categoryId) return category;
    const duplicate = category.sites.find(item => {
      if (item.id === site.id) return false;
      try { return new URL(item.url).href === new URL(site.url).href; }
      catch { return false; }
    });
    if (duplicate) throw new Error("该网址已存在，请编辑已有网站");
    const exists = category.sites.some(item => item.id === site.id);
    return { ...category, sites: exists ? category.sites.map(item => item.id === site.id ? site : item) : [site, ...category.sites] };
  }) };
}

function parseIcon(value: unknown): NavigationSite["icon"] {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  const { sprite, x, y, width, height, spriteWidth, spriteHeight } = value;
  if (typeof sprite === "string" && typeof x === "number" && typeof y === "number"
    && typeof width === "number" && typeof height === "number"
    && typeof spriteWidth === "number" && typeof spriteHeight === "number"
    && [x, y, width, height, spriteWidth, spriteHeight].every(Number.isFinite)
    && x >= 0 && y >= 0 && width > 0 && height > 0 && spriteWidth > 0 && spriteHeight > 0) {
    return { sprite, x, y, width, height, spriteWidth, spriteHeight };
  }
  return undefined;
}

function parseSites(input: unknown[]): NavigationSite[] {
  const sites: NavigationSite[] = [];
  for (const value of input) {
    if (!isRecord(value) || typeof value.title !== "string" || !value.title
      || typeof value.url !== "string" || !value.url) continue;
    const site: NavigationSite = {
      id: typeof value.id === "string" ? value.id : "",
      title: value.title,
      url: value.url,
    };
    if (typeof value.desc === "string") site.desc = value.desc;
    const icon = parseIcon(value.icon);
    if (icon !== undefined) site.icon = icon;
    if (typeof value.proxy === "boolean") site.proxy = value.proxy;
    sites.push(site);
  }
  return sites;
}

function parseData(value: unknown): NavigationData | null {
  if (!isRecord(value) || !Array.isArray(value.categories)) return null;
  const categories: NavigationCategory[] = [];
  const entries: unknown[] = value.categories;
  for (const category of entries) {
    if (!isRecord(category) || typeof category.categoryId !== "string" || !category.categoryId
      || typeof category.categoryName !== "string" || !category.categoryName || !Array.isArray(category.sites)) continue;
    categories.push({ categoryId: category.categoryId, categoryName: category.categoryName, sites: parseSites(category.sites) });
  }
  return entries.length && !categories.length ? null : { categories };
}

function siteKey(site: NavigationSite) {
  return site.url.toLocaleLowerCase();
}

function mergeCategories(...groups: NavigationCategory[][]): NavigationCategory[] {
  const categories = new Map<string, NavigationCategory>();
  for (const group of groups) for (const incoming of group) {
    if (!incoming?.categoryId || !incoming.categoryName || !Array.isArray(incoming.sites)) continue;
    const category = categories.get(incoming.categoryId) ?? { ...incoming, sites: [] };
    const known = new Set(category.sites.map(siteKey));
    for (const site of incoming.sites) {
      if (!site?.url || !site?.title || known.has(siteKey(site))) continue;
      category.sites.push({ ...site, id: site.id || crypto.randomUUID() });
      known.add(siteKey(site));
    }
    categories.set(incoming.categoryId, category);
  }
  return [...categories.values()];
}

export function mergeNavigationData(primary: NavigationData, secondary: NavigationData): NavigationData {
  return { categories: mergeCategories(primary.categories, secondary.categories) };
}

async function loadBundledData(): Promise<NavigationData> {
  const data = await Promise.all(sourceFiles.map(async url => {
    const response = await fetch(url);
    if (!response.ok) throw new Error("读取导航数据失败");
    return parseData(await response.json())?.categories ?? [];
  }));
  return { categories: mergeCategories(...data) };
}

export async function loadNavigationData(): Promise<NavigationData> {
  let original: unknown;
  let stored: NavigationData | null = null;
  try {
    original = JSON.parse(settingsStorage.getItem(STORAGE_KEY) ?? "null");
    stored = parseData(original);
  }
  catch { /* 损坏的配置使用内置数据。 */ }
  if (stored) {
    const custom = stored.categories.find(category => category.categoryId === CUSTOM_CATEGORY_ID)
      ?? { categoryId: CUSTOM_CATEGORY_ID, categoryName: "我的导航", sites: [] };
    const categories = stored.categories.filter(category => category.categoryId !== CUSTOM_CATEGORY_ID);
    const serviceStart = Math.max(0, categories.findIndex(category => category.categoryId === FIRST_SERVICE_CATEGORY_ID));
    const normalized = { categories: [custom, ...categories.slice(serviceStart), ...categories.slice(0, serviceStart)].map(category => ({
      ...category,
      sites: category.sites.map(site => ({ ...site, id: site.id || crypto.randomUUID() })),
    })) };
    if (stableJson(normalized) !== stableJson(original)) saveNavigationData(normalized);
    return normalized;
  }

  const base = await loadBundledData();
  const data = { categories: [{ categoryId: CUSTOM_CATEGORY_ID, categoryName: "我的导航", sites: [] }, ...base.categories] };
  saveNavigationData(data);
  return data;
}

export function saveNavigationData(data: NavigationData) {
  settingsStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  window.dispatchEvent(new CustomEvent(NAVIGATION_DATA_CHANGED, { detail: data }));
}
