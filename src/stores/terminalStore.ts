import { create } from "zustand";
import { persist } from "zustand/middleware";
import { globalJsonStorage } from "@/utils/globalSettings";
import { invoke } from "@tauri-apps/api/core";
import { isRemotePath, remotePath } from "@/features/workspace/utils/remote";
import { useAndroidAlertStore } from "./androidAlertStore";

export const DEFAULT_HISTORY_TRANSPARENCY = 25;

export interface TerminalProfile {
  id: string;
  name: string;
  command: string;
  icon?: string;
}

export function getTerminalIcon(profile: Pick<TerminalProfile, "name" | "command" | "icon">): string {
  return profile.icon ?? (/codex/i.test(profile.command) || /codex/i.test(profile.name) ? "codex" : "terminal");
}

export interface SessionInfo {
  icon?: string;
  remoteId?: string;
  id: string;
  name: string;
  command: string;
  cwd: string | null;
  isPinned?: boolean;
  initialPaste?: string;
  browserTabId?: string;
}

export interface TerminalFocusRequest {
  sessionId: string;
}

interface TerminalState {
  profiles: TerminalProfile[];
  autoResizeTerminal: boolean;
  setAutoResizeTerminal: (enabled: boolean) => void;
  historyTransparency: number;
  setHistoryTransparency: (value: number) => void;
  saveProfiles: (profiles: TerminalProfile[]) => void;
  sessions: SessionInfo[];
  activeSessionId: string;
  focusRequest: TerminalFocusRequest | null;
  launchError: string;
  clearLaunchError: () => void;
  createSession: (profile: TerminalProfile, cwd: string | null, initialPaste?: string, browserTabId?: string) => Promise<boolean>;
  updateSessionCwd: (id: string, cwd: string) => void;
  removeSession: (id: string) => void;
  setActiveSessionId: (id: string) => void;
  reorderSessions: (oldIndex: number, newIndex: number) => void;
  toggleSessionPin: (id: string) => void;
}

export const useTerminalStore = create<TerminalState>()(persist(
  (set) => ({
    profiles: [
      { id: "shell", name: "终端", command: "" },
      { id: "codex", name: "Codex", command: "codex" },
    ],
    autoResizeTerminal: true,
    setAutoResizeTerminal: (enabled) => set({ autoResizeTerminal: enabled }),
    historyTransparency: DEFAULT_HISTORY_TRANSPARENCY,
    setHistoryTransparency: (value) => set({ historyTransparency: Number.isFinite(value) ? Math.min(80, Math.max(0, Math.round(value))) : DEFAULT_HISTORY_TRANSPARENCY }),
    saveProfiles: (profiles) => set({ profiles }),
    sessions: [],
    activeSessionId: "",
    focusRequest: null,
    launchError: "",
    clearLaunchError: () => set({ launchError: "" }),
    createSession: async (profile, cwd, initialPaste, browserTabId) => {
      const sessionName = profile.name;
      const remote = isRemotePath(cwd) ? remotePath(cwd) : undefined;
      try {
        if (!remote) await invoke("check_terminal_command", { command: profile.command, cwd });
      } catch (error) {
        set({ launchError: `无法启动 ${sessionName}：${String(error)}` });
        return false;
      }
      const session = { id: crypto.randomUUID(), name: remote ? `SSH · ${sessionName}` : sessionName, command: profile.command, icon: getTerminalIcon(profile), cwd, remoteId: remote?.id, initialPaste, browserTabId };
      set(state => ({
        launchError: "",
        sessions: [...state.sessions, session],
        activeSessionId: session.id,
        focusRequest: { sessionId: session.id },
      }));
      return true;
    },
    updateSessionCwd: (id, cwd) => set(state => {
      const session = state.sessions.find(item => item.id === id);
      if (!session || session.cwd === cwd) return state;
      return { sessions: state.sessions.map(item => item.id === id ? { ...item, cwd } : item) };
    }),
    removeSession: (id) => {
      if (useAndroidAlertStore.getState().rule?.sessionId === id) {
        useAndroidAlertStore.setState({ rule: null });
      }
      set(state => {
        const remaining = state.sessions.filter(s => s.id !== id);
        let nextActiveId = state.activeSessionId;
        if (state.activeSessionId === id) {
          nextActiveId = remaining[remaining.length - 1]?.id ?? "";
        }
        return {
          sessions: remaining,
          activeSessionId: nextActiveId,
          focusRequest: state.focusRequest?.sessionId === id ? null : state.focusRequest,
        };
      });
    },
    setActiveSessionId: (id) => set({ activeSessionId: id, focusRequest: { sessionId: id } }),
    reorderSessions: (oldIndex, newIndex) => set(state => {
      if (oldIndex < 0 || newIndex < 0 || oldIndex >= state.sessions.length || newIndex >= state.sessions.length || oldIndex === newIndex) return state;
      const sessions = [...state.sessions];
      const [session] = sessions.splice(oldIndex, 1);
      sessions.splice(newIndex, 0, session);
      return { sessions: [...sessions.filter(item => item.isPinned), ...sessions.filter(item => !item.isPinned)] };
    }),
    toggleSessionPin: (id) => set(state => {
      const sessions = state.sessions.map(session => session.id === id ? { ...session, isPinned: !session.isPinned } : session);
      return { sessions: [...sessions.filter(item => item.isPinned), ...sessions.filter(item => !item.isPinned)] };
    }),
  }),
  {
    name: "nexusdesk-terminal-profiles",
    storage: globalJsonStorage,
    version: 1,
    partialize: (state) => ({ profiles: state.profiles, historyTransparency: state.historyTransparency, autoResizeTerminal: state.autoResizeTerminal }),
  }
));
