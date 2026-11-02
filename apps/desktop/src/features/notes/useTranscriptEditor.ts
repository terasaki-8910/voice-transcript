// Deleting transcript text (SPEC.md > Transcript notes > Deleting text). The text
// and notes change at once and the write happens in the background, like notes
// themselves (useTranscriptNotes): the sidecar is a fresh process per call, too
// slow to wait on while editing. Writes for one transcript run strictly in order,
// since each offset is only valid against the result of the one before it.
//
// The undo stacks and write chains are module-level on purpose, keyed by
// transcription id: undo has to keep working after the reader is closed and
// reopened, which remounts this hook. Only the server's undo record can restore
// segments, which the webview never holds, so undo waits for it through the chain.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { applyDeletion, expandDeletion } from "@voice-transcript/core/transcript-edit";
import type { DeletionUndo, EditNote, RangeReplacementUndo } from "@voice-transcript/core/transcript-edit";
import { deleteTranscriptRange, restoreTranscriptRange, transcribeRange, restoreTranscriptReplacement } from "../../lib/tauri";
import type { TranscriptNote } from "../../lib/tauri";
import type { NoteFailure } from "./useTranscriptNotes";

interface UndoEntry {
  kind: "deletion" | "replacement";
  before: { text: string; notes: TranscriptNote[] };
  after: { text: string; notes: TranscriptNote[] };
  undo?: DeletionUndo | RangeReplacementUndo;
  failed?: boolean;
  invalidated?: boolean;
}

const stacks = new Map<number, UndoEntry[]>();
const chains = new Map<number, Promise<void>>();
const pendingEntries = new Map<number, UndoEntry[]>();
const pendingWrites = new Map<number, number>();
const rangeRedos = new Set<number>();
const beginWrite = (id: number) => pendingWrites.set(id, (pendingWrites.get(id) ?? 0) + 1);
const endWrite = (id: number) => {
  const remaining = (pendingWrites.get(id) ?? 1) - 1;
  if (remaining > 0) pendingWrites.set(id, remaining);
  else pendingWrites.delete(id);
};
const activeEditors = new Map<number, {
  publish: (next: { text: string; notes: TranscriptNote[] }) => void;
  notify: () => void;
  fail: (error: string) => void;
  bump: () => void;
}>();

// A new transcript invalidates every undo record anchored to its old text.
export function clearTranscriptUndo(id: number): void {
  stacks.delete(id);
  pendingEntries.delete(id);
  chains.delete(id);
}

export function resetTranscriptEditorForTests(): void {
  stacks.clear();
  chains.clear();
  pendingEntries.clear();
  pendingWrites.clear();
  rangeRedos.clear();
  activeEditors.clear();
}

function toEditNote(note: TranscriptNote): EditNote {
  return { ...note, createdAt: note.createdAt.toISOString(), updatedAt: note.updatedAt.toISOString() };
}

