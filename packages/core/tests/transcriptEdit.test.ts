import { describe, expect, it } from "vitest";
import { applyDeletion, applyUndo, applyRangeReplacement, applyRangeUndo, expandDeletion, locateSegments, segmentWindow } from "../src/transcriptEdit.js";
import type { EditNote } from "../src/transcriptEdit.js";
import type { Segment } from "../src/types.js";

const date = "2026-11-02T00:00:00.000Z";
function note(id: number, text: string, startOffset: number, endOffset: number): EditNote {
  return { id, transcriptionId: 1, startOffset, endOffset, quotedText: text.slice(startOffset, endOffset), note: `note ${id}`, createdAt: date, updatedAt: date };
}
function roundTrip(text: string, start: number, end: number, notes: EditNote[] = [], segments: Segment[] = []) {
  const range = expandDeletion(text, start, end);
  const deleted = applyDeletion({ text, ...range, notes, segments });
  expect(JSON.parse(JSON.stringify(deleted.undo))).toEqual(deleted.undo);
  expect(deleted.undo).not.toHaveProperty("text");
  const restored = applyUndo({ ...deleted, undo: deleted.undo });
  expect(restored).toEqual({ text, notes: [...notes].sort((a, b) => a.startOffset - b.startOffset), segments });
  return deleted;
}

describe("transcript deletion", () => {
  it("expands adjacent and edge spaces, but leaves Japanese text alone", () => {
    expect(expandDeletion("one two three", 4, 7)).toEqual({ start: 4, end: 8 });
    expect(expandDeletion("one two", 0, 3)).toEqual({ start: 0, end: 4 });
    expect(expandDeletion("one two", 4, 7)).toEqual({ start: 3, end: 7 });
    expect(expandDeletion("今日は晴れ", 2, 4)).toEqual({ start: 2, end: 4 });
  });

  it("updates notes before, after, inside, across both edges, and containing the deletion", () => {
    const text = "abcdefghij";
    const notes = [note(1, text, 0, 2), note(2, text, 2, 4), note(3, text, 4, 5),
      note(4, text, 5, 8), note(5, text, 8, 10), note(6, text, 1, 9)];
    const deleted = roundTrip(text, 3, 7, notes);
    expect(deleted.notes.find((n) => n.id === 3)).toBeUndefined();
    expect(deleted.notes.find((n) => n.id === 5)?.startOffset).toBe(4);
    expect(deleted.notes.find((n) => n.id === 4)?.quotedText).toBe("h");
  });

  it("round trips start, end, adjacent notes, Japanese and English, and empty segments", () => {
    roundTrip("abc def", 0, 3, [note(1, "abc def", 0, 3), note(2, "abc def", 4, 7)]);
    roundTrip("abc def", 4, 7, [note(1, "abc def", 0, 3), note(2, "abc def", 4, 7)]);
    roundTrip("日本語です。", 1, 3, [note(1, "日本語です。", 0, 5)]);
    roundTrip("abc", 0, 3);
  });

  it("locates segments forward and keeps unmatched segments unchanged", () => {
    const segments = [{ start: 0, end: 1, text: " hello " }, { start: 1, end: 2, text: "missing" },
      { start: 2, end: 3, text: "world" }];
    expect(locateSegments("hello world", segments)).toEqual([{ start: 0, end: 5 }, null, { start: 6, end: 11 }]);
    const deleted = roundTrip("hello world", 0, 5, [], segments);
    expect(deleted.segments).toEqual([segments[1], segments[2]]);
  });

  it("cuts partly covered segments while preserving times and undoes multiple deletions in reverse", () => {
    const text = "alpha beta gamma";
    const segments = [{ start: 0, end: 1, text: "alpha beta" }, { start: 1, end: 2, text: "gamma" }];
    const first = roundTrip(text, 3, 6, [], segments);
    expect(first.segments[0]).toEqual({ start: 0, end: 1, text: "alpbeta" });
    const second = applyDeletion({ text: first.text, start: 0, end: 2, notes: first.notes, segments: first.segments });
    const undoneSecond = applyUndo({ ...second, undo: second.undo });
    const undoneFirst = applyUndo({ ...undoneSecond, undo: first.undo });
    expect(undoneFirst).toEqual({ text, notes: [], segments });
  });
});

describe("transcript range replacement", () => {
  it("expands a partial selection to the first and last overlapping timed segments", () => {
    const segments = [{ start: 2, end: 3, text: "hello" }, { start: 3, end: 4, text: " world" }];
    expect(segmentWindow("hello world", segments, 2, 8)).toEqual({ textStart: 0, textEnd: 11,
      timeStart: 2, timeEnd: 4, first: 0, last: 1 });
    expect(segmentWindow("hello world", segments, 5, 6)).toBeNull();
  });

  it("round trips notes, segments, and ASCII/Japanese boundaries with a small JSON undo", () => {
    const cases = [
      { text: "abc def ghi", start: 4, end: 7, replacement: "X", segments: [
        { start: 0, end: 1, text: "abc" }, { start: 1, end: 2, text: "def" }, { start: 2, end: 3, text: "ghi" }] },
      { text: "日本語Englishです", start: 3, end: 10, replacement: "Bonjour", segments: [
        { start: 0, end: 1, text: "日本語" }, { start: 1, end: 2, text: "English" }, { start: 2, end: 3, text: "です" }] },
      { text: "abc def", start: 0, end: 3, replacement: "Z", segments: [
        { start: 0, end: 1, text: "abc" }, { start: 1, end: 2, text: "def" }] },
      { text: "abc def", start: 4, end: 7, replacement: "Z", segments: [
        { start: 0, end: 1, text: "abc" }, { start: 1, end: 2, text: "def" }] },
    ];
    for (const item of cases) {
      const notes = [note(1, item.text, 0, 2), note(2, item.text, item.start, item.end),
        note(3, item.text, item.end, item.text.length), note(4, item.text, Math.max(0, item.start - 1), item.text.length)];
      const window = segmentWindow(item.text, item.segments, item.start, item.end)!;
      const replacementSegments = [{ start: window.timeStart, end: window.timeEnd, text: item.replacement }];
      const replaced = applyRangeReplacement({ text: item.text, start: window.textStart, end: window.textEnd,
        replacement: item.replacement, replacementSegments, notes, segments: item.segments,
        firstSegmentIndex: window.first });
      expect(JSON.parse(JSON.stringify(replaced.undo))).toEqual(replaced.undo);
      expect(replaced.undo).not.toHaveProperty("text");
      expect(applyRangeUndo(replaced)).toEqual({ text: item.text, notes: [...notes].sort((a, b) => a.startOffset - b.startOffset), segments: item.segments });
    }
  });
});
