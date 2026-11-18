// Reading view (SPEC.md > Reading view, 2026-11-02, user-requested: reviewing
// minutes in the app, not only copying them out). Fills the content pane in
// place of the Queue/History list. It owns the notes for the transcript it
// shows; the list's rows only need a count, which comes back through
// onNoteCountChange.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FiArrowLeft, FiDownload, FiFolder, FiGlobe, FiCheck } from "react-icons/fi";
import { confirm } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../../i18n/I18nContext";
import { addDictionaryEntry, audioFileExists, copyToClipboard, exportTranscript, listNotes, pickSavePath, revealAudioFile } from "../../lib/tauri";
import { languageLabel } from "../../lib/languageLabel";
import { useDismissOnOutsideClick } from "../../lib/useDismiss";
import { LANGUAGE_OPTIONS, useVoiceInputSettings } from "../preferences/VoiceInputSettingsContext";
import { useDisplayPreferences } from "../preferences/DisplayPreferencesContext";
import { useSelection } from "../selection/SelectionContext";
import { AnnotatedTranscript } from "../notes/AnnotatedTranscript";
import { CopyMenu } from "../notes/CopyMenu";
import { formatWithNotes } from "../notes/notesFormat";
import { useTranscriptNotes } from "../notes/useTranscriptNotes";
import { useTranscriptEditor } from "../notes/useTranscriptEditor";
import { RecordingBar } from "../recording/RecordingBar";
import { EditableTitle } from "../history/EditableTitle";
import { captureReadingAnchor, restoreReadingAnchor } from "./readerPosition";
import type { ReadingAnchor } from "./readerPosition";
import { fileManagerLabelKey } from "../../lib/fileManager";
import "./reader.css";

