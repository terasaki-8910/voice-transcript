import { offsetWithin, rangeFromOffsets } from "../notes/textOffsets";

export interface ReadingAnchor { offset: number; distance: number }

export function captureReadingAnchor(reader: HTMLElement, text: HTMLElement, topLimit: number): ReadingAnchor | null {
  const readerRect = reader.getBoundingClientRect();
  const textRect = text.getBoundingClientRect();
  const style = window.getComputedStyle(text);
  const x = textRect.left + parseFloat(style.paddingLeft || "0") + 2;
  const y = Math.max(textRect.top + parseFloat(style.paddingTop || "0") + 2, topLimit + 2);
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node;
  let offset: number;
  if (doc.caretRangeFromPoint) {
    const range = doc.caretRangeFromPoint(x, y);
    if (!range) return null;
    node = range.startContainer;
    offset = range.startOffset;
  } else if (doc.caretPositionFromPoint) {
    const position = doc.caretPositionFromPoint(x, y);
    if (!position) return null;
    node = position.offsetNode;
    offset = position.offset;
  } else return null;
  if (!text.contains(node)) return null;
  const rawOffset = offsetWithin(text, node, offset);
  const character = rangeFromOffsets(text, rawOffset, Math.min(rawOffset + 1, text.textContent?.length ?? 0));
  if (!character) return null;
  return { offset: rawOffset, distance: character.getBoundingClientRect().top - readerRect.top };
}

export function restoreReadingAnchor(reader: HTMLElement, text: HTMLElement, anchor: ReadingAnchor): void {
  const range = rangeFromOffsets(text, anchor.offset, Math.min(anchor.offset + 1, text.textContent?.length ?? 0));
  if (!range) return;
  const distance = range.getBoundingClientRect().top - reader.getBoundingClientRect().top;
  reader.scrollTop += distance - anchor.distance;
}
