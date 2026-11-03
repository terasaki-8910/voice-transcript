// Transcript notes (SPEC.md > Transcript notes). Renders one transcript's
// body with its notes highlighted, and owns the two popovers that create/
// view/edit/delete a note -- TranscriptReader owns the
// useTranscriptNotes() instance and passes its state/actions in here as
// props, so this component itself never touches Tauri IPC directly (easy
// to test with plain mock callbacks, and the reader's copy button can
// read the same `notes` array without a second fetch).
//
// Optimistic (2026-09-29, user-reported): add/edit/delete apply to local
// state and close their popover the instant the action is taken -- the
// sidecar round trip happens in the background (useTranscriptNotes owns
// that). `open` therefore stores only a noteId, not a snapshot of the
// note itself: the note actually shown is always derived fresh from the
// current `notes` prop, so a background success/failure that lands while
// a DIFFERENT note is now open just naturally has nothing to clobber.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FiChevronDown, FiCopy, FiGlobe, FiMessageSquare, FiTrash2 } from "react-icons/fi";
import type { KeyboardEvent, ReactNode } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../../i18n/I18nContext";
import { renderAnnotatedText, getSelectionOffsets, rangeFromOffsets } from "./textOffsets";
import { useDismissOnOutsideClick } from "../../lib/useDismiss";
import { useClampedPopoverPosition } from "./useClampedPopoverPosition";
import { isImeComposing } from "../../lib/ime";
import type { TranscriptNote } from "../../lib/tauri";
import type { NoteFailure } from "./useTranscriptNotes";
import { LANGUAGE_OPTIONS } from "../preferences/VoiceInputSettingsContext";
import { setPendingHighlight } from "../../lib/pendingHighlight";
import { placeSelectionToolbar } from "./placeSelectionToolbar";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface PendingSelection {
  start: number;
  end: number;
  quotedText: string;
  rect: DOMRect;
  firstRect?: DOMRect;
  lastRect?: DOMRect;
}

interface OpenNote {
  noteId: number;
  rect: DOMRect;
}

export interface AnnotatedTranscriptProps {
  text: string;
  notes: TranscriptNote[];
  noteFailures: Map<number, NoteFailure>;
  breakAtPeriod: boolean;
  className?: string;
  topLimit?: () => number;
  canTakeNotes: boolean;
  canDelete: boolean;
  canRedoRange?: boolean;
  onRedoRange?: (start: number, end: number, language: string | undefined) => void;
  onCopyText: (text: string) => Promise<void>;
  onDeleteRange: (start: number, end: number) => void;
  onAddNote: (startOffset: number, endOffset: number, quotedText: string, note: string) => void;
  onUpdateNote: (id: number, note: string) => void;
  onDeleteNote: (id: number) => void;
  onRetryNote: (id: number) => void;
  onDiscardNote: (id: number) => void;
  onLinkToDictionary: (word: string, replacement: string) => Promise<void>;
}

