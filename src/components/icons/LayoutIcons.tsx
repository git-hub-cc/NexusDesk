import type { SVGProps } from "react";

type LayoutIconProps = SVGProps<SVGSVGElement> & { size?: number | string };

export function FullWidthBottomPanelIcon({ size = 24, strokeWidth = 1.75, ...props }: LayoutIconProps) {
  return (
    <svg {...props} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="1" />
      <path d="M9 3v12" />
      <path d="M3 15h18" />
    </svg>
  );
}

export function SidebarBottomPanelIcon({ size = 24, strokeWidth = 1.75, ...props }: LayoutIconProps) {
  return (
    <svg {...props} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="1" />
      <path d="M9 3v18" />
      <path d="M3 15h6" />
    </svg>
  );
}

export function ScreenshotIcon({ size = 24, strokeWidth = 1.75, ...props }: LayoutIconProps) {
  return (
    <svg {...props} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" />
      <path d="M9 12h6M12 9v6" />
    </svg>
  );
}