function toTranscriptNote(note: EditNote): TranscriptNote {
  return { ...note, createdAt: new Date(note.createdAt), updatedAt: new Date(note.updatedAt) };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useTranscriptEditor(input: {
  initialText: string;
  transcriptionId: number | undefined;
  notes: TranscriptNote[];
  loaded: boolean;
  loadError?: string;
  failures: Map<number, NoteFailure>;
  replaceNotes: (notes: TranscriptNote[]) => void;
  onTextChange: (text: string) => void;
  model?: string;
}) {
  const [text, setText] = useState(input.initialText);
  const [error, setError] = useState<string>();
  const [errorPrefix, setErrorPrefix] = useState<"textEditFailed" | "rangeRedoFailed">("textEditFailed");
  const [rangeRedo, setRangeRedo] = useState<{ language: string }>();
  const [, setVersion] = useState(0);
  const textRef = useRef(text);
  const notesRef = useRef(input.notes);
  const writeChain = useRef<Promise<void>>(input.transcriptionId === undefined ? Promise.resolve() : chains.get(input.transcriptionId) ?? Promise.resolve());
  const callbackRef = useRef(input.onTextChange);
  const replaceRef = useRef(input.replaceNotes);
  callbackRef.current = input.onTextChange;
  replaceRef.current = input.replaceNotes;
  useEffect(() => { notesRef.current = input.notes; }, [input.notes]);

  const stack = input.transcriptionId === undefined ? [] : (stacks.get(input.transcriptionId) ?? []);
  const canUndo = stack.length > 0 && !rangeRedo;
  const canDelete = input.transcriptionId !== undefined && input.loaded && !input.loadError &&
    !input.notes.some((note) => note.id < 0) && input.failures.size === 0 && !rangeRedo &&
    !rangeRedos.has(input.transcriptionId!);
  const canRedoRange = canDelete && !pendingWrites.has(input.transcriptionId!) &&
    (pendingEntries.get(input.transcriptionId!)?.length ?? 0) === 0;

  const publish = (next: { text: string; notes: TranscriptNote[] }) => {
    textRef.current = next.text;
    notesRef.current = next.notes;
    setText(next.text);
    replaceRef.current(next.notes);
    callbackRef.current(next.text);
    setVersion((value) => value + 1);
  };

  useLayoutEffect(() => {
    if (input.transcriptionId !== undefined) {
      activeEditors.set(input.transcriptionId, {
        publish,
        notify: () => callbackRef.current(textRef.current),
        fail: (value) => setError(value),
        bump: () => setVersion((value) => value + 1),
      });
    }
  });

  const clearUndo = () => {
    if (input.transcriptionId !== undefined) stacks.delete(input.transcriptionId);
    setVersion((value) => value + 1);
  };

  const deleteRange = (start: number, end: number) => {
    const id = input.transcriptionId;
    if (id === undefined || !canDelete || rangeRedos.has(id)) return;
    const before = { text: textRef.current, notes: notesRef.current };
    const range = expandDeletion(before.text, start, end);
    const removed = before.text.slice(range.start, range.end);
    const result = applyDeletion({ text: before.text, ...range, notes: before.notes.map(toEditNote), segments: [] });
    const after = { text: result.text, notes: result.notes.map(toTranscriptNote) };
    const entry: UndoEntry = { kind: "deletion", before, after };
    beginWrite(id);
    const nextStack = stacks.get(id) ?? [];
    nextStack.push(entry);
    stacks.set(id, nextStack);
    const pending = pendingEntries.get(id) ?? [];
    pending.push(entry);
    pendingEntries.set(id, pending);
    setError(undefined);
    setErrorPrefix("textEditFailed");
    publish(after);
    writeChain.current = writeChain.current.catch(() => {}).then(async () => {
      try {
        if (entry.invalidated) return;
        const saved = await deleteTranscriptRange({ id, startOffset: range.start, endOffset: range.end,
          expectedLength: before.text.length, head: removed.slice(0, 64), tail: removed.slice(-64) });
        entry.undo = saved.undo;
        activeEditors.get(id)?.notify();
      } catch (failure) {
        entry.failed = true;
        const pending = pendingEntries.get(id) ?? [];
        for (const later of pending.slice(pending.indexOf(entry) + 1)) later.invalidated = true;
        const entries = stacks.get(id) ?? [];
        stacks.set(id, entries.filter((candidate) => candidate !== entry && !candidate.invalidated));
        activeEditors.get(id)?.publish(before);
        activeEditors.get(id)?.fail(message(failure));
      } finally {
        endWrite(id);
        pendingEntries.set(id, (pendingEntries.get(id) ?? []).filter((candidate) => candidate !== entry));
        activeEditors.get(id)?.bump();
      }
    });
    chains.set(id, writeChain.current);
  };

  const replaceRangeInLanguage = async (start: number, end: number, language: string | undefined): Promise<boolean> => {
    const id = input.transcriptionId;
    if (id === undefined || !canRedoRange || !input.model || pendingWrites.has(id)) return false;
    beginWrite(id);
    rangeRedos.add(id);
    setRangeRedo({ language: language ?? "" });
    setError(undefined);
    const before = { text: textRef.current, notes: notesRef.current };
    const removed = before.text.slice(start, end);
    let succeeded = false;
    writeChain.current = writeChain.current.catch(() => {}).then(async () => {
      try {
        const saved = await transcribeRange({ id, startOffset: start, endOffset: end,
          expectedLength: before.text.length, head: removed.slice(0, 64), tail: removed.slice(-64),
          model: input.model!, language });
        const after = { text: saved.transcriptText, notes: saved.notes };
        const entry: UndoEntry = { kind: "replacement", before, after, undo: saved.undo };
        const stack = stacks.get(id) ?? [];
        stack.push(entry);
        stacks.set(id, stack);
        activeEditors.get(id)?.publish(after);
        activeEditors.get(id)?.notify();
        succeeded = true;
      } catch (failure) {
        setErrorPrefix("rangeRedoFailed");
        activeEditors.get(id)?.fail(message(failure));
      } finally {
        endWrite(id);
        rangeRedos.delete(id);
        setRangeRedo(undefined);
        activeEditors.get(id)?.bump();
      }
    });
    chains.set(id, writeChain.current);
    await writeChain.current;
    return succeeded;
  };

  const undo = () => {
    const id = input.transcriptionId;
    if (id === undefined || rangeRedos.has(id)) return;
    const entries = stacks.get(id) ?? [];
    const entry = entries.pop();
    if (!entry) return;
    setVersion((value) => value + 1);
    setError(undefined);
    setErrorPrefix("textEditFailed");
    publish(entry.before);
    beginWrite(id);
    writeChain.current = writeChain.current.catch(() => {}).then(async () => {
      if (entry.failed || entry.invalidated || !entry.undo) return;
      try {
        if (entry.kind === "replacement") await restoreTranscriptReplacement({ id, undo: entry.undo as RangeReplacementUndo });
        else await restoreTranscriptRange({ id, undo: entry.undo as DeletionUndo });
        activeEditors.get(id)?.notify();
      } catch (failure) {
        activeEditors.get(id)?.publish(entry.after);
        (stacks.get(id) ?? entries).push(entry);
        activeEditors.get(id)?.fail(message(failure));
      } finally {
        endWrite(id);
        activeEditors.get(id)?.bump();
      }
    });
    chains.set(id, writeChain.current);
  };

  return { text, error, errorPrefix, rangeRedo, canDelete, canRedoRange, canUndo, deleteRange, replaceRangeInLanguage, undo, clearUndo };
}
