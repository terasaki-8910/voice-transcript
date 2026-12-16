// Queue item actions and status. Opening a transcript is handled by QueueView.
import { useState } from "react";
import { FiDownload, FiFolder, FiTrash } from "react-icons/fi";
import { useI18n } from "../../i18n/I18nContext";
import { useQueue } from "./QueueContext";
import type { QueueItem } from "./QueueContext";
import { waitStatus } from "./queueProgress";
import type { QueueProgress } from "./queueProgress";
import { pickSavePath, exportTranscript, copyToClipboard, listNotes, revealAudioFile } from "../../lib/tauri";
import { CopyMenu } from "../notes/CopyMenu";
import { formatWithNotes } from "../notes/notesFormat";
import { useNav } from "../nav/NavContext";
import { useOptionalHistory } from "../history/HistoryContext";
import { useAudioPresence } from "../audio/AudioPresenceContext";
import { fileManagerLabelKey } from "../../lib/fileManager";
import { newestHistoryRowFor } from "../history/retry";
import { useWallClock } from "../../lib/useWallClock";

const CHIP_CLASS: Record<QueueItem["status"], string> = {
  queued: "chip chip-queued",
  transcribing: "chip chip-active",
  done: "chip chip-done",
  failed: "chip chip-failed",
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// What a transcribing row says beyond its chip: that the file is over the
// free tier's hourly budget, and either when a rate-limit wait ends (or, once
// that time has passed, that it is resuming) or how many parts are done. A
// wait can run most of an hour, so it states the resume time rather than
// leaving the row looking stuck.
function ProgressLines({ progress }: { progress: QueueProgress }) {
  const { t, lang } = useI18n();
  const hasWait = Object.keys(progress.waits).length > 0;
  const now = useWallClock(hasWait);
  const wait = waitStatus(progress, now);
  let waitLine: string | undefined;
  if (wait?.kind === "waiting") {
    const time = new Intl.DateTimeFormat(lang === "ja" ? "ja-JP" : "en-US", { hour: "2-digit", minute: "2-digit" }).format(
      new Date(wait.resumeAt),
    );
    waitLine = t("progressRateLimitWait").replace("{time}", time);
  } else if (wait?.kind === "resuming") {
    waitLine = t("progressRateLimitResuming");
  }
  return (
    <>
      {progress.overBudget && (
        <div className="row-meta">
          {t("progressOverBudget")
            .replace("{minutes}", String(Math.round(progress.overBudget.audioSeconds / 60)))
            .replace("{budget}", String(Math.round(progress.overBudget.budgetSeconds / 60)))}
        </div>
      )}
      {waitLine ? (
        <div className="row-meta">{waitLine}</div>
      ) : (
        progress.total !== undefined &&
        progress.total > 1 && (
          <div className="row-meta">
            {t("progressParts").replace("{done}", String(progress.done)).replace("{total}", String(progress.total))}
          </div>
        )
      )}
    </>
  );
}

export function QueueRow({ item }: { item: QueueItem }) {
  const { t } = useI18n();
  const { retry, remove } = useQueue();
  const history = useOptionalHistory();
  const { audioExists, recheck } = useAudioPresence();
  const { openQueueReader } = useNav();
  const [exportError, setExportError] = useState<string>();
  const fileExists = audioExists(item.filePath);
  const newestHistory = newestHistoryRowFor(item.filePath, history?.items ?? []);
  const canRetry = item.status === "failed" && fileExists !== false &&
    (item.replaceId !== undefined || newestHistory?.status !== "success");

  // pickSavePath()/exportTranscript() can throw (a denied capability, a
  // closed dialog, an fs error) -- caught so a failure always surfaces
  // instead of becoming a silent unhandled rejection that looks like
  // "nothing happened."
  const handleExport = async () => {
    if (!item.result) return;
    try {
      const path = await pickSavePath(`${item.title ?? item.fileName}.txt`);
      if (!path) return;
      await exportTranscript(path, item.result.text);
      setExportError(undefined);
    } catch (err) {
      setExportError(errorMessage(err));
    }
  };

  // Both rethrow after reporting (not just catch-and-report) -- CopyMenu
  // awaits these itself to decide whether to flash its "copied" checkmark,
  // so a failure has to actually reject, not resolve silently.
  const handleCopy = async () => {
    if (!item.result) return;
    try {
      await copyToClipboard(item.result.text);
    } catch (err) {
      setExportError(errorMessage(err));
      throw err;
    }
  };

  const handleCopyWithNotes = async () => {
    if (!item.result) return;
    try {
      const notes = item.result.id === undefined ? [] : await listNotes(item.result.id);
      await copyToClipboard(formatWithNotes(item.result.text, notes, t("notesFooterHeading")));
    } catch (err) {
      setExportError(errorMessage(err));
      throw err;
    }
  };

  const handleReveal = async () => {
    try {
      await revealAudioFile(item.filePath);
      setExportError(undefined);
    } catch (err) {
      setExportError(errorMessage(err));
      recheck();
    }
  };

  const handleRetry = () => {
    if (item.replaceId !== undefined) retry(item.id);
    else retry(item.id, newestHistory?.status === "failed" ? newestHistory.id : undefined);
  };

  const statusLabel: Record<QueueItem["status"], string> = {
    queued: t("statusQueued"),
    transcribing: t("statusTranscribing"),
    done: t("statusDone"),
    failed: t("statusFailed"),
  };

  return (
    <div className={`row${item.status === "queued" ? " is-queued" : ""}`}>
      <div className="row-main">
        <div className="row-top">
          <span className="filename">{item.title ?? item.fileName}</span>
          <span className={CHIP_CLASS[item.status]}>{statusLabel[item.status]}</span>
        </div>
        {item.status === "transcribing" && item.progress && <ProgressLines progress={item.progress} />}
        {item.status === "failed" && item.error && <div className="row-meta fail-reason">{item.error}</div>}
        {item.status === "done" && item.result?.historyPending && (
          <div className="row-meta">{t("historyPending")}</div>
        )}
        {exportError && <div className="row-meta fail-reason">{exportError}</div>}
      </div>
      {item.status === "done" && item.result !== undefined && (
        <button type="button" className="row-action btn-link" onClick={() => openQueueReader(item.id)}>
          {t("view")}
        </button>
      )}
      {item.status === "done" && (
        <CopyMenu
          hasNotes={(item.noteCount ?? 0) > 0}
          onCopy={handleCopy}
          onCopyWithNotes={handleCopyWithNotes}
          copyLabel={t("copyTranscript")}
          copyWithNotesLabel={t("copyWithNotes")}
          copiedLabel={t("copied")}
        />
      )}
      {item.status === "done" && (
        <button
          type="button"
          className="row-action icon-btn"
          title={t("export")}
          aria-label={t("export")}
          onClick={() => void handleExport()}
        >
          <FiDownload aria-hidden="true" />
        </button>
      )}
      {canRetry && (
        <button type="button" className="row-action btn-link" onClick={handleRetry}>
          {t("retry")}
        </button>
      )}
      {fileExists === true && (
        <button type="button" className="row-action icon-btn" title={t(fileManagerLabelKey())}
          aria-label={t(fileManagerLabelKey())} onClick={() => void handleReveal()}>
          <FiFolder aria-hidden="true" />
        </button>
      )}
      {(item.status === "done" || item.status === "failed") && (
        <button
          type="button"
          className="row-action icon-btn"
          title={t("removeFromQueue")}
          aria-label={t("removeFromQueue")}
          onClick={() => remove(item.id)}
        >
          <FiTrash aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