export function AnnotatedTranscript({
  text,
  notes,
  noteFailures,
  breakAtPeriod,
  className,
  topLimit,
  canTakeNotes,
  canDelete,
  canRedoRange = false,
  onRedoRange,
  onCopyText,
  onDeleteRange,
  onAddNote,
  onUpdateNote,
  onDeleteNote,
  onRetryNote,
  onDiscardNote,
  onLinkToDictionary,
}: AnnotatedTranscriptProps) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLParagraphElement>(null);
  const newPopoverRef = useRef<HTMLDivElement>(null);
  const openPopoverRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolbarPanelRef = useRef<HTMLDivElement>(null);
  const newTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [context, setContext] = useState<PendingSelection | null>(null);
  const [contextLanguage, setContextLanguage] = useState(false);
  const [toolbar, setToolbar] = useState<PendingSelection | null>(null);
  const [toolbarLanguage, setToolbarLanguage] = useState(false);

  const [pending, setPending] = useState<PendingSelection | null>(null);
  const [draft, setDraft] = useState("");
  const [addError, setAddError] = useState<string>();

  const [open, setOpen] = useState<OpenNote | null>(null);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [linkReplacement, setLinkReplacement] = useState("");
  const [linkSaved, setLinkSaved] = useState(false);
  const [linkError, setLinkError] = useState<string>();
  const [linking, setLinking] = useState(false);
  // "Add to dictionary" is deliberately NOT optimistic (a secondary,
  // less-frequent action, out of scope for the note-save/cancel
  // complaint this component's other state was rewritten for) -- it
  // still awaits its request, so a slow request for a note the user has
  // since navigated away from needs this ref (read live, unlike the
  // `open` state closed over above) to avoid writing a stale success/
  // error into whatever's open now.
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useClampedPopoverPosition(newPopoverRef, pending?.rect);
  useClampedPopoverPosition(openPopoverRef, open?.rect);
  useClampedPopoverPosition(contextMenuRef, context?.rect);

  useLayoutEffect(() => {
    const element = toolbarRef.current;
    if (!element || !toolbar) return;
    const size = element.getBoundingClientRect();
    const position = placeSelectionToolbar({ firstRect: toolbar.firstRect ?? toolbar.rect,
      lastRect: toolbar.lastRect ?? toolbar.rect, size, viewport: { width: window.innerWidth, height: window.innerHeight },
      topLimit: topLimit?.() ?? 0 });
    element.style.left = `${position.left}px`;
    element.style.top = `${position.top}px`;
    element.style.visibility = "visible";
  }, [toolbar, topLimit]);

  useEffect(() => {
    const close = () => { setToolbar(null); setToolbarLanguage(false); };
    const onMouseUp = (event: MouseEvent) => {
      if (event.button !== 0) return;
      if (context || pending || open) return;
      const container = containerRef.current;
      const offsets = container && getSelectionOffsets(container);
      const selection = window.getSelection();
      if (!offsets || !selection?.rangeCount) return;
      const range = selection.getRangeAt(0);
      const rects = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
      const firstRect = rects[0] ?? (typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : new DOMRect());
      const lastRect = rects.at(-1) ?? firstRect;
      setToolbar({ ...offsets, quotedText: text.slice(offsets.start, offsets.end), rect: firstRect, firstRect, lastRect });
      setToolbarLanguage(false);
    };
    const onSelectionChange = () => { if (!containerRef.current || !getSelectionOffsets(containerRef.current)) close(); };
    const onMouseDown = (event: MouseEvent) => {
      if (!toolbarRef.current?.contains(event.target as Node) && !toolbarPanelRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [context, pending, open, text]);

  useEffect(() => {
    const actedOn = context ?? pending ?? (toolbarLanguage ? toolbar : null);
    setPendingHighlight(actedOn && containerRef.current ? rangeFromOffsets(containerRef.current, actedOn.start, actedOn.end) : null);
    return () => setPendingHighlight(null);
  }, [context, pending, toolbar, toolbarLanguage, text]);

  useEffect(() => { if (pending) newTextareaRef.current?.focus(); }, [pending]);
  useEffect(() => { if (context) contextMenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }, [context, contextLanguage]);
  useEffect(() => {
    if (!context) return;
    const close = () => setContext(null);
    window.addEventListener("scroll", close, true);
    return () => window.removeEventListener("scroll", close, true);
  }, [context]);

  const openNote = open ? notes.find((n) => n.id === open.noteId) : undefined;
  const openFailure = open ? noteFailures.get(open.noteId) : undefined;
  // The note usually is the correction itself, so it doubles as the dictionary
  // replacement when the field is left empty. First line only: a replacement
  // containing a newline would break every later transcript at that word.
  const suggestedReplacement = openNote ? openNote.note.split("\n")[0].trim() : "";
  const replacementToLink = linkReplacement.trim() || suggestedReplacement;

  // The pointer rectangle anchors the context menu without changing the
  // selected text or opening the note editor.
  const handleContextMenu = (event: React.MouseEvent<HTMLParagraphElement>) => {
    event.preventDefault();
    const container = containerRef.current;
    const range = container ? getSelectionOffsets(container) : null;
    setContext(null);
    setContextLanguage(false);
    setToolbar(null);
    setToolbarLanguage(false);
    if (!range) return;
    dismissOpen();
    setContext({ start: range.start, end: range.end, quotedText: text.slice(range.start, range.end),
      rect: new DOMRect(event.clientX, event.clientY, 0, 0) });
  };

  const dismissPending = () => {
    setPending(null);
    window.getSelection()?.removeAllRanges();
  };
  const dismissOpen = () => {
    setOpen(null);
    setEditing(false);
    setLinkReplacement("");
    setLinkSaved(false);
    setLinkError(undefined);
    setLinking(false);
  };

  useDismissOnOutsideClick(pending !== null, dismissPending, newPopoverRef);
  useDismissOnOutsideClick(context !== null, () => setContext(null), contextMenuRef);
  useDismissOnOutsideClick(open !== null, dismissOpen, openPopoverRef, editing ? () => setEditing(false) : undefined);

  const handleSaveNew = () => {
    if (!pending || !draft.trim()) return;
    try {
      onAddNote(pending.start, pending.end, pending.quotedText, draft.trim());
      dismissPending();
    } catch (err) {
      setAddError(errorMessage(err));
    }
  };

  const handleSaveEdit = () => {
    if (!openNote || !editDraft.trim()) return;
    onUpdateNote(openNote.id, editDraft.trim());
    setEditing(false);
  };

  const handleDelete = async () => {
    if (!openNote) return;
    const confirmed = await confirm(`${openNote.quotedText}\n\n${t("confirmDeleteNoteBody")}`, {
      title: t("deleteNoteAria"),
      kind: "warning",
    });
    if (!confirmed) return;
    onDeleteNote(openNote.id);
    dismissOpen();
  };

  const handleLinkToDictionary = async () => {
    if (!openNote || !replacementToLink || linking) return;
    const forNoteId = openNote.id;
    setLinking(true);
    try {
      await onLinkToDictionary(openNote.quotedText, replacementToLink);
      if (openRef.current?.noteId !== forNoteId) return;
      setLinkSaved(true);
      setLinkError(undefined);
    } catch (err) {
      if (openRef.current?.noteId !== forNoteId) return;
      setLinkError(errorMessage(err));
    } finally {
      if (openRef.current?.noteId === forNoteId) setLinking(false);
    }
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>, onSave: () => void) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !isImeComposing(e.nativeEvent)) {
      e.preventDefault();
      onSave();
    }
  };

  const failureHeading = (action: NoteFailure["action"]): string => {
    if (action === "add") return t("noteSaveFailed");
    if (action === "update") return t("noteUpdateFailed");
    return t("noteDeleteFailed");
  };

  const renderNote = ({ key, text: pieceText, noteId }: { key: string; text: string; noteId: number }): ReactNode => (
    <mark
      key={key}
      className={noteFailures.has(noteId) ? "transcript-note transcript-note-failed" : "transcript-note"}
      onClick={(e) => {
        if (!window.getSelection()?.isCollapsed) return;
        setPending(null);
        setEditing(false);
        setLinkReplacement("");
        setLinkSaved(false);
        setLinkError(undefined);
        setLinking(false);
        setOpen({ noteId, rect: e.currentTarget.getBoundingClientRect() });
      }}
    >
      {pieceText}
    </mark>
  );

  return (
    <>
      <p ref={containerRef} className={className} onContextMenu={handleContextMenu}>
        {renderAnnotatedText(text, notes, { breakAtPeriod, renderNote })}
      </p>

      {toolbar && <div ref={toolbarRef} className="selection-toolbar" role="toolbar" aria-label={t("selectionActions")}
        style={{ visibility: "hidden" }}>
        <button type="button" onMouseDown={(event) => event.preventDefault()}
          onClick={() => { setToolbar(null); setToolbarLanguage(false); void onCopyText(toolbar.quotedText).catch(() => {}); }}>
          <FiCopy aria-hidden="true" />{t("copySelection")}</button>
        <button type="button" onMouseDown={(event) => event.preventDefault()}
          disabled={!canTakeNotes || notes.some((note) => toolbar.start < note.endOffset && note.startOffset < toolbar.end)}
          onClick={() => { setPending(toolbar); setToolbar(null); setToolbarLanguage(false); setAddError(undefined); setDraft(""); }}>
          <FiMessageSquare aria-hidden="true" />{t("addNote")}</button>
        <button type="button" onMouseDown={(event) => event.preventDefault()}
          disabled={!canRedoRange} onClick={() => setToolbarLanguage((value) => !value)}>
          <FiGlobe aria-hidden="true" />{t("redoRangeShort")}<FiChevronDown aria-hidden="true" /></button>
        <button type="button" onMouseDown={(event) => event.preventDefault()}
          className="selection-toolbar-danger" disabled={!canDelete} onClick={() => {
          setToolbar(null); setToolbarLanguage(false); onDeleteRange(toolbar.start, toolbar.end); window.getSelection()?.removeAllRanges();
        }}><FiTrash2 aria-hidden="true" />{t("deleteSelection")}</button>
        {toolbarLanguage && <div ref={toolbarPanelRef} className="menu selection-toolbar-panel" role="menu" onMouseDown={(event) => event.preventDefault()}>
          <p className="reader-language-heading">{t("redoRangeInLanguage")}</p>
          {([undefined, ...LANGUAGE_OPTIONS.map((option) => option.code)] as (string | undefined)[]).map((code) =>
            <button key={code ?? "auto"} type="button" className="menu-item" role="menuitem" onClick={() => {
              setToolbar(null); setToolbarLanguage(false); onRedoRange?.(toolbar.start, toolbar.end, code);
            }}>{code ? t(LANGUAGE_OPTIONS.find((option) => option.code === code)!.labelKey) : t("languageAuto")}</button>)}
        </div>}
      </div>}

      {context && (
        <div ref={contextMenuRef} className="menu text-context-menu" role="menu" style={{ visibility: "hidden" }} onMouseDown={(event) => event.preventDefault()}>
          {contextLanguage ? <>
            <p className="reader-language-heading">{t("redoRangeInLanguage")}</p>
            {([undefined, ...LANGUAGE_OPTIONS.map((option) => option.code)] as (string | undefined)[]).map((code) =>
              <button key={code ?? "auto"} type="button" className="menu-item" role="menuitem" onClick={() => {
                setContext(null);
                setContextLanguage(false);
                onRedoRange?.(context.start, context.end, code);
                window.getSelection()?.removeAllRanges();
              }}>{code ? t(LANGUAGE_OPTIONS.find((option) => option.code === code)!.labelKey) : t("languageAuto")}</button>)}
          </> : <>
          <button type="button" className="menu-item" role="menuitem" onClick={() => {
            setContext(null);
            void onCopyText(context.quotedText).catch(() => {});
          }}><FiCopy aria-hidden="true" />{t("copySelection")}</button>
          <button type="button" className="menu-item" role="menuitem"
            disabled={!canTakeNotes || notes.some((note) => context.start < note.endOffset && note.startOffset < context.end)}
            onClick={() => {
              setPending(context);
              setContext(null);
              setAddError(undefined);
              setDraft("");
            }}><FiMessageSquare aria-hidden="true" />{t("addNote")}</button>
          <button type="button" className="menu-item" role="menuitem" disabled={!canRedoRange} onClick={() => {
            setContextLanguage(true);
            setContext((current) => current && { ...current, rect: new DOMRect(current.rect.x, current.rect.y, 0, 0) });
          }}><FiGlobe aria-hidden="true" />{t("redoRangeInLanguage")}</button>
          <button type="button" className="menu-item menu-item-danger" role="menuitem" disabled={!canDelete}
            onClick={() => {
              setContext(null);
              onDeleteRange(context.start, context.end);
              window.getSelection()?.removeAllRanges();
            }}><FiTrash2 aria-hidden="true" />{t("deleteSelection")}</button>
          </>}
        </div>
      )}

      {pending && (
        <div ref={newPopoverRef} className="note-popover" style={{ visibility: "hidden" }}>
          <p className="note-popover-quote">"{pending.quotedText}"</p>
          <textarea
            ref={newTextareaRef}
            className="note-popover-textarea"
            placeholder={t("notePlaceholder")}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => handleTextareaKeyDown(e, handleSaveNew)}
          />
          {addError && <p className="fail-reason">{addError}</p>}
          <div className="note-popover-actions">
            <button type="button" className="btn-link" onClick={dismissPending}>
              {t("cancel")}
            </button>
            <button type="button" className="btn-primary" disabled={!draft.trim()} onClick={handleSaveNew}>
              {t("save")}
            </button>
          </div>
        </div>
      )}

      {open && openNote && (
        <div ref={openPopoverRef} className="note-popover" style={{ visibility: "hidden" }}>
          <p className="note-popover-quote">"{openNote.quotedText}"</p>
          {openFailure ? (
            <>
              <p className="fail-reason">
                {failureHeading(openFailure.action)} {openFailure.error}
              </p>
              <div className="note-popover-actions">
                <button
                  type="button"
                  className="btn-link"
                  onClick={() => {
                    onDiscardNote(openNote.id);
                    dismissOpen();
                  }}
                >
                  {t("discard")}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    onRetryNote(openNote.id);
                    dismissOpen();
                  }}
                >
                  {t("retry")}
                </button>
              </div>
            </>
          ) : editing ? (
            <>
              <textarea
                autoFocus
                className="note-popover-textarea"
                value={editDraft}
                onChange={(e) => setEditDraft(e.target.value)}
                onKeyDown={(e) => handleTextareaKeyDown(e, handleSaveEdit)}
              />
              <div className="note-popover-actions">
                <button type="button" className="btn-link" onClick={() => setEditing(false)}>
                  {t("cancel")}
                </button>
                <button type="button" className="btn-primary" disabled={!editDraft.trim()} onClick={handleSaveEdit}>
                  {t("save")}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="note-popover-body">{openNote.note}</p>
              <div className="note-popover-actions">
                <button
                  type="button"
                  className="btn-link"
                  disabled={openNote.id < 0}
                  onClick={() => {
                    setEditDraft(openNote.note);
                    setEditing(true);
                  }}
                >
                  {t("editNoteAria")}
                </button>
                <button type="button" className="btn-link" disabled={openNote.id < 0} onClick={() => void handleDelete()}>
                  {t("deleteNoteAria")}
                </button>
              </div>
            </>
          )}

          {!editing && !openFailure && (
            <div className="note-popover-dictionary">
              {linkSaved ? (
                <p className="settings-hint">{t("addToDictionarySuccess")}</p>
              ) : (
                <>
                  <label htmlFor="note-link-replacement">{t("addToDictionaryReplacementLabel")}</label>
                  <div className="note-popover-dictionary-row">
                    <input
                      id="note-link-replacement"
                      type="text"
                      placeholder={suggestedReplacement}
                      value={linkReplacement}
                      disabled={linking}
                      onChange={(e) => setLinkReplacement(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-link"
                      disabled={!replacementToLink || linking}
                      onClick={() => void handleLinkToDictionary()}
                    >
                      {linking ? t("saving") : t("addToDictionary")}
                    </button>
                  </div>
                  {linkError && <p className="fail-reason">{linkError}</p>}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
