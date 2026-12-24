import { Component, type ErrorInfo, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("应用界面发生异常", error, info.componentStack);
    if (isTauri()) {
      void getCurrentWindow().show().catch(error => console.error("无法显示恢复界面", error));
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;

    return (
      <main className="flex min-h-screen items-center justify-center bg-ide-bg p-8 text-ide-fg">
        <section className="max-w-2xl rounded-sm border border-ide-danger bg-ide-panel-bg p-6 shadow-popover">
          <h1 role="alert" className="text-ui-heading/7">应用界面发生异常</h1>
        </section>
      </main>
    );
  }
}
