import { describe, expect, it } from "vitest";
import { placeSelectionToolbar } from "../../src/features/notes/placeSelectionToolbar";

describe("placeSelectionToolbar", () => {
  const rect = (top: number, bottom: number, left: number) => ({ top, bottom, left, right: left + 20 });
  it("uses the first line above the selection", () => {
    expect(placeSelectionToolbar({ firstRect: rect(100, 120, 30), lastRect: rect(150, 170, 40),
      size: { width: 90, height: 30 }, viewport: { width: 500, height: 300 }, topLimit: 40 }))
      .toEqual({ left: 30, top: 66 });
  });
  it("moves below the last line at the sticky top and clamps horizontal placement", () => {
    expect(placeSelectionToolbar({ firstRect: rect(60, 80, 490), lastRect: rect(150, 170, 490),
      size: { width: 90, height: 30 }, viewport: { width: 500, height: 300 }, topLimit: 40 }))
      .toEqual({ left: 402, top: 174 });
  });
});
