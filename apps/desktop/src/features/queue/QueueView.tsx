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
import { useI18n } from "../../i18n/I18nContext";
import { useQueue } from "./QueueContext";
import { QueueRow } from "./QueueRow";
import { useDragDrop } from "./useDragDrop";
import { HistoryView } from "../history/HistoryView";
import { useNav } from "../nav/NavContext";
import { useRecording } from "../recording/RecordingContext";
import { formatElapsed } from "../recording/formatElapsed";
import { RecordingWaveform } from "../recording/RecordingWaveform";
import "./queue.css";

// Recording (SPEC.md > Microphone recording): visible regardless of which
// tab is active, since recording keeps running in the background if the
// user switches to History -- unlike the Sidebar's record button, this bar
// survives the sidebar auto-collapsing on a narrow window (sidebar.css
// hides .sidebar-primary-row below 640px; this bar lives in the always-
// visible content pane instead).
function RecordingBar() {
  const { t } = useI18n();
  const recording = useRecording();
  if (recording.status === "idle") return null;

  return (
    <div className="recording-bar" role="status">
      <span className="recording-dot" aria-hidden="true" />
      <span>{t("recording")}</span>
      <span className="recording-elapsed">{formatElapsed(recording.elapsedSeconds)}</span>
      {recording.micUnavailable && <span className="recording-warning">{t("recordingMicUnavailable")}</span>}
      {recording.liveSilentSources.includes("microphone") && (
        <span className="recording-warning">{t("recordingLiveSilentMic")}</span>
      )}
      {recording.liveSilentSources.includes("system audio") && (
        <span className="recording-warning">
          {t("recordingLiveSilent").replace("{sources}", t("audioSourceSystem"))}
        </span>
      )}
      <RecordingWaveform />
      <button
        type="button"
        className="btn-link"
        disabled={recording.status === "stopping"}
        onClick={() => void recording.stop()}
      >
        {t("stopRecording")}
      </button>
    </div>
  );
}

export function QueueView() {
  const { t } = useI18n();
  const { items, addFiles } = useQueue();
  const { isDragging } = useDragDrop(addFiles);
  const { activeTab } = useNav();

  if (activeTab === "history") {
    return (
      <main className="queue" aria-label="Transcription history">
        <RecordingBar />
        <HistoryView />
      </main>
    );
  }

  return (
    <main className="queue" aria-label="Transcription queue">
      <RecordingBar />
      <div className={`drop-zone${isDragging ? " is-dragging" : ""}`}>{t("dropHint")}</div>
      {items.length === 0 ? (
        <p style={{ fontSize: "var(--text-sm)", color: "var(--color-ink-muted)", textAlign: "center" }}>
          {t("emptyQueue")}
        </p>
      ) : (
        items.map((item) => <QueueRow key={item.id} item={item} />)
      )}
    </main>
  );
}
