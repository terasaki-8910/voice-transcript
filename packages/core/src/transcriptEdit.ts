// Deleting a range of a transcript (SPEC.md > Transcript notes > Deleting text).
// Pure, with no imports beyond types, so the webview can run the same code for its
// optimistic update as the sidecar runs in the database transaction -- exported as
// "./transcript-edit" so that doesn't pull the rest of core into the webview bundle.
//
// The undo record carries only what changed, never the whole transcript: it comes
// back from the webview as a command-line argument to the sidecar (commands.rs's
// run_sidecar), and those have a size limit. Deleted text does not stay in the
// database, so this record, held in memory, is the only way back.
import type { Segment } from "./types.js";

export interface EditNote {
  id: number;
  transcriptionId: number;
  startOffset: number;
  endOffset: number;
  quotedText: string;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeletionUndo {
  start: number;
  removedText: string;
  resultLength: number;
  notes: EditNote[];
  segments: Array<{ index: number; value: Segment; removed: boolean }>;
}

export function expandDeletion(text: string, start: number, end: number): { start: number; end: number } {
  if (start < 0 || end > text.length || start >= end) throw new Error(`Invalid deletion range [${start}, ${end}).`);
  if (start > 0 && end < text.length && text[start - 1] === " " && text[end] === " ") return { start, end: end + 1 };
  if (start === 0 && text[end] === " ") return { start, end: end + 1 };
  if (end === text.length && text[start - 1] === " ") return { start: start - 1, end };
  return { start, end };
}

export function locateSegments(text: string, segments: Segment[]): Array<{ start: number; end: number } | null> {
  let cursor = 0;
  return segments.map((segment) => {
    const trimmed = segment.text.trim();
    if (!trimmed) return null;
    const start = text.indexOf(trimmed, cursor);
    if (start < 0) return null;
    cursor = start + trimmed.length;
    return { start, end: cursor };
  });
}

export function applyDeletion(input: { text: string; start: number; end: number; notes: EditNote[]; segments: Segment[] }): {
  text: string; notes: EditNote[]; segments: Segment[]; undo: DeletionUndo;
} {
  const { text, start, end, notes, segments } = input;
  if (start < 0 || end > text.length || start >= end) throw new Error(`Invalid deletion range [${start}, ${end}).`);
  const length = end - start;
  const nextText = text.slice(0, start) + text.slice(end);
  const originalNotes: EditNote[] = [];
  const nextNotes = notes.flatMap((note) => {
    if (note.endOffset <= start) return [note];
    if (note.startOffset >= end) {
      originalNotes.push(note);
      return [{ ...note, startOffset: note.startOffset - length, endOffset: note.endOffset - length }];
    }
    originalNotes.push(note);
    if (note.startOffset >= start && note.endOffset <= end) return [];
    const nextStart = Math.min(note.startOffset, start);
    const nextEnd = Math.max(start, note.endOffset - length);
    if (nextEnd <= nextStart) return [];
    return [{ ...note, startOffset: nextStart, endOffset: nextEnd, quotedText: nextText.slice(nextStart, nextEnd) }];
  }).sort((a, b) => a.startOffset - b.startOffset);
  const changedSegments: DeletionUndo["segments"] = [];
  const ranges = locateSegments(text, segments);
  const nextSegments = segments.flatMap((segment, index) => {
    const range = ranges[index];
    if (!range || range.end <= start || range.start >= end) return [segment];
    const cutStart = Math.max(start, range.start) - range.start + segment.text.indexOf(segment.text.trim());
    const cutEnd = Math.min(end, range.end) - range.start + segment.text.indexOf(segment.text.trim());
    const next = segment.text.slice(0, cutStart) + segment.text.slice(cutEnd);
    const removed = range.start >= start && range.end <= end;
    changedSegments.push({ index, value: segment, removed });
    return removed ? [] : [{ ...segment, text: next }];
  });
  return {
    text: nextText, notes: nextNotes, segments: nextSegments,
    undo: { start, removedText: text.slice(start, end), resultLength: nextText.length, notes: originalNotes, segments: changedSegments },
  };
}

export function applyUndo(input: { text: string; notes: EditNote[]; segments: Segment[]; undo: DeletionUndo }): {
  text: string; notes: EditNote[]; segments: Segment[];
} {
  const { text, notes, segments, undo } = input;
  if (text.length !== undo.resultLength) throw new Error("Transcript length changed; cannot undo deletion.");
  const restoredText = text.slice(0, undo.start) + undo.removedText + text.slice(undo.start);
  const originals = new Map(undo.notes.map((note) => [note.id, note]));
  const restoredNotes = notes.filter((note) => !originals.has(note.id)).map((note) =>
    note.startOffset >= undo.start ? { ...note, startOffset: note.startOffset + undo.removedText.length, endOffset: note.endOffset + undo.removedText.length } : note,
  );
  restoredNotes.push(...undo.notes);
  restoredNotes.sort((a, b) => a.startOffset - b.startOffset);
  const restoredSegments = [...segments];
  for (const change of undo.segments) {
    restoredSegments.splice(change.index, change.removed ? 0 : 1, change.value);
  }
  return { text: restoredText, notes: restoredNotes, segments: restoredSegments };
}
