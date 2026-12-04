import { isRecord } from "../../utils/jsonTypes";

type SearchCategory = { label: string; value: string };
type SearchEngine = { name: string; url: string; proxy?: boolean; desc?: string };
export type SearchConfig = { categories: SearchCategory[]; engines: Record<string, SearchEngine[]> };

function isSearchCategory(value: unknown): value is SearchCategory {
  return isRecord(value) && typeof value.label === "string" && typeof value.value === "string";
}

function isSearchEngine(value: unknown): value is SearchEngine {
  return isRecord(value) && typeof value.name === "string" && typeof value.url === "string"
    && (value.proxy === undefined || typeof value.proxy === "boolean")
    && (value.desc === undefined || typeof value.desc === "string");
}

export function parseSearchConfig(value: unknown): SearchConfig {
  if (!isRecord(value) || !Array.isArray(value.categories) || !value.categories.every(isSearchCategory)
    || !isRecord(value.engines)) {
    throw new Error("搜索配置格式无效");
  }

  const entries: [string, SearchEngine[]][] = [];
  for (const [key, engines] of Object.entries(value.engines)) {
    if (!Array.isArray(engines) || !engines.every(isSearchEngine)) {
      throw new Error("搜索引擎配置格式无效");
    }
    entries.push([key, engines]);
  }
  return { categories: value.categories, engines: Object.fromEntries(entries) };
}
