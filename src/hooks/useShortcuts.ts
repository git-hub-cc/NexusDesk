import { useEffect } from "react";
import { flushPendingWrites, useWorkspaceStore } from "@/stores/workspaceStore";
import { showError } from "@/utils/dialogs";

const SHIFT_TAP_INTERVAL = 300;

export const useShortcuts = (openSearch: () => void, openRecent: () => void) => {
  useEffect(() => {
    let shiftPress: { code: string; time: number } | null = null;
    let lastShiftRelease = -Infinity;
    const reset = () => {
      shiftPress = null;
      lastShiftRelease = -Infinity;
    };

    const handleShift = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey
        || (event.target instanceof Element && event.target.closest(".dialog-shell:not([data-allow-double-shift])"))) {
        reset();
        return;
      }
      if (event.key !== "Shift") {
        if (event.type === "keydown") reset();
        return;
      }
      if (event.type === "keydown") {
        if (event.repeat) return;
        if (shiftPress) reset();
        else shiftPress = { code: event.code, time: event.timeStamp };
        return;
      }

      const press = shiftPress;
      shiftPress = null;
      if (!press || event.shiftKey || press.code !== event.code || event.timeStamp - press.time > SHIFT_TAP_INTERVAL) {
        reset();
        return;
      }
      if (event.timeStamp - lastShiftRelease <= SHIFT_TAP_INTERVAL) {
        reset();
        event.preventDefault();
        openSearch();
      } else {
        lastShiftRelease = event.timeStamp;
      }
    };

    // 终端等组件会拦截键盘事件，需在捕获阶段识别双击 Shift。
    window.addEventListener("keydown", handleShift, true);
    window.addEventListener("keyup", handleShift, true);
    window.addEventListener("compositionstart", reset, true);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", handleShift, true);
      window.removeEventListener("keyup", handleShift, true);
      window.removeEventListener("compositionstart", reset, true);
      window.removeEventListener("blur", reset);
    };
  }, [openSearch]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
      const mod = isMac ? e.metaKey : e.ctrlKey;

      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void flushPendingWrites().catch(error => showError(String(error)));
        return;
      }

      if (e.altKey && !mod && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        const state = useWorkspaceStore.getState();
        const tabs = state.focusedPane === "left" ? state.leftTabs : state.rightTabs;
        const activeId = state.focusedPane === "left" ? state.activeLeftTabId : state.activeRightTabId;
        
        if (tabs.length > 1 && activeId) {
          const currentIndex = tabs.findIndex(t => t.id === activeId);
          let nextIndex = e.key === "ArrowLeft" ? currentIndex - 1 : currentIndex + 1;
          if (nextIndex < 0) nextIndex = tabs.length - 1;
          if (nextIndex >= tabs.length) nextIndex = 0;
          
          state.setActiveTab(tabs[nextIndex].id, state.focusedPane);
        }
        return;
      }

      if (mod && e.altKey) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          useWorkspaceStore.getState().navigateHistory("back");
          return;
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          useWorkspaceStore.getState().navigateHistory("forward");
          return;
        }
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
        e.preventDefault();
        openRecent();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [openRecent]);
};
