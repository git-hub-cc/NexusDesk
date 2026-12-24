import { useEffect, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { fsApi } from "@/utils/api";
import { createGraphDataResource } from "@/features/graph/utils/graphData";
import { findWorkspaceFile } from "@/features/workspace/utils/workspaceFile";
import { useWorkspaceStore } from "@/stores/workspaceStore";

let queryQueue: Promise<unknown> = Promise.resolve();
function enqueueQuery(root: string | null, overlays: Record<string, string>, name?: string) {
  const request = queryQueue.catch(() => {}).then(() => fsApi.queryGraphIndex(root, overlays, name));
  queryQueue = request;
  return request;
}
function query(name?: string) {
  const state = useWorkspaceStore.getState();
  const overlays = Object.fromEntries([...state.leftTabs, ...state.rightTabs]
    .filter(tab => /\.tree$/i.test(tab.path) && tab.content !== undefined)
    .map(tab => [tab.path, tab.content!]));
  return enqueueQuery(state.rootPath, overlays, name);
}
export async function queryReverseTree(name: string) {
  const root = useWorkspaceStore.getState().rootPath;
  const result = await query(name);
  if (useWorkspaceStore.getState().rootPath !== root) throw new Error("工作区已切换");
  if (result.error) throw new Error(result.error);
  return result.reverseTree!;
}
const resource = createGraphDataResource({
  root: () => useWorkspaceStore.getState().rootPath,
  query,
});
const empty = { root: null, categories: [], counts: new Map<string, number>(), error: "" };
let consumers = 0;
let disconnect: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function refresh() {
  clearTimeout(timer);
  return resource.refresh();
}

function connect() {
  if (consumers++ === 0) {
    const receive = () => {
      resource.invalidate();
      clearTimeout(timer);
      timer = setTimeout(() => { void refresh(); }, 40);
    };
    const stop = useWorkspaceStore.subscribe((state, previous) => {
      if (state.rootPath !== previous.rootPath) {
        resource.invalidate();
        void resource.refresh();
      } else if (state.indexRevision !== previous.indexRevision) receive();
      else if (state.leftTabs !== previous.leftTabs || state.rightTabs !== previous.rightTabs) {
        const tabs = [...state.leftTabs, ...state.rightTabs];
        const oldTabs = [...previous.leftTabs, ...previous.rightTabs];
        if ([...tabs, ...oldTabs].some(tab => /\.tree$/i.test(tab.path)
          && findWorkspaceFile(tabs, tab.path)?.content !== findWorkspaceFile(oldTabs, tab.path)?.content)) receive();
      }
    });
    const events = ["nexusdesk:graph-updated", "nexusdesk:files-moved"];
    events.forEach(event => window.addEventListener(event, receive));
    let active = true;
    const graphSync = listen("nexusdesk-graph-data-changed", () => { if (active) receive(); });
    void graphSync.catch(console.error);
    disconnect = () => {
      active = false;
      void graphSync.then(unlisten => unlisten(), () => {});
      clearTimeout(timer);
      stop();
      events.forEach(event => window.removeEventListener(event, receive));
      resource.invalidate();
    };
    resource.invalidate();
    void resource.refresh();
  }
  return () => { if (--consumers === 0) { disconnect?.(); disconnect = undefined; } };
}

export function useGraphData(enabled = true, retainWhenDisabled = false) {
  const root = useWorkspaceStore(state => state.rootPath);
  const data = useSyncExternalStore(resource.subscribe, resource.getSnapshot);
  useEffect(() => { if (enabled) return connect(); }, [enabled]);
  return { ...((enabled || retainWhenDisabled) && data.root === root ? data : empty), refresh };
}

useWorkspaceStore.subscribe((state, previous) => {
  if (state.rootPath !== previous.rootPath) {
    void enqueueQuery(null, {}).catch(() => {});
  }
});
