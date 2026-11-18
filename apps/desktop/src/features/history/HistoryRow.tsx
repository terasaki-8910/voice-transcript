// History item actions, rename, and deletion. Opening a transcript is handled by QueueView.
import { useRef, useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { FiTrash, FiTrash2, FiDownload, FiFolder } from "react-icons/fi";
import { useI18n } from "../../i18n/I18nContext";
import { useHistory } from "./HistoryContext";
import { useHistoryNav } from "./HistoryNavContext";
import type { HistoryEntry } from "../../lib/tauri";
import { pickSavePath, exportTranscript, copyToClipboard, listNotes, revealAudioFile } from "../../lib/tauri";
import { basename } from "../../lib/path";
import { useDismissOnOutsideClick } from "../../lib/useDismiss";
import { EditableTitle } from "./EditableTitle";
import { CopyMenu } from "../notes/CopyMenu";
import { formatWithNotes } from "../notes/notesFormat";
import { useOptionalQueue } from "../queue/QueueContext";
import { useAudioPresence } from "../audio/AudioPresenceContext";
import { canRetryHistoryEntry } from "./retry";
import { fileManagerLabelKey } from "../../lib/fileManager";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Local to this file -- nothing else needs a generic menu widget yet, so
// this isn't pulled out into a shared component. WAI-ARIA "menu button"
// pattern: aria-haspopup/aria-expanded on the trigger, role="menu"/
// role="menuitem" on the panel. Closes on: selecting an item, clicking
// outside, or Escape (which also returns focus to the trigger). Tab-order
// reachability via the two buttons' natural tab stops covers the WCAG
// floor -- full roving-tabindex arrow-key navigation is deliberately not
// built for a two-item menu.
export function DeleteMenu({
  audioTrashed,
  onTrash,
  onDelete,
  triggerLabel,
  trashLabel,
  deleteLabel,
}: {
  audioTrashed: boolean;
  onTrash: () => void;
  onDelete: () => void;
  triggerLabel: string;
  trashLabel: string;
  deleteLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useDismissOnOutsideClick(
    open,
    () => {
      setOpen(false);
      triggerRef.current?.focus();
    },
    anchorRef,
  );

  return (
    <div className="row-action menu-anchor" ref={anchorRef}>
      <button
        type="button"
        ref={triggerRef}
        className="icon-btn icon-btn-danger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        title={triggerLabel}
        onClick={() => setOpen((v) => !v)}
      >
        <FiTrash2 aria-hidden="true" />
      </button>
      {open && (
        <div className="menu" role="menu">
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            disabled={audioTrashed}
            onClick={() => {
              setOpen(false);
              onTrash();
            }}
          >
            <FiTrash aria-hidden="true" />
            <span>{trashLabel}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item menu-item-danger"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
          >
            <FiTrash2 aria-hidden="true" />
            <span>{deleteLabel}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function HistoryRow({
  item,
  audioTrashed,
  selected,
  onToggleSelect,
}: {
  item: HistoryEntry;
  audioTrashed: boolean;
  selected: boolean;
  // Receives whether Shift was held, so HistoryView can select a range.
  onToggleSelect: (shiftKey: boolean) => void;
}) {
  const { t } = useI18n();
  const history = useHistory();
  const { trash, remove, rename, actionErrors, reportActionError } = history;
  const queue = useOptionalQueue();
  const queueItems = queue?.items ?? [];
  const { audioExists, recheck } = useAudioPresence();
  const { view } = useHistoryNav();
  const actionError = actionErrors.get(item.id);
  const fileName = basename(item.sourceFileName);
  // A custom title (set by clicking the name) takes over the
  // display everywhere a name is shown -- including as the suggested
  // export filename and in the trash/delete confirm dialogs -- renaming
  // never touches sourceFileName itself, which stays the real path
  // trash_audio/delete_history_entry look up by (see HistoryEntry's own
  // comment on why).
  const displayName = item.title ?? fileName;
  const fileExists = audioExists(item.sourceFileName);
  const latestReplacement = [...queueItems].reverse().find((queued) => queued.replaceId === item.id);
  const showReplacementState = item.status === "failed";
  const replacementRunning = showReplacementState &&
    (latestReplacement?.status === "queued" || latestReplacement?.status === "transcribing");
  const retryEligible = canRetryHistoryEntry(item, fileExists, queueItems, history.items);
  const chipStatus = replacementRunning ? latestReplacement.status : item.status;
  const handleView = () => view(item.id);

  // confirm()/pickSavePath()/exportTranscript()/copyToClipboard() can all
  // throw (a denied capability, a closed dialog on an unexpected monitor/
  // space in a multi-display setup, an fs error) -- every await here is
  // wrapped so a failure always surfaces in the row instead of becoming a
  // silent unhandled rejection that looks like "nothing happened."
  const handleTrash = async () => {
    try {
      const confirmed = await confirm(`${displayName}\n\n${t("confirmTrashAudioBody")}`, {
        title: t("trashAudio"),
        kind: "warning",
      });
      if (!confirmed) return;
      await trash(item.id);
    } catch (err) {
      reportActionError(item.id, errorMessage(err));
    }
  };

  const handleDelete = async () => {
    try {
      const confirmed = await confirm(`${displayName}\n\n${t("confirmDeleteEntryBody")}`, {
        title: t("deleteEntry"),
        kind: "warning",
      });
      if (!confirmed) return;
      await remove(item.id);
    } catch (err) {
      reportActionError(item.id, errorMessage(err));
    }
  };

  const handleExport = async () => {
    if (item.transcriptText === undefined) return;
    try {
      const path = await pickSavePath(`${displayName}.txt`);
      if (!path) return;
      await exportTranscript(path, item.transcriptText);
    } catch (err) {
      reportActionError(item.id, errorMessage(err));
    }
  };

  // Both rethrow after reporting (not just catch-and-report) -- CopyMenu
  // awaits these itself to decide whether to flash its "copied" checkmark,
  // so a failure has to actually reject, not resolve silently.
  const handleCopy = async () => {
    if (item.transcriptText === undefined) return;
    try {
      await copyToClipboard(item.transcriptText);
    } catch (err) {
      reportActionError(item.id, errorMessage(err));
      throw err;
    }
  };

  const handleCopyWithNotes = async () => {
    if (item.transcriptText === undefined) return;
    try {
      const notes = await listNotes(item.id);
      await copyToClipboard(formatWithNotes(item.transcriptText, notes, t("notesFooterHeading")));
    } catch (err) {
      reportActionError(item.id, errorMessage(err));
      throw err;
    }
  };

  const handleReveal = async () => {
    try {
      await revealAudioFile(item.sourceFileName);
    } catch (err) {
      reportActionError(item.id, errorMessage(err));
      recheck();
    }
  };

  const handleRetry = () => queue?.retryHistoryEntry({
    filePath: item.sourceFileName,
    fileName: displayName,
    replaceId: item.id,
  });

  return (
    <div className={`row${selected ? " is-selected" : ""}`}>
      <input
        type="checkbox"
        className="row-select"
        aria-label={t("selectEntry")}
        checked={selected}
        readOnly
        onClick={(e) => onToggleSelect(e.shiftKey)}
      />
      <div className="row-main">
        <div className="row-top">
          <EditableTitle value={displayName} className="filename" onRename={(title) => rename(item.id, title)} />
          <span className={`chip ${chipStatus === "success" ? "chip-done" : chipStatus === "queued" ? "chip-queued" : chipStatus === "transcribing" ? "chip-active" : "chip-failed"}`}>
            {chipStatus === "success" ? t("statusDone") : chipStatus === "queued" ? t("statusQueued") : chipStatus === "transcribing" ? t("statusTranscribing") : t("statusFailed")}
          </span>
        </div>
        <div className="row-meta">{item.startedAt.toLocaleString()}</div>
        {showReplacementState && latestReplacement?.status === "failed" && latestReplacement.error && (
          <div className="row-meta fail-reason">{latestReplacement.error}</div>
        )}
        {actionError && <div className="row-meta fail-reason">{actionError}</div>}
      </div>
      {item.transcriptText !== undefined && (
        <button type="button" className="row-action btn-link" onClick={handleView}>
          {t("view")}
        </button>
      )}
      {item.transcriptText !== undefined && (
        <CopyMenu
          hasNotes={item.noteCount > 0}
          onCopy={handleCopy}
          onCopyWithNotes={handleCopyWithNotes}
          copyLabel={t("copyTranscript")}
          copyWithNotesLabel={t("copyWithNotes")}
          copiedLabel={t("copied")}
        />
      )}
      {item.transcriptText !== undefined && (
        <button type="button" className="row-action icon-btn" title={t("export")} aria-label={t("export")} onClick={() => void handleExport()}>
          <FiDownload aria-hidden="true" />
        </button>
      )}
      {retryEligible && !replacementRunning && (
        <button type="button" className="row-action btn-link" onClick={handleRetry}>{t("retry")}</button>
      )}
      {fileExists === true ? (
        <button type="button" className="row-action icon-btn" title={t(fileManagerLabelKey())}
          aria-label={t(fileManagerLabelKey())} onClick={() => void handleReveal()}>
          <FiFolder aria-hidden="true" />
        </button>
      ) : <span className="row-action icon-slot" aria-hidden="true" />}
      <DeleteMenu
        audioTrashed={audioTrashed}
        onTrash={() => void handleTrash()}
        onDelete={() => void handleDelete()}
        triggerLabel={t("deleteEntry")}
        trashLabel={audioTrashed ? t("audioTrashed") : t("trashAudio")}
        deleteLabel={t("deleteEntry")}
      />
    </div>
  );
}
