import { afterEach, describe, expect, it, vi } from "vitest";
import { captureReadingAnchor, restoreReadingAnchor } from "../../src/features/reader/readerPosition";

describe("reading anchor", () => {
  afterEach(() => { vi.restoreAllMocks(); Reflect.deleteProperty(document, "caretRangeFromPoint"); });
  it("captures a raw offset and restores its distance after layout changes", () => {
    const reader = document.createElement("main");
    const text = document.createElement("p");
    text.textContent = "abcdef";
    reader.append(text);
    document.body.append(reader);
    vi.spyOn(reader, "getBoundingClientRect").mockReturnValue({ top: 50 } as DOMRect);
    vi.spyOn(text, "getBoundingClientRect").mockReturnValue({ top: 70, left: 10 } as DOMRect);
    let charTop = 90;
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => ({ top: charTop } as DOMRect));
    (document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range }).caretRangeFromPoint = () => {
      const range = document.createRange(); range.setStart(text.firstChild!, 3); range.collapse(true); return range;
    };
    const anchor = captureReadingAnchor(reader, text, 60);
    expect(anchor).toEqual({ offset: 3, distance: 40 });
    charTop = 125;
    restoreReadingAnchor(reader, text, anchor!);
    expect(reader.scrollTop).toBe(35);
    reader.remove();
  });
  it("returns null when the caret APIs are missing", () => {
    const reader = document.createElement("main");
    const text = document.createElement("p");
    text.textContent = "a";
    expect(captureReadingAnchor(reader, text, 0)).toBeNull();
  });
  it("uses caretPositionFromPoint when caretRangeFromPoint is unavailable", () => {
    const reader = document.createElement("main");
    const text = document.createElement("p");
    text.textContent = "abcd";
    reader.append(text);
    vi.spyOn(reader, "getBoundingClientRect").mockReturnValue({ top: 10 } as DOMRect);
    vi.spyOn(text, "getBoundingClientRect").mockReturnValue({ top: 20, left: 10 } as DOMRect);
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({ top: 30 } as DOMRect);
    Object.defineProperty(document, "caretPositionFromPoint", { configurable: true,
      value: () => ({ offsetNode: text.firstChild!, offset: 2 }) });
    expect(captureReadingAnchor(reader, text, 0)).toEqual({ offset: 2, distance: 20 });
    Reflect.deleteProperty(document, "caretPositionFromPoint");
  });
});
