import type { GraphCategory } from "../../../utils/api";
import { samePath } from "../../../utils/paths";

export function isMissingGraphFile(category: GraphCategory, path: string) {
  return category.missingFiles.some(file => samePath(file, path));
}

export function findGraphFile(category: GraphCategory, path: string) {
  return category.files.find(file => samePath(file, path) && !isMissingGraphFile(category, file));
}

export interface GraphData {
  root: string | null;
  categories: GraphCategory[];
  counts: Map<string, number>;
  error: string;
}

export function createGraphDataResource(dependencies: {
  root: () => string | null;
  query: () => Promise<{ categories: GraphCategory[]; counts: Record<string, number>; error: string }>;
}) {
  const empty = (root: string | null): GraphData => ({ root, categories: [], counts: new Map(), error: "" });
  let snapshot = empty(null);
  let generation = 0;
  let pending: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const publish = (value: GraphData) => {
    snapshot = value;
    listeners.forEach(listener => listener());
  };
  const refresh = (): Promise<void> => {
    const root = dependencies.root();
    if (snapshot.root !== root) {
      generation++;
      pending = undefined;
      publish(empty(root));
    }
    if (!root) return Promise.resolve();
    if (pending) return pending;
    const token = generation;
    const current = () => generation === token && dependencies.root() === root;
    const request = (async () => {
      try {
        const result = await dependencies.query();
        if (!current()) return;
        publish({ root, categories: result.categories, counts: new Map(Object.entries(result.counts)), error: result.error });
      } catch (error) {
        if (current()) publish({ ...snapshot, error: String(error) });
      }
    })().finally(() => { if (pending === request) pending = undefined; });
    pending = request;
    return request;
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh,
    invalidate: () => { generation++; pending = undefined; },
  };
}
