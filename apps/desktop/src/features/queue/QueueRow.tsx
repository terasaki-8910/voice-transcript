// Queue item actions and status. Opening a transcript is handled by QueueView.
import { useState } from "react";
import { FiDownload, FiTrash } from "react-icons/fi";
import { useI18n } from "../../i18n/I18nContext";
import { useQueue } from "./QueueContext";
import type { QueueItem } from "./QueueContext";
import { latestResume } from "./queueProgress";
import type { QueueProgress } from "./queueProgress";
import { pickSavePath, exportTranscript, copyToClipboard, listNotes } from "../../lib/tauri";
import { CopyMenu } from "../notes/CopyMenu";
import { formatWithNotes } from "../notes/notesFormat";
import { useNav } from "../nav/NavContext";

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
// free tier's hourly budget, and either when a rate-limit wait ends or how
// many parts are done. A wait can run most of an hour, so it states the
// resume time rather than leaving the row looking stuck.
function ProgressLines({ progress }: { progress: QueueProgress }) {
  const { t, lang } = useI18n();
  const resumeAt = latestResume(progress);
  const time = resumeAt
    ? new Intl.DateTimeFormat(lang === "ja" ? "ja-JP" : "en-US", { hour: "2-digit", minute: "2-digit" }).format(
        new Date(resumeAt),
      )
    : undefined;
  return (
    <>
      {progress.overBudget && (
        <div className="row-meta">
          {t("progressOverBudget")
            .replace("{minutes}", String(Math.round(progress.overBudget.audioSeconds / 60)))
            .replace("{budget}", String(Math.round(progress.overBudget.budgetSeconds / 60)))}
        </div>
      )}
      {time ? (
        <div className="row-meta">{t("progressRateLimitWait").replace("{time}", time)}</div>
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
  const { openQueueReader } = useNav();
  const [exportError, setExportError] = useState<string>();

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
      {item.status === "failed" && (
        <button type="button" className="row-action btn-link" onClick={() => retry(item.id)}>
          {t("retry")}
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
