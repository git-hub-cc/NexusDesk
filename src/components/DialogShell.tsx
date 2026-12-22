import * as Dialog from "@radix-ui/react-dialog";
import { forwardRef, type ComponentPropsWithoutRef } from "react";

type DialogShellProps = ComponentPropsWithoutRef<typeof Dialog.Content> & {
  purpose?: "form" | "confirmation" | "search" | "settings" | "detail";
  layout?: "centered-panel";
  wide?: boolean;
};

export const DialogShell = forwardRef<HTMLDivElement, DialogShellProps>(function DialogShell(
  { purpose = "form", layout, wide = false, className = "", onClick, onKeyDown, ...props }, ref,
) {
  return <Dialog.Portal>
    <Dialog.Overlay className="dialog-overlay" />
    <Dialog.Content {...props} ref={ref} data-purpose={purpose} data-layout={layout}
      data-wide={wide || undefined}
      className={`dialog-shell ${className}`}
      onClick={event => { event.stopPropagation(); onClick?.(event); }}
      onKeyDown={event => { event.stopPropagation(); onKeyDown?.(event); }} />
  </Dialog.Portal>;
});
