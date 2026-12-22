import * as Dialog from "@radix-ui/react-dialog";
import { forwardRef, useEffect, useRef, type ComponentPropsWithoutRef } from "react";

type DialogShellProps = ComponentPropsWithoutRef<typeof Dialog.Content> & {
  purpose?: "form" | "confirmation" | "search" | "settings" | "detail";
  layout?: "centered-panel";
  wide?: boolean;
  defaultAction?: string;
  focusRequest?: object;
  restoreFocusFallback?: () => HTMLElement | null;
};

function getDialogActions(content: HTMLElement) {
  return Array.from(content.querySelectorAll<HTMLButtonElement>(
    'button[data-dialog-action]:not([data-dialog-action="close"], :disabled, [aria-disabled="true"])',
  )).filter(button => button.getClientRects().length > 0 && !button.closest("[inert], [aria-hidden=true]"));
}

function focusDialogAction(content: HTMLElement, defaultAction: string) {
  const actions = getDialogActions(content);
  const target = actions.find(button => button.dataset.dialogAction === defaultAction)
    ?? actions.find(button => button.dataset.dialogAction === "cancel")
    ?? actions[0]
    ?? content;
  target.focus({ preventScroll: true });
}

export const DialogShell = forwardRef<HTMLDivElement, DialogShellProps>(function DialogShell(
  { purpose = "form", layout, wide = false, className = "", defaultAction, focusRequest,
    restoreFocusFallback, onOpenAutoFocus, onCloseAutoFocus, onClick, onKeyDown, onKeyDownCapture, ...props }, ref,
) {
  const activeDialog = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (defaultAction && contentRef.current?.isConnected) {
      activeDialog.current = contentRef.current;
      focusDialogAction(contentRef.current, defaultAction);
    }
  }, [defaultAction, focusRequest]);

  return <Dialog.Portal>
    <Dialog.Overlay className="dialog-overlay" />
    <Dialog.Content {...props} ref={element => {
      contentRef.current = element;
      if (typeof ref === "function") ref(element);
      else if (ref) ref.current = element;
    }} data-purpose={purpose} data-layout={layout}
      data-wide={wide || undefined} data-dialog-focus={defaultAction ? "" : undefined}
      className={`dialog-shell ${className}`}
      onOpenAutoFocus={event => {
        onOpenAutoFocus?.(event);
        if (!defaultAction || event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
        event.preventDefault();
        const current = event.target.ownerDocument.activeElement;
        previousFocus.current = current instanceof HTMLElement ? current : null;
        activeDialog.current = event.target;
        focusDialogAction(event.target, defaultAction);
      }}
      onCloseAutoFocus={event => {
        onCloseAutoFocus?.(event);
        if (!defaultAction || event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
        event.preventDefault();
        if (activeDialog.current !== event.target) return;
        activeDialog.current = null;
        const previous = previousFocus.current;
        previousFocus.current = null;
        const ownerDocument = event.target.ownerDocument;
        if (ownerDocument.activeElement !== ownerDocument.body) return;
        if (previous?.isConnected) previous.focus({ preventScroll: true });
        if (ownerDocument.activeElement === ownerDocument.body) restoreFocusFallback?.()?.focus({ preventScroll: true });
      }}
      onClick={event => { event.stopPropagation(); onClick?.(event); }}
      onKeyDownCapture={event => {
        onKeyDownCapture?.(event);
        if (!defaultAction || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
        const tab = event.key === "Tab";
        const arrow = !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight");
        if (!tab && !arrow) return;
        // 在 Radix 的焦点循环处理前拦截 Tab，避免它把焦点移到关闭按钮上。
        event.preventDefault();
        event.stopPropagation();
        const content = event.currentTarget;
        const actions = getDialogActions(content);
        if (!actions.length) return;
        const current = actions.findIndex(action => action === content.ownerDocument.activeElement);
        const backward = event.key === "ArrowLeft" || event.shiftKey;
        const next = backward
          ? (current > 0 ? current - 1 : actions.length - 1)
          : (current + 1) % actions.length;
        actions[next].focus({ preventScroll: true });
      }}
      onKeyDown={event => {
        event.stopPropagation();
        if (defaultAction && event.key === "Enter" && (event.repeat || event.nativeEvent.isComposing)) {
          event.preventDefault();
        }
        onKeyDown?.(event);
      }} />
  </Dialog.Portal>;
});
