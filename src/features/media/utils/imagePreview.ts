/** 保持整张图片可见，空间允许时放大小图。 */
export function imagePreviewScale(width: number, height: number, availableWidth: number, availableHeight: number): number {
  if (width <= 0 || height <= 0 || availableWidth <= 0 || availableHeight <= 0) return 1;
  const fit = Math.min(availableWidth / width, availableHeight / height);
  const minimum = 100 / Math.min(width, height);
  // 极窄图片可能在短边达到 100px 前就触及视口限制。
  return Math.min(fit, Math.max(1, minimum));
}
