import { navigationDataRequest, subscribeNavigationData } from "./navigationEvents";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ExternalLink, Globe, Plus, Search, Trash2 } from "lucide-react";
import { confirmAction, showMessage } from "@/utils/dialogs";
import engineConfigUrl from "@/assets/navigation/data/00engines.json?url";
import { loadNavigationData, mergeNavigationData, saveNavigationData, type NavigationCategory, type NavigationData, type NavigationSite, CUSTOM_CATEGORY_ID, upsertNavigationSite } from "./navigationData";
import { initializeNavigationSync } from "./navigationSync";
import { NavigationSiteDialog } from "./NavigationSiteDialog";
import { NavigationSiteIcon } from "./NavigationSiteIcon";
import { useNavigationNewTab } from "./useNavigationNewTab";
import { parseSearchConfig, type SearchConfig } from "./searchConfig";

const navIconButtonClass = "inline-flex size-[30px] shrink-0 items-center justify-center rounded-sm";
const navIconButtonIdleClass = "text-nav-muted hover:bg-nav-accent/10 hover:text-nav-accent";

function newSite(): NavigationSite { return { id: crypto.randomUUID(), title: "", url: "https://", desc: "", proxy: false }; }

export function NavigationHome({ onNavigate }: { onNavigate: (url: string, newTab?: boolean) => void }) {
  const [navigationNewTab] = useNavigationNewTab();
  const [data, setData] = useState<NavigationData>({ categories: [] });
  const [searchConfig, setSearchConfig] = useState<SearchConfig>({ categories: [], engines: {} });
  const [searchType, setSearchType] = useState("");
  const [selectedEngines, setSelectedEngines] = useState<number[]>([]);
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState("");
  const [proxyMode, setProxyMode] = useState(localStorage.getItem("proxy-mode-preference") === "true");
  const [editing, setEditing] = useState<{ categoryId: string; site: NavigationSite } | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const editedDuringLoad = useRef(false);
  const dataRef = useRef(data);
  const [dataRequest] = useState(navigationDataRequest);
  dataRef.current = data;

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [, config] = await Promise.all([
        dataRequest.load(loadNavigationData, next => { dataRef.current = next; setData(next); }),
        fetch(engineConfigUrl, { signal: AbortSignal.timeout(10000) }).then(async response => {
          if (!response.ok) throw new Error(`读取搜索配置失败 (${response.status})`);
          return parseSearchConfig(await response.json());
        }),
      ]);
      if (!alive) return;
      setSearchConfig(config);
      setSearchType(config.categories[0]?.value || "");
      setSelectedEngines(config.engines[config.categories[0]?.value || ""]?.length ? [0] : []);
      setActiveCategory(dataRef.current.categories[0]?.categoryId || "");
      setReady(true);
      setLoadError("");
    })().catch(error => {
      console.error("无法加载导航数据:", error);
      if (alive) setLoadError(String(error));
    });
    void initializeNavigationSync().then(async result => {
      if (!alive || !result) return;
      const syncedNavigation = await loadNavigationData();
      if (!alive || !syncedNavigation) return;
      if (editedDuringLoad.current) {
        const merged = mergeNavigationData(dataRef.current, syncedNavigation);
        dataRef.current = merged;
        saveNavigationData(merged);
        setData(merged);
        showMessage("云端同步已完成。同步期间你编辑了导航，已保留这些编辑并与同步结果合并。", "导航同步完成");
      } else setData(syncedNavigation);
    }).catch(error => console.error("导航云同步初始化失败:", error));
    const updatePreferences = () => {
      setProxyMode(localStorage.getItem("proxy-mode-preference") === "true");
    };
    window.addEventListener("nexusdesk-navigation-preferences-changed", updatePreferences);
    return () => {
      alive = false;
      dataRequest.changed();
      window.removeEventListener("nexusdesk-navigation-preferences-changed", updatePreferences);
    };
  }, [loadAttempt, dataRequest]);

  useEffect(() => subscribeNavigationData(next => {
    dataRequest.changed();
    dataRef.current = next;
    setData(next);
  }), [dataRequest]);

  const commit = (next: NavigationData) => { editedDuringLoad.current = true; dataRef.current = next; setData(next); saveNavigationData(next); };
  const engines = useMemo(() => (searchConfig.engines[searchType] || [])
    .map((engine, index) => ({ engine, index }))
    .filter(({ engine }) => proxyMode || !engine.proxy), [proxyMode, searchConfig, searchType]);
  const indexedCategories = useMemo(() => data.categories.map(category => ({
    category,
    searchName: category.categoryName.toLocaleLowerCase(),
    sites: category.sites.map(site => ({
      site,
      searchText: `${site.title} ${site.desc || ""} ${site.url}`.toLocaleLowerCase(),
    })),
  })), [data]);

  const submitSearch = (event: FormEvent, newTab = navigationNewTab) => {
    event.preventDefault();
    if (!query.trim() || !engines.length) return;
    engines.filter(({ index }) => selectedEngines.includes(index)).forEach(({ engine }, index) => {
      onNavigate(engine.url.replace("%s", encodeURIComponent(query.trim())), newTab || index > 0);
    });
  };

  const toggleProxy = () => {
    const next = !proxyMode;
    setProxyMode(next);
    localStorage.setItem("proxy-mode-preference", String(next));
    window.dispatchEvent(new Event("nexusdesk-navigation-preferences-changed"));
  };

  const saveSite = async (site: NavigationSite) => {
    if (!editing) return;
    const latest = await loadNavigationData();
    commit(upsertNavigationSite(latest, editing.categoryId, site));
  };

  const deleteSite = async (categoryId: string, siteId: string) => {
    if (!await confirmAction("删除这个网站？", { title: "删除网站", confirmLabel: "删除", cancelLabel: "取消" })) return;
    commit({ categories: dataRef.current.categories.map(category => category.categoryId === categoryId ? { ...category, sites: category.sites.filter(site => site.id !== siteId) } : category) });
  };

  const canEdit = (category: NavigationCategory) => category.categoryId === CUSTOM_CATEGORY_ID || category.categoryId.startsWith("custom-");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleCategories = indexedCategories.map(({ category, searchName, sites }) => ({
    category,
    sites: sites.filter(({ site, searchText }) => (proxyMode || !site.proxy) && (!normalizedQuery || searchName.includes(normalizedQuery) || searchText.includes(normalizedQuery))),
    matchesCategory: !normalizedQuery || searchName.includes(normalizedQuery),
  })).filter(item => item.matchesCategory || item.sites.length > 0);

  return <div className="h-full min-h-0 overflow-hidden bg-nav-bg text-nav-fg">
    <div className="nav-layout flex h-full min-h-0">
      <aside className="flex w-[210px] shrink-0 flex-col border-r border-nav-border bg-nav-sidebar">
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {visibleCategories.map(({ category }) => <button key={category.categoryId} type="button" onClick={() => { setActiveCategory(category.categoryId); document.getElementById(category.categoryId)?.scrollIntoView({ behavior: "smooth", block: "start" }); }} className={`block w-full truncate rounded-sm px-3 py-2 text-left text-ui-sm/4 transition-colors duration-150 ${activeCategory === category.categoryId ? "bg-nav-accent/10 text-nav-accent" : "text-nav-muted hover:bg-ide-hover hover:text-nav-fg"}`}>
            {category.categoryName}
          </button>)}
        </div>
        <div className="flex items-center justify-between border-t border-nav-border px-3 py-3">
          <button
            type="button"
            title={proxyMode ? "关闭代理资源显示" : "显示代理资源"}
            aria-pressed={proxyMode}
            onClick={toggleProxy}
            className={`inline-flex shrink-0 items-center gap-2 rounded-sm px-2 py-1.5 text-ui-sm/4 ${proxyMode ? "bg-nav-accent/10 text-nav-accent" : navIconButtonIdleClass}`}
          >
            <Globe size={14} aria-hidden="true" />
            <span>显示代理资源</span>
          </button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="nav-main mx-auto max-w-[1500px] px-8 py-7">
          <section className="nav-search mb-8">
            <div className="mb-4 flex flex-wrap gap-1.5">{searchConfig.categories.map(category => <button key={category.value} onClick={() => { setSearchType(category.value); setSelectedEngines(searchConfig.engines[category.value]?.length ? [0] : []); }} className={`rounded-sm px-3 py-1.5 text-ui-sm/4 transition-colors duration-150 ${searchType === category.value ? "bg-ide-accent text-ide-text-on-accent" : "text-nav-muted hover:bg-ide-hover hover:text-nav-fg"}`}>{category.label}</button>)}</div>
            <form onSubmit={submitSearch} className="flex h-12 items-center gap-3 rounded-md border border-ide-border bg-nav-sidebar px-4 focus-within:border-ide-accent">
              <Search size={14} className="shrink-0 opacity-60" />
              <input aria-label="搜索" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
                if (event.key === "Enter" && event.ctrlKey && !event.nativeEvent.isComposing) submitSearch(event, true);
              }} placeholder="搜索网络内容..." className="min-w-0 flex-1 bg-transparent text-ui-title outline-none" />
              <button type="submit" aria-label="开始搜索" title="搜索（Ctrl+点击或 Ctrl+Enter 在新标签页打开）" onClick={event => {
                if (event.ctrlKey) submitSearch(event, true);
              }} className={`${navIconButtonClass} ${navIconButtonIdleClass}`}><ExternalLink size={14} /></button>
            </form>
            <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(min(100%,9rem),1fr))] gap-x-4 gap-y-2">
              {engines.map(({ engine, index }) => <label key={`${searchType}-${index}`} title={engine.desc ? `${engine.name} · ${engine.desc}` : engine.name} className="flex min-w-0 items-center gap-1.5 text-ui-sm/4 opacity-70">
                <input type="checkbox" className="shrink-0" checked={selectedEngines.includes(index)} onChange={event => setSelectedEngines(current => event.target.checked ? [...current, index] : current.filter(selected => selected !== index))} />
                <span className="truncate">{engine.name}</span>
              </label>)}
            </div>
          </section>
            {!ready ? <div className="py-12 text-ui-title opacity-60" role={loadError ? "alert" : "status"}>{loadError ? <><span>导航加载失败：{loadError}</span><button type="button" className="ml-3 underline" onClick={() => { setLoadError(""); setLoadAttempt(attempt => attempt + 1); }}>重试</button></> : "正在加载导航..."}</div> : visibleCategories.map(({ category, sites }) => <section id={category.categoryId} key={category.categoryId} className="mb-9 scroll-mt-6 [content-visibility:auto] [contain-intrinsic-size:auto_420px]">
            <header className="mb-4 flex items-center justify-between border-b border-nav-border pb-2">
              <h2 className="text-ui-heading font-semibold">{category.categoryName}</h2>
              {canEdit(category) && <button type="button" className="flex items-center gap-1 rounded-sm px-2 py-1 text-ui-sm/4 text-nav-muted hover:bg-nav-accent/10 hover:text-nav-accent" onClick={() => setEditing({ categoryId: category.categoryId, site: newSite() })}><Plus size={14} />新增网站</button>}
            </header>
            <div className="nav-card-grid grid grid-cols-[repeat(auto-fill,minmax(195px,1fr))] gap-2.5">
              {sites.map(({ site }) => <article key={site.id || site.url} className="group relative min-h-[98px] rounded-md border border-nav-border bg-nav-card p-3 transition-colors duration-150 hover:border-nav-accent/60 hover:bg-nav-accent/5">
                {site.proxy && <span title="需代理" className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-ide-warning" />}
                <button type="button" onClick={event => onNavigate(site.url, navigationNewTab || event.ctrlKey)} className="w-full text-left" title={site.url}>
                  <div className="flex min-w-0 items-center gap-2.5">
                    <NavigationSiteIcon icon={site.icon} />
                    <h3 className="truncate text-ui-title font-medium">{site.title}</h3>
                  </div>
                  <p className="mt-2 line-clamp-2 text-ui-sm/4 leading-5 opacity-60">{site.desc || site.url}</p>
                </button>
                {canEdit(category) && <div className="absolute bottom-2 right-2 hidden gap-1 group-hover:flex [@media(hover:none)]:flex">
                  <button type="button" className="inline-flex h-6 min-w-7 items-center justify-center rounded-xs bg-nav-sidebar px-1.5 text-ui-xs text-nav-muted hover:text-nav-accent" title="编辑" onClick={() => setEditing({ categoryId: category.categoryId, site })}>编辑</button>
                  <button type="button" className="inline-flex h-6 min-w-7 items-center justify-center rounded-xs bg-nav-sidebar px-1.5 text-ui-xs text-nav-muted hover:text-ide-status-red" title="删除" onClick={() => deleteSite(category.categoryId, site.id)}><Trash2 size={14} /></button>
                </div>}
              </article>)}
            </div>
          </section>)}
        </div>
      </main>
    </div>
    {editing && <NavigationSiteDialog key={editing.site.id} site={editing.site}
      mode={data.categories.find(category => category.categoryId === editing.categoryId)?.sites.some(site => site.id === editing.site.id) ? "edit" : "add"}
      onSave={saveSite} onClose={() => setEditing(null)} />}
  </div>;
}
