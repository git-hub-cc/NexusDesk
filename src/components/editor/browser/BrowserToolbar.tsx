import { ArrowLeft, ArrowRight, Globe, House, RotateCw } from "lucide-react";
import { useRef, type KeyboardEvent } from "react";
import { BrowserExtensions } from "./BrowserExtensions";
import { BrowserPasswords } from "./BrowserPasswords";
import { BrowserBookmarks } from "./BrowserBookmarks";

interface BrowserToolbarProps {
  address: string;
  currentUrl: string;
  pageTitle?: string;
  ready: boolean;
  extensionsReady?: boolean;
  extensionsFailure?: { message: string; retry: () => void };
  onExtensionsOpenChange?: (opened: boolean) => void;
  getLabel: () => string;
  onAddressChange: (value: string) => void;
  onNavigate: (value: string) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onHome: () => void;
  onAutofill: () => Promise<void>;
  onOpenExtensionUrl: (url: string, newTab?: boolean) => Promise<void>;
  onExtensionInstalled: () => Promise<void>;
  onAddressFocus?: () => void;
  onAddressBlur?: () => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  canReload?: boolean;
}

export function BrowserToolbar({
  address, currentUrl, pageTitle = "", ready, extensionsReady = ready, extensionsFailure, onExtensionsOpenChange, getLabel,
  onAddressChange, onNavigate, onBack, onForward, onReload, onHome,
  onAutofill, onOpenExtensionUrl, onExtensionInstalled, onAddressFocus,
  onAddressBlur, canGoBack = ready, canGoForward = ready, canReload = ready,
}: BrowserToolbarProps) {
  const input = useRef<HTMLInputElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.key !== "Escape") return;
    event.preventDefault();
    onAddressChange(currentUrl === "about:blank" ? "" : currentUrl);
    event.currentTarget.select();
  };

  return <form className="workspace-toolbar flex gap-1 border-b border-ide-panel-border px-2 text-ide-text-secondary" onSubmit={event => {
    event.preventDefault();
    onNavigate(address);
    input.current?.blur();
  }}>
    <BrowserPasswords onImported={onAutofill} />
    <BrowserExtensions disabled={!extensionsReady && !onExtensionsOpenChange} ready={extensionsReady} onOpenChange={onExtensionsOpenChange} getLabel={getLabel}
      failure={extensionsFailure} onOpenUrl={onOpenExtensionUrl} onInstalled={onExtensionInstalled} />
    {/^https?:\/\//i.test(currentUrl) && <BrowserBookmarks currentUrl={currentUrl} pageTitle={pageTitle} />}
    {currentUrl && <button type="button" title="导航页" aria-label="导航页" disabled={!ready} onClick={onHome}
      className="rounded-sm p-1.5 enabled:hover:bg-ide-hover enabled:hover:text-ide-text-on-accent disabled:opacity-40">
      <House size={14} />
    </button>}
    {([
      ["后退", ArrowLeft, onBack, canGoBack, true],
      ["前进", ArrowRight, onForward, canGoForward, true],
      ["刷新", RotateCw, onReload, canReload, false],
    ] as const).map(([title, Icon, onClick, enabled, historyButton]) => <button key={title} type="button" title={title} aria-label={title}
      disabled={!enabled} onClick={onClick} className={`rounded-sm p-1.5 ${historyButton
        ? enabled ? "enabled:hover:bg-ide-hover enabled:hover:text-ide-text-on-accent" : "cursor-default text-ide-text-muted opacity-60"
        : "enabled:hover:bg-ide-hover enabled:hover:text-ide-text-on-accent disabled:opacity-40"}`}>
      <Icon size={14} />
    </button>)}
    <div className="relative ml-1 flex h-7 min-w-0 flex-1 items-center gap-2 rounded-sm ide-control-shell px-2">
      <Globe size={14} className="shrink-0" />
      <input ref={input} aria-label="网页地址" placeholder="输入网址，例如 example.com 或 https://example.com"
        disabled={!ready} className="min-w-0 flex-1 bg-transparent text-ui-sm/4 text-ide-text-primary outline-none"
        value={address} onChange={event => onAddressChange(event.target.value)}
        onFocus={event => { onAddressFocus?.(); event.target.select(); }} onBlur={onAddressBlur} onKeyDown={onKeyDown} />
    </div>
  </form>;
}
