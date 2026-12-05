import { useLayoutStore } from "@/stores/layoutStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { fsApi } from "@/utils/api";

export async function openCategoryTerminal(project: string, category: string, partition: "logical" | "graph") {
  const cwd = await fsApi.prepareCategorySandbox(project, category, partition);
  if (useWorkspaceStore.getState().rootPath !== project) return;

  const { profiles, createSession } = useTerminalStore.getState();
  const profile = profiles.find(profile => profile.id === "shell") || { id: "shell", name: "终端", command: "" };
  if (!await createSession(profile, cwd)) throw new Error(useTerminalStore.getState().launchError);
  useLayoutStore.getState().openBottomPanel("terminal");
}
