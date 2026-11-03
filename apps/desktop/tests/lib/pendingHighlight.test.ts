import { afterEach, describe, expect, it, vi } from "vitest";
import { setPendingHighlight } from "../../src/lib/pendingHighlight";

describe("setPendingHighlight", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("sets and clears the named CSS highlight", () => {
    const highlights = new Map<string, unknown>();
    const HighlightMock = vi.fn(function (this: { range: Range }, range: Range) { this.range = range; });
    vi.stubGlobal("CSS", { highlights });
    vi.stubGlobal("Highlight", HighlightMock);
    const range = document.createRange();
    setPendingHighlight(range);
    expect(HighlightMock).toHaveBeenCalledWith(range);
    expect(highlights.has("pending-selection")).toBe(true);
    setPendingHighlight(null);
    expect(highlights.has("pending-selection")).toBe(false);
  });
  it("does nothing when the API is absent", () => {
    vi.stubGlobal("CSS", {});
    expect(() => setPendingHighlight(document.createRange())).not.toThrow();
  });
});
