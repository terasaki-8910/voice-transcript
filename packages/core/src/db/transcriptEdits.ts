// Applies transcriptEdit.ts's deletion, replacement, and undo to the stored row and its notes in
// one transaction. FOR UPDATE plus the length and head/tail checks refuse a request
// whose offsets were measured against text that has since changed (another machine
// or a stale window), which would otherwise edit the wrong characters.
import { asc, eq } from "drizzle-orm";
import { applyDeletion, applyUndo, applyRangeReplacement, applyRangeUndo } from "../transcriptEdit.js";
import type { DeletionUndo, EditNote, RangeReplacementUndo } from "../transcriptEdit.js";
import type { Segment } from "../types.js";
import { transcriptions, transcriptNotes } from "./schema.js";
import type { Db } from "./client.js";
import type { TranscriptNoteRecord } from "./notes.js";

export interface DeleteTranscriptRangeInput {
  id: number;
  startOffset: number;
  endOffset: number;
  expectedLength: number;
  head: string;
  tail: string;
}

export interface ReplaceTranscriptRangeInput extends DeleteTranscriptRangeInput {
  textStart: number;
  textEnd: number;
  firstSegmentIndex: number;
  replacement: string;
  replacementSegments: Segment[];
}

function checkSelection(text: string, input: DeleteTranscriptRangeInput): void {
  if (text.length !== input.expectedLength) throw new Error("Transcript length changed; reload before deleting.");
  const slice = text.slice(input.startOffset, input.endOffset);
  if (input.startOffset < 0 || input.endOffset > text.length || input.startOffset >= input.endOffset ||
      input.head !== slice.slice(0, 64) || input.tail !== slice.slice(-64)) {
    throw new Error("Transcript selection changed; reload before deleting.");
  }
}

function toEditNote(note: TranscriptNoteRecord): EditNote {
  return { ...note, createdAt: note.createdAt.toISOString(), updatedAt: note.updatedAt.toISOString() };
}

export async function deleteTranscriptRange(db: Db, input: DeleteTranscriptRangeInput): Promise<{
  transcriptText: string; notes: TranscriptNoteRecord[]; undo: DeletionUndo;
}> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(transcriptions).where(eq(transcriptions.id, input.id)).for("update");
    if (!row) throw new Error(`History entry ${input.id} not found.`);
    if (row.transcriptText === null) throw new Error(`History entry ${input.id} has no transcript text.`);
    const text = row.transcriptText;
    checkSelection(text, input);
    const before = await tx.select().from(transcriptNotes).where(eq(transcriptNotes.transcriptionId, input.id)).orderBy(asc(transcriptNotes.startOffset));
    const result = applyDeletion({ text, start: input.startOffset, end: input.endOffset, notes: before.map(toEditNote), segments: row.segments ?? [] });
    await tx.update(transcriptions).set({ transcriptText: result.text, segments: row.segments === null ? null : result.segments }).where(eq(transcriptions.id, input.id));
    const remaining = new Map(result.notes.map((note) => [note.id, note]));
    for (const original of result.undo.notes) {
      const changed = remaining.get(original.id);
      if (!changed) await tx.delete(transcriptNotes).where(eq(transcriptNotes.id, original.id));
      else await tx.update(transcriptNotes).set({ startOffset: changed.startOffset, endOffset: changed.endOffset, quotedText: changed.quotedText }).where(eq(transcriptNotes.id, original.id));
    }
    const notes = await tx.select().from(transcriptNotes).where(eq(transcriptNotes.transcriptionId, input.id)).orderBy(asc(transcriptNotes.startOffset));
    return { transcriptText: result.text, notes, undo: result.undo };
  });
}

