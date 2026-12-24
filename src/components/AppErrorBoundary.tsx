import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { requestApplicationRestart } from "@/utils/applicationRestart";

type ErrorBoundaryProps = {
  children: ReactNode;
  message: string;
  fallback: (retry: () => void) => ReactNode;
  onError?: () => void;
};

class ErrorBoundary extends Component<ErrorBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(this.props.message, error, info.componentStack);
    this.props.onError?.();
  }

  render() {
    return this.state.failed ? this.props.fallback(() => this.setState({ failed: false })) : this.props.children;
  }
}

function revealRecoveryScreen() {
  if (isTauri()) {
    void getCurrentWindow().show().catch(error => console.error("无法显示恢复界面", error));
  }
}

const appErrorMessage = "应用界面发生异常";

function AppRecoveryScreen() {
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState<string>();

  async function restart() {
    setRestarting(true);
    setRestartError(undefined);
    try {
      await requestApplicationRestart();
    } catch (error) {
      setRestartError(error instanceof Error ? error.message : String(error));
    } finally {
      setRestarting(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-ide-bg p-8 text-ide-fg">
      <section className="max-w-2xl rounded-sm border border-ide-danger bg-ide-panel-bg p-6 shadow-popover">
        <h1 role="alert" className="text-ui-heading/7">{appErrorMessage}</h1>
        {isTauri() && <button type="button" className="ide-button ide-button-primary mt-3 rounded-sm px-3 py-1.5"
          disabled={restarting} onClick={() => void restart()}>{restarting ? "正在准备重启…" : "重启应用"}</button>}
        {restartError && <p role="alert" className="mt-3 break-words text-ui-sm text-ide-status-red">{restartError}</p>}
      </section>
    </main>
  );
}

export function AppErrorBoundary({ children }: { children: ReactNode }) {
  return <ErrorBoundary message={appErrorMessage} onError={revealRecoveryScreen} fallback={() => <AppRecoveryScreen />}>
    {children}
  </ErrorBoundary>;
}

type PanelErrorBoundaryProps = {
  children: ReactNode;
  panelName: string;
  className?: string;
  onClose?: () => void;
};

export function PanelErrorBoundary({ children, panelName, className = "", onClose }: PanelErrorBoundaryProps) {
  const message = `${panelName}发生异常`;
  return <ErrorBoundary message={message} fallback={retry => (
    <section className={`bg-ide-bg p-3 text-ui-sm text-ide-fg ${className}`}>
      <p role="alert" className="text-ide-status-red">{message}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="ide-button ide-button-secondary rounded-sm px-2 py-1" onClick={retry}>重试</button>
        {onClose && <button type="button" className="ide-button ide-button-secondary rounded-sm px-2 py-1" onClick={onClose}>关闭</button>}
      </div>
    </section>
  )}>{children}</ErrorBoundary>;
}
