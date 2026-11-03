// F17 (gui-queue) / F18 (gui-history). The content pane: matches
// design/reference-screen.html's <main class="queue"> (approved at the
// design gate). Renders whichever of Queue/History is active -- the History
// tab switches views immediately even with zero history entries (HistoryView
// renders its own empty state) -- it must never be blocked on data existing.
// activeTab lives in NavContext (F21) so the native menu's "Open history"
// item, and the sidebar's back/forward navigation (HistoryNavContext), can
// switch tabs from outside this component too.
//
// Sidebar redesign (2026-07-19): nav, "Add files", and the theme/language
// toggles all moved out to Sidebar.tsx -- this component is now pure content.
//
// Reading view (2026-11-02, SPEC.md > Reading view): an open transcript
// replaces the list here. The list stays mounted but hidden, so History's bulk
// selection survives; its scroll position is saved and restored explicitly.
import { useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n/I18nContext";
import { useQueue } from "./QueueContext";
import { QueueRow } from "./QueueRow";
import { useDragDrop } from "./useDragDrop";
import { HistoryView } from "../history/HistoryView";
import { useHistory } from "../history/HistoryContext";
import { useHistoryNav } from "../history/HistoryNavContext";
import { RecordingBar } from "../recording/RecordingBar";
import { TranscriptReader } from "../reader/TranscriptReader";
import { basename } from "../../lib/path";
import { languageLabel } from "../../lib/languageLabel";
import { useNav } from "../nav/NavContext";
import "./queue.css";

export function QueueView() {
  const { t } = useI18n();
  const { items, addFiles, retranscribe, setNoteCount: setQueueNoteCount, setTitle, setResultText } = useQueue();
  const { items: historyItems, setNoteCount: setHistoryNoteCount, setTranscriptText, rename } = useHistory();
  const { currentId, close } = useHistoryNav();
  const { isDragging } = useDragDrop(addFiles);
  const { activeTab, queueReaderId, closeQueueReader } = useNav();
  const queueItem = activeTab === "queue" ? items.find((item) => item.id === queueReaderId && item.result !== undefined) : undefined;
  const historyItem = activeTab === "history" ? historyItems.find((item) => item.id === currentId && item.transcriptText !== undefined) : undefined;
  const readerKey = historyItem ? `history-${historyItem.id}-${historyItem.revision ?? 0}` : queueItem ? `queue-${queueItem.id}-${queueItem.revision ?? 0}` : null;
  const activeReplacement = (id: number) => [...items].reverse().find((item) => item.replaceId === id && item.status !== "done");
  const retranscribeState = (id: number) => {
    const item = activeReplacement(id);
    return item && (item.status === "queued" || item.status === "transcribing" || item.status === "failed")
      ? { status: item.status, error: item.error, languageLabel: item.languageOverride?.language
        ? languageLabel(item.languageOverride.language, t) : t("languageAuto") } : undefined;
  };
  const listRef = useRef<HTMLElement>(null);
  const scrollTopRef = useRef(0);
  const previousReaderKeyRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (readerKey && !previousReaderKeyRef.current) scrollTopRef.current = listRef.current?.scrollTop ?? 0;
    if (!readerKey && previousReaderKeyRef.current && listRef.current) listRef.current.scrollTop = scrollTopRef.current;
    previousReaderKeyRef.current = readerKey;
  }, [readerKey]);

  return (
    <>
      <main ref={listRef} className="queue" aria-label={activeTab === "history" ? "Transcription history" : "Transcription queue"} hidden={readerKey !== null}>
        {!readerKey && <RecordingBar />}
        {activeTab === "history" ? (
          <HistoryView />
        ) : (
          <>
            <div className={`drop-zone${isDragging ? " is-dragging" : ""}`}>{t("dropHint")}</div>
            {items.length === 0 ? (
              <p style={{ fontSize: "var(--text-sm)", color: "var(--color-ink-muted)", textAlign: "center" }}>
                {t("emptyQueue")}
              </p>
            ) : (
              items.map((item) => <QueueRow key={item.id} item={item} />)
            )}
          </>
        )}
      </main>
      {historyItem && (
        <TranscriptReader
          key={readerKey}
          title={historyItem.title ?? basename(historyItem.sourceFileName)}
          meta={historyItem.startedAt.toLocaleString()}
          text={historyItem.transcriptText!}
          transcriptionId={historyItem.id}
          initialNoteCount={historyItem.noteCount}
          language={historyItem.language}
          detectedLanguage={historyItem.detectedLanguage}
          audioPath={historyItem.sourceFileName}
          retranscribe={retranscribeState(historyItem.id)}
          onRetranscribe={(language) => retranscribe({ filePath: historyItem.sourceFileName,
            fileName: historyItem.title ?? basename(historyItem.sourceFileName), replaceId: historyItem.id, language })}
          onClose={close}
          onRename={(title) => rename(historyItem.id, title)}
          onTextChange={(next) => { setTranscriptText(historyItem.id, next); setResultText(historyItem.id, next); }}
          onNoteCountChange={(count) => {
            setHistoryNoteCount(historyItem.id, count);
            for (const item of items) if (item.result?.id === historyItem.id) setQueueNoteCount(item.id, count);
          }}
        />
      )}
      {queueItem && (
        <TranscriptReader
          key={readerKey}
          title={queueItem.title ?? queueItem.fileName}
          text={queueItem.result!.text}
          transcriptionId={queueItem.result!.id}
          initialNoteCount={queueItem.noteCount ?? 0}
          language={queueItem.languageUsed}
          detectedLanguage={queueItem.result!.language}
          audioPath={queueItem.filePath}
          retranscribe={queueItem.result?.id === undefined ? undefined : retranscribeState(queueItem.result.id)}
          onRetranscribe={(language) => { if (queueItem.result?.id !== undefined) retranscribe({
            filePath: queueItem.filePath, fileName: queueItem.fileName, replaceId: queueItem.result.id, language,
          }); }}
          onClose={closeQueueReader}
          onRename={queueItem.result?.id === undefined ? undefined : async (title) => {
            const ok = await rename(queueItem.result!.id!, title);
            if (ok) setTitle(queueItem.id, title || undefined);
            return ok;
          }}
          onTextChange={(next) => { if (queueItem.result?.id !== undefined) { setTranscriptText(queueItem.result.id, next); setResultText(queueItem.result.id, next); } }}
          onNoteCountChange={(count) => {
            setQueueNoteCount(queueItem.id, count);
            if (queueItem.result?.id !== undefined) setHistoryNoteCount(queueItem.result.id, count);
          }}
        />
      )}
    </>
  );
}
