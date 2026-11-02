// Reading view (SPEC.md > Reading view, 2026-11-02, user-requested: reviewing
// minutes in the app, not only copying them out). Fills the content pane in
// place of the Queue/History list. It owns the notes for the transcript it
// shows; the list's rows only need a count, which comes back through
// onNoteCountChange.
import { useEffect, useRef, useState } from "react";
import { FiArrowLeft, FiDownload } from "react-icons/fi";
import { useI18n } from "../../i18n/I18nContext";
import { addDictionaryEntry, copyToClipboard, exportTranscript, listNotes, pickSavePath } from "../../lib/tauri";
import { useDisplayPreferences } from "../preferences/DisplayPreferencesContext";
import { useSelection } from "../selection/SelectionContext";
import { AnnotatedTranscript } from "../notes/AnnotatedTranscript";
import { CopyMenu } from "../notes/CopyMenu";
import { formatWithNotes } from "../notes/notesFormat";
import { useTranscriptNotes } from "../notes/useTranscriptNotes";
import { useTranscriptEditor } from "../notes/useTranscriptEditor";
import { RecordingBar } from "../recording/RecordingBar";
import "./reader.css";

export interface TranscriptReaderProps {
  title: string;
  meta?: string;
  text: string;
  transcriptionId: number | undefined;
  initialNoteCount: number;
  onClose: () => void;
  onNoteCountChange: (count: number) => void;
  onTextChange: (text: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function TranscriptReader({ title, meta, text, transcriptionId, initialNoteCount, onClose, onNoteCountChange, onTextChange }: TranscriptReaderProps) {
  const { t } = useI18n();
  const { breakAtPeriod } = useDisplayPreferences();
  const { setSelection } = useSelection();
  const [knownNoteCount] = useState(initialNoteCount);
  const { notes, replaceNotes, loaded, loadError, failures, add, update, remove, retry, discard } = useTranscriptNotes(transcriptionId, knownNoteCount);
  const editor = useTranscriptEditor({ initialText: text, transcriptionId, notes, loaded, loadError, failures, replaceNotes, onTextChange });
  const [undoNotice, setUndoNotice] = useState(0);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const changeNote = <T extends unknown[]>(action: (...args: T) => void) => (...args: T) => {
    editor.clearUndo();
    setUndoNotice(0);
    action(...args);
  };
  const [actionError, setActionError] = useState<string>();
  const readerRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  const onNoteCountChangeRef = useRef(onNoteCountChange);
  onCloseRef.current = onClose;
  onNoteCountChangeRef.current = onNoteCountChange;

  useEffect(() => {
    setSelection({ fileName: title, text: editor.text, format: "txt" });
  }, [setSelection, title, editor.text]);

  // Read during the first render: by the time an effect runs, the list has
  // already been hidden, which takes focus away from the row that opened this.
  const [previousFocus] = useState(() => document.activeElement);

  useEffect(() => {
    readerRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "z" && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
        const target = event.target;
        if (target instanceof Element && target.closest("input, textarea")) return;
        if (editorRef.current.canUndo) {
          event.preventDefault();
          editorRef.current.undo();
          setUndoNotice(0);
        }
        return;
      }
      if (event.key !== "Escape") return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select")) return;
      if (document.querySelector(".note-popover, [role='dialog'], [role='menu']")) return;
      onCloseRef.current();
    };
    // Capture phase: a popover's own Escape handler removes it from the page, and
    // this must still see it, or one Escape closes the popover and the reader.
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      if (previousFocus instanceof HTMLElement && document.contains(previousFocus)) previousFocus.focus();
    };
  }, [previousFocus]);

  useEffect(() => {
    if (loaded) onNoteCountChangeRef.current(notes.length);
  }, [loaded, notes.length]);

  // A failed write has already put the text back; there is nothing left to undo.
  useEffect(() => {
    if (editor.error) setUndoNotice(0);
  }, [editor.error]);

  useEffect(() => {
    if (!undoNotice) return;
    const timeout = window.setTimeout(() => setUndoNotice(0), 10_000);
    return () => window.clearTimeout(timeout);
  }, [undoNotice]);

  const handleDeleteRange = (start: number, end: number) => {
    editor.deleteRange(start, end);
    setUndoNotice((value) => value + 1);
  };

  const handleCopyText = async (value: string) => {
    try {
      await copyToClipboard(value);
      setActionError(undefined);
    } catch (err) {
      setActionError(errorMessage(err));
      throw err;
    }
  };

  const handleCopy = async () => {
    try {
      await handleCopyText(editor.text);
    } catch (err) {
      setActionError(errorMessage(err));
      throw err;
    }
  };

  const handleCopyWithNotes = async () => {
    try {
      const currentNotes = loaded ? notes : transcriptionId === undefined ? [] : await listNotes(transcriptionId);
      await copyToClipboard(formatWithNotes(editor.text, currentNotes, t("notesFooterHeading")));
    } catch (err) {
      setActionError(errorMessage(err));
      throw err;
    }
  };

  const handleExport = async () => {
    try {
      const path = await pickSavePath(`${title}.txt`);
      if (!path) return;
      await exportTranscript(path, editor.text);
      setActionError(undefined);
    } catch (err) {
      setActionError(errorMessage(err));
    }
  };

  return (
    <main ref={readerRef} className="reader" aria-label={title} tabIndex={-1}>
      <div className="reader-top">
        <RecordingBar />
        <div className="reader-bar">
          <button type="button" className="icon-btn" aria-label={t("backToList")} title={t("backToList")} onClick={onClose}>
            <FiArrowLeft aria-hidden="true" />
          </button>
          <span className="reader-title" title={title}>{title}</span>
          {meta && <span className="reader-meta">{meta}</span>}
          <div className="reader-actions">
            <CopyMenu
              hasNotes={(loaded ? notes.length : knownNoteCount) > 0}
              onCopy={handleCopy}
              onCopyWithNotes={handleCopyWithNotes}
              copyLabel={t("copyTranscript")}
              copyWithNotesLabel={t("copyWithNotes")}
              copiedLabel={t("copied")}
            />
            <button type="button" className="icon-btn" title={t("export")} aria-label={t("export")} onClick={() => void handleExport()}>
              <FiDownload aria-hidden="true" />
            </button>
          </div>
        </div>
        {actionError && <div className="row-meta fail-reason">{actionError}</div>}
        {editor.error && <div className="row-meta fail-reason">{t("textEditFailed")} {editor.error}</div>}
      </div>
      <AnnotatedTranscript
        text={editor.text}
        notes={notes}
        canTakeNotes={transcriptionId !== undefined}
        canDelete={editor.canDelete}
        onCopyText={handleCopyText}
        onDeleteRange={handleDeleteRange}
        noteFailures={failures}
        breakAtPeriod={breakAtPeriod}
        className="reader-text"
        onAddNote={changeNote(add)}
        onUpdateNote={changeNote(update)}
        onDeleteNote={changeNote(remove)}
        onRetryNote={changeNote(retry)}
        onDiscardNote={changeNote(discard)}
        onLinkToDictionary={async (word, replacement) => { await addDictionaryEntry(word, replacement); }}
      />
      {undoNotice > 0 && <div className="reader-undo" role="status">
        <span>{t("textDeleted")}</span>
        <button type="button" className="btn-link" onClick={() => { editor.undo(); setUndoNotice(0); }}>{t("undo")}</button>
      </div>}
    </main>
  );
}
