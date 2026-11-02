import { useI18n } from "../../i18n/I18nContext";
import { useRecording } from "./RecordingContext";
import { formatElapsed } from "./formatElapsed";
import { RecordingWaveform } from "./RecordingWaveform";

// Recording (SPEC.md > Microphone recording): visible regardless of which
// tab is active, since recording keeps running in the background if the
// user switches to History -- unlike the Sidebar's record button, this bar
// survives the sidebar auto-collapsing on a narrow window (sidebar.css
// hides .sidebar-primary-row below 640px; this bar lives in the always-
// visible content pane instead).
export function RecordingBar() {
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