export interface TranscriptReaderProps {
  title: string;
  meta?: string;
  text: string;
  transcriptionId: number | undefined;
  initialNoteCount: number;
  onClose: () => void;
  onRename?: (title: string) => Promise<boolean>;
  onNoteCountChange: (count: number) => void;
  onTextChange: (text: string) => void;
  language?: string;
  detectedLanguage?: string;
  audioPath?: string;
  retranscribe?: { status: "queued" | "transcribing" | "failed"; error?: string; languageLabel: string };
  onRetranscribe?: (language: string | undefined) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function TranscriptReader({ title, meta, text, transcriptionId, initialNoteCount, onClose, onRename, onNoteCountChange, onTextChange, language, detectedLanguage, audioPath, retranscribe, onRetranscribe }: TranscriptReaderProps) {
  const { t } = useI18n();
  const { breakAtPeriod, transcriptTextScale, increaseTranscriptText, decreaseTranscriptText } = useDisplayPreferences();
  const { model } = useVoiceInputSettings();
  const { setSelection } = useSelection();
  const [knownNoteCount] = useState(initialNoteCount);
  const { notes, replaceNotes, loaded, loadError, failures, add, update, remove, retry, discard } = useTranscriptNotes(transcriptionId, knownNoteCount);
  const editor = useTranscriptEditor({ initialText: text, transcriptionId, notes, loaded, loadError, failures, replaceNotes, onTextChange, model });
  const [undoNotice, setUndoNotice] = useState(0);
  const [undoLabel, setUndoLabel] = useState<"textDeleted" | "textReplaced">("textDeleted");
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const changeNote = <T extends unknown[]>(action: (...args: T) => void) => (...args: T) => {
    editor.clearUndo();
    setUndoNotice(0);
    action(...args);
  };
  const [actionError, setActionError] = useState<string>();
  const [languageOpen, setLanguageOpen] = useState(false);
  const [audioExists, setAudioExists] = useState<boolean>();
  useEffect(() => {
    if (!audioPath) return;
    let active = true;
    void audioFileExists(audioPath).then((exists) => { if (active) setAudioExists(exists); })
      .catch((err: unknown) => { if (active) { setActionError(errorMessage(err)); setAudioExists(false); } });
    return () => { active = false; };
  }, [audioPath]);
  const languageAnchorRef = useRef<HTMLDivElement>(null);
  const languageTriggerRef = useRef<HTMLButtonElement>(null);
  useDismissOnOutsideClick(languageOpen, () => { setLanguageOpen(false); languageTriggerRef.current?.focus(); }, languageAnchorRef);
  const readerRef = useRef<HTMLElement>(null);
  const anchorRef = useRef<ReadingAnchor | null>(null);
  const previousScaleRef = useRef(transcriptTextScale);
  const topLimit = () => readerRef.current?.querySelector(".reader-top")?.getBoundingClientRect().bottom ?? 0;

  const recordAnchor = () => {
    const reader = readerRef.current;
    const body = reader?.querySelector<HTMLElement>(".reader-text");
    if (reader && body) anchorRef.current = captureReadingAnchor(reader, body, topLimit());
  };

  useLayoutEffect(() => {
    const reader = readerRef.current;
    const body = reader?.querySelector<HTMLElement>(".reader-text");
    if (!reader || !body) return;
    if (previousScaleRef.current !== transcriptTextScale) {
      document.documentElement.style.setProperty("--transcript-scale", String(transcriptTextScale / 100));
      if (anchorRef.current) restoreReadingAnchor(reader, body, anchorRef.current);
      previousScaleRef.current = transcriptTextScale;
    }
    recordAnchor();
  }, [transcriptTextScale]);

  useEffect(() => {
    const reader = readerRef.current;
    if (!reader) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; recordAnchor(); });
    };
    reader.addEventListener("scroll", onScroll);
    return () => { reader.removeEventListener("scroll", onScroll); if (frame) cancelAnimationFrame(frame); };
  }, []);

  useEffect(() => {
    const reader = readerRef.current;
    if (!reader) return;
    let wheelAmount = 0;
    let wheelAt = 0;
    let swipeAmount = 0;
    let swipeAt = 0;
    let swipeClosed = false;
    let gestureBaseline = 1;
    type PinchEvent = Event & { scale: number };
    const overlayOpen = () => !!document.querySelector(".note-popover, .selection-toolbar, [role='dialog'], [role='menu']");
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const now = Date.now();
        if (now - wheelAt > 200) wheelAmount = 0;
        wheelAt = now;
        wheelAmount += event.deltaY;
        while (Math.abs(wheelAmount) >= 50) {
          if (wheelAmount < 0) { increaseTranscriptText(); wheelAmount += 50; }
          else { decreaseTranscriptText(); wheelAmount -= 50; }
        }
        return;
      }
      if (Math.abs(event.deltaX) <= 2 * Math.abs(event.deltaY)) return;
      const now = Date.now();
      if (now - swipeAt > 300) { swipeAmount = 0; swipeClosed = false; }
      swipeAt = now;
      swipeAmount += event.deltaX;
      if (!swipeClosed && swipeAmount <= -160) {
        swipeClosed = true;
        if (!overlayOpen()) onCloseRef.current();
      }
    };
    const onGestureStart = (event: Event) => { event.preventDefault(); gestureBaseline = (event as PinchEvent).scale; };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const scale = (event as PinchEvent).scale;
      if (scale / gestureBaseline >= 1.15) { increaseTranscriptText(); gestureBaseline = scale; }
      else if (scale / gestureBaseline <= 1 / 1.15) { decreaseTranscriptText(); gestureBaseline = scale; }
    };
    const onGestureEnd = (event: Event) => event.preventDefault();
    const onMouseBack = (event: MouseEvent) => { if (event.button === 3 && !overlayOpen()) { event.preventDefault(); onCloseRef.current(); } };
    reader.addEventListener("wheel", onWheel, { passive: false });
    reader.addEventListener("gesturestart", onGestureStart, { passive: false });
    reader.addEventListener("gesturechange", onGestureChange, { passive: false });
    reader.addEventListener("gestureend", onGestureEnd, { passive: false });
    reader.addEventListener("mouseup", onMouseBack);
    reader.addEventListener("auxclick", onMouseBack);
    return () => {
      reader.removeEventListener("wheel", onWheel);
      reader.removeEventListener("gesturestart", onGestureStart);
      reader.removeEventListener("gesturechange", onGestureChange);
      reader.removeEventListener("gestureend", onGestureEnd);
      reader.removeEventListener("mouseup", onMouseBack);
      reader.removeEventListener("auxclick", onMouseBack);
    };
  }, [increaseTranscriptText, decreaseTranscriptText]);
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
      const shortcutBack = event.key === "[" && (event.metaKey || event.ctrlKey);
      if (event.key !== "Escape" && !shortcutBack) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select")) return;
      if (document.querySelector(".note-popover, .selection-toolbar, [role='dialog'], [role='menu']")) return;
      if (shortcutBack) event.preventDefault();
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
    setUndoLabel("textDeleted");
    setUndoNotice((value) => value + 1);
  };

  const handleRedoRange = (start: number, end: number, next: string | undefined) => {
    void editor.replaceRangeInLanguage(start, end, next).then((success) => {
      if (success) {
        setUndoLabel("textReplaced");
        setUndoNotice((value) => value + 1);
      }
    });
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

  const handleReveal = async () => {
    if (!audioPath) return;
    try {
      await revealAudioFile(audioPath);
      setActionError(undefined);
    } catch (err) {
      setActionError(errorMessage(err));
      setAudioExists(undefined);
      void audioFileExists(audioPath).then(setAudioExists).catch(() => setAudioExists(undefined));
    }
  };

  const openLanguageMenu = () => {
    if (languageOpen) { setLanguageOpen(false); return; }
    setLanguageOpen(true);
  };

  const chooseLanguage = async (next: string | undefined) => {
    setLanguageOpen(false);
    const label = next ? languageLabel(next, t) : t("languageAuto");
    const noteCount = loaded ? notes.length : knownNoteCount;
    const body = t("retranscribeConfirmBody").replace("{language}", label) +
      (noteCount > 0 ? `\n\n${t("retranscribeConfirmNotes").replace("{count}", String(noteCount))}` : "");
    try {
      if (await confirm(body, { title: t("retranscribeConfirmTitle"), kind: "warning" })) onRetranscribe?.(next);
    } catch (err) {
      setActionError(errorMessage(err));
    }
  };

  const currentLanguage = language ? languageLabel(language, t) : detectedLanguage
    ? t("readerLanguageAuto").replace("{language}", languageLabel(detectedLanguage, t)) : t("languageAuto");
  const running = retranscribe?.status === "queued" || retranscribe?.status === "transcribing";

  return (
    <main ref={readerRef} className="reader" aria-label={title} tabIndex={-1}>
      <div className="reader-top">
        <RecordingBar />
        <div className="reader-bar">
          <button type="button" className="reader-back" onClick={onClose}>
            <FiArrowLeft aria-hidden="true" />{t("backToList")}
          </button>
          {onRename ? <EditableTitle value={title} onRename={onRename} className="reader-title" />
            : <span className="reader-title" title={title}>{title}</span>}
          {meta && <span className="reader-meta">{meta}</span>}
          <div className="reader-actions">
            {audioPath && transcriptionId !== undefined && <div className="menu-anchor" ref={languageAnchorRef}>
              <button type="button" ref={languageTriggerRef} className="reader-language"
                aria-haspopup="menu" aria-expanded={languageOpen} aria-label={t("retranscribeHeading")}
                title={t("retranscribeHeading")} onClick={openLanguageMenu}>
                <FiGlobe aria-hidden="true" /><span>{currentLanguage}</span>
              </button>
              {languageOpen && <div className="menu" role="menu">
                <p className="reader-language-heading">{t("retranscribeHeading")}</p>
                {audioExists === false && <p className="reader-language-heading">{t("retranscribeNoAudio")}</p>}
                {([undefined, ...LANGUAGE_OPTIONS.map((option) => option.code)] as (string | undefined)[]).map((code) => {
                  const selected = code === undefined ? !language : language !== undefined && languageLabel(language, t) === languageLabel(code, t);
                  return <button key={code ?? "auto"} type="button" role="menuitem" className="menu-item"
                    disabled={selected || audioExists === false || running} onClick={() => void chooseLanguage(code)}>
                    {selected && <FiCheck aria-hidden="true" />}
                    <span>{code ? languageLabel(code, t) : t("languageAuto")}</span>
                  </button>;
                })}
              </div>}
            </div>}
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
            {audioExists === true && audioPath && (
              <button type="button" className="icon-btn" title={t(fileManagerLabelKey())}
                aria-label={t(fileManagerLabelKey())} onClick={() => void handleReveal()}>
                <FiFolder aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        {actionError && <div className="row-meta fail-reason">{actionError}</div>}
        {running && <div className="row-meta">{t("retranscribeRunning").replace("{language}", retranscribe!.languageLabel)}</div>}
        {editor.rangeRedo && <div className="row-meta">{t("rangeRedoRunning").replace("{language}", editor.rangeRedo.language ? languageLabel(editor.rangeRedo.language, t) : t("languageAuto"))}</div>}
        {retranscribe?.status === "failed" && <div className="row-meta fail-reason">{t("retranscribeFailed")} {retranscribe.error}</div>}
        {editor.error && <div className="row-meta fail-reason">{t(editor.errorPrefix)} {editor.error}</div>}
      </div>
      <AnnotatedTranscript
        text={editor.text}
        notes={notes}
        canTakeNotes={transcriptionId !== undefined}
        canDelete={editor.canDelete}
        canRedoRange={!!audioPath && transcriptionId !== undefined && audioExists !== false && editor.canRedoRange && !running}
        onRedoRange={handleRedoRange}
        onCopyText={handleCopyText}
        onDeleteRange={handleDeleteRange}
        noteFailures={failures}
        breakAtPeriod={breakAtPeriod}
        className="reader-text"
        topLimit={topLimit}
        onAddNote={changeNote(add)}
        onUpdateNote={changeNote(update)}
        onDeleteNote={changeNote(remove)}
        onRetryNote={changeNote(retry)}
        onDiscardNote={changeNote(discard)}
        onLinkToDictionary={async (word, replacement) => { await addDictionaryEntry(word, replacement); }}
      />
      {undoNotice > 0 && <div className="reader-undo" role="status">
        <span>{t(undoLabel)}</span>
        <button type="button" className="btn-link" onClick={() => { editor.undo(); setUndoNotice(0); }}>{t("undo")}</button>
      </div>}
    </main>
  );
}
