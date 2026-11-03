// Keep the acted-on selection visible after a menu or textarea takes focus.
export function setPendingHighlight(range: Range | null): void {
  if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") return;
  if (range) CSS.highlights.set("pending-selection", new Highlight(range));
  else CSS.highlights.delete("pending-selection");
}