// Recheck under the row lock because transcription may finish after another editor changes the selection.
export async function replaceTranscriptRange(db: Db, input: ReplaceTranscriptRangeInput): Promise<{
  transcriptText: string; notes: TranscriptNoteRecord[]; undo: RangeReplacementUndo;
  replaced: { start: number; end: number; insertedLength: number };
}> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(transcriptions).where(eq(transcriptions.id, input.id)).for("update");
    if (!row) throw new Error(`History entry ${input.id} not found.`);
    if (row.transcriptText === null) throw new Error(`History entry ${input.id} has no transcript text.`);
    checkSelection(row.transcriptText, input);
    if (row.segments === null) throw new Error(`History entry ${input.id} has no transcript segments.`);
    const before = await tx.select().from(transcriptNotes).where(eq(transcriptNotes.transcriptionId, input.id)).orderBy(asc(transcriptNotes.startOffset));
    const result = applyRangeReplacement({ text: row.transcriptText, start: input.textStart, end: input.textEnd,
      replacement: input.replacement, replacementSegments: input.replacementSegments,
      notes: before.map(toEditNote), segments: row.segments, firstSegmentIndex: input.firstSegmentIndex });
    await tx.update(transcriptions).set({ transcriptText: result.text, segments: result.segments }).where(eq(transcriptions.id, input.id));
    const remaining = new Map(result.notes.map((note) => [note.id, note]));
    for (const original of before) {
      const changed = remaining.get(original.id);
      if (!changed) await tx.delete(transcriptNotes).where(eq(transcriptNotes.id, original.id));
      else if (changed.startOffset !== original.startOffset || changed.endOffset !== original.endOffset || changed.quotedText !== original.quotedText) {
        await tx.update(transcriptNotes).set({ startOffset: changed.startOffset, endOffset: changed.endOffset, quotedText: changed.quotedText }).where(eq(transcriptNotes.id, original.id));
      }
    }
    const notes = await tx.select().from(transcriptNotes).where(eq(transcriptNotes.transcriptionId, input.id)).orderBy(asc(transcriptNotes.startOffset));
    return { transcriptText: result.text, notes, undo: result.undo,
      replaced: { start: input.textStart, end: input.textEnd, insertedLength: result.undo.insertedLength } };
  });
}

export async function restoreRangeReplacement(db: Db, input: { id: number; undo: RangeReplacementUndo }): Promise<{
  transcriptText: string; notes: TranscriptNoteRecord[];
}> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(transcriptions).where(eq(transcriptions.id, input.id)).for("update");
    if (!row) throw new Error(`History entry ${input.id} not found.`);
    if (row.transcriptText === null || row.transcriptText.length !== input.undo.resultLength) {
      throw new Error("Transcript length changed; cannot undo replacement.");
    }
    const before = await tx.select().from(transcriptNotes).where(eq(transcriptNotes.transcriptionId, input.id)).orderBy(asc(transcriptNotes.startOffset));
    const result = applyRangeUndo({ text: row.transcriptText, notes: before.map(toEditNote), segments: row.segments ?? [], undo: input.undo });
    await tx.update(transcriptions).set({ transcriptText: result.text, segments: row.segments === null ? null : result.segments }).where(eq(transcriptions.id, input.id));
    const beforeIds = new Set(before.map((note) => note.id));
    for (const note of result.notes) {
      if (!beforeIds.has(note.id)) {
        await tx.insert(transcriptNotes).values({ ...note, createdAt: new Date(note.createdAt), updatedAt: new Date(note.updatedAt) });
      } else {
        await tx.update(transcriptNotes).set({ startOffset: note.startOffset, endOffset: note.endOffset, quotedText: note.quotedText }).where(eq(transcriptNotes.id, note.id));
      }
    }
    const notes = await tx.select().from(transcriptNotes).where(eq(transcriptNotes.transcriptionId, input.id)).orderBy(asc(transcriptNotes.startOffset));
    return { transcriptText: result.text, notes };
  });
}

export async function restoreTranscriptRange(db: Db, input: { id: number; undo: DeletionUndo }): Promise<{
  transcriptText: string; notes: TranscriptNoteRecord[];
}> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(transcriptions).where(eq(transcriptions.id, input.id)).for("update");
    if (!row) throw new Error(`History entry ${input.id} not found.`);
    if (row.transcriptText === null || row.transcriptText.length !== input.undo.resultLength) {
      throw new Error("Transcript length changed; cannot undo deletion.");
    }
    const before = await tx.select().from(transcriptNotes).where(eq(transcriptNotes.transcriptionId, input.id)).orderBy(asc(transcriptNotes.startOffset));
    const result = applyUndo({ text: row.transcriptText, notes: before.map(toEditNote), segments: row.segments ?? [], undo: input.undo });
    await tx.update(transcriptions).set({ transcriptText: result.text, segments: row.segments === null ? null : result.segments }).where(eq(transcriptions.id, input.id));
    const beforeIds = new Set(before.map((note) => note.id));
    for (const note of result.notes) {
      if (!beforeIds.has(note.id)) {
        await tx.insert(transcriptNotes).values({ ...note, createdAt: new Date(note.createdAt), updatedAt: new Date(note.updatedAt) });
      } else {
        await tx.update(transcriptNotes).set({ startOffset: note.startOffset, endOffset: note.endOffset, quotedText: note.quotedText }).where(eq(transcriptNotes.id, note.id));
      }
    }
    const notes = await tx.select().from(transcriptNotes).where(eq(transcriptNotes.transcriptionId, input.id)).orderBy(asc(transcriptNotes.startOffset));
    return { transcriptText: result.text, notes };
  });
}
