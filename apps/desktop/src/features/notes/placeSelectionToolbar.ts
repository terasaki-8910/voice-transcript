import type { Rect } from "./useClampedPopoverPosition";

export function placeSelectionToolbar(input: {
  firstRect: Rect;
  lastRect: Rect;
  size: { width: number; height: number };
  viewport: { width: number; height: number };
  topLimit: number;
}): { left: number; top: number } {
  const { firstRect, lastRect, size, viewport, topLimit } = input;
  const above = firstRect.top - size.height - 4;
  return {
    left: Math.max(8, Math.min(firstRect.left, viewport.width - size.width - 8)),
    top: above < topLimit + 4 ? lastRect.bottom + 4 : above,
  };
}
