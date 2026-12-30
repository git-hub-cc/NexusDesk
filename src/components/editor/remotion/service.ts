import { Channel, invoke } from "@tauri-apps/api/core";

export function isRemotionManifest(content: string) {
  try {
    const manifest = JSON.parse(content) ?? {};
    const dependencies = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies };
    return Boolean(dependencies.remotion || dependencies["@remotion/cli"]);
  } catch {
    return false;
  }
}

export type Media = { level: number; kind: "audio" | "image" | "video"; seconds: number; preview: string };
export type NativeSource = {
  path: string;
  line: number;
  column: number;
};
export type NativeText = NativeSource & { value: string };
export type NativeRow = NativeSource & {
  index: number;
  kind: string;
  label: string;
  from: number;
  end: number | null;
  depth: number;
  dynamic: boolean;
  fields: Record<string, number>;
  text?: { value: string; id: string };
};

type Response = {
  rows?: NativeRow[];
  texts?: Record<string, NativeText>;
  revision?: string;
  patch?: { source: string; from: number; to: number; insert: string };
  device?: string;
  key: string;
  closed?: boolean;
  error?: string;
  media?: Media;
  assets?: (Media & { asset: string })[];
  progress?: string;
  done?: boolean;
  cancelled?: boolean;
};

export function createService(path: string, entry?: string, onClose?: () => void) {
  const events = new Channel<Response>();
  const pending = new Map<string, (response: Response) => void>();
  let closed = false;
  events.onmessage = (data) => {
    if (data.closed) {
      closed = true;
      pending.forEach((callback) => callback({ key: "", error: "预览服务已停止" }));
      pending.clear();
      onClose?.();
    } else {
      pending.get(data.key)?.(data);
      if (!data.progress) pending.delete(data.key);
    }
  };
  const start = invoke<[string, { url: string; entries?: string[]; entry?: string }]>("remotion_start", { path, entry, events });
  return {
    start,
    async request(request: object, progress?: (message: string) => void) {
      const [id] = await start;
      if (closed) throw Error("预览服务已停止");
      const key = crypto.randomUUID();
      return new Promise<Response>((resolve, reject) => {
        pending.set(key, (data) => {
          if (data.progress) progress?.(data.progress);
          else if (data.error) reject(Error(data.error));
          else resolve(data);
        });
        invoke("remotion_request", { id, request: { ...request, key } }).catch((error) => {
          pending.delete(key);
          reject(error);
        });
      });
    },
  };
}

type ExportJob = {
  status: string;
  api: ReturnType<typeof createService>;
  listeners: Set<(message: string) => void>;
};
const jobs = new Map<string, ExportJob>();

export function watchExport(path: string, listener: (message: string) => void) {
  const job = jobs.get(path);
  listener(job?.status ?? "");
  job?.listeners.add(listener);
  return () => {
    job?.listeners.delete(listener);
  };
}

export function cancelExport(path: string) {
  return jobs.get(path)?.api.request({ action: "cancel" });
}

export async function exportVideo(
  path: string,
  api: ReturnType<typeof createService>,
  data: object,
  listener: (message: string) => void,
) {
  if (jobs.has(path)) throw Error("已有导出任务");
  const job: ExportJob = { api, status: "准备导出…", listeners: new Set([listener]) };
  jobs.set(path, job);
  listener(job.status);
  try {
    return await api.request(data, (message) => {
      job.status = message;
      job.listeners.forEach((callback) => callback(message));
    });
  } finally {
    job.listeners.forEach((callback) => callback(""));
    jobs.delete(path);
  }
}

export function releaseService(path: string, api: ReturnType<typeof createService>, stop: () => void) {
  const job = jobs.get(path);
  if (job?.api !== api) return stop();
  job.listeners.add((message) => {
    if (!message) stop();
  });
}
