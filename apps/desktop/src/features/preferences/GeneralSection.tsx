// Settings > General. Just the one existing display preference for now --
// UI language and theme already have dedicated, more-discoverable controls
// in the sidebar footer (LanguageToggle/ThemeToggle); duplicating them here
// too would be exactly the "scattered redundant controls" ui.md warns
// against, not an improvement. The running version and "Check for updates"
// sit below, after a divider (features/updater/UpdatesSettings.tsx).
import { useI18n } from "../../i18n/I18nContext";
import { TRANSCRIPT_TEXT_SCALES, useDisplayPreferences } from "./DisplayPreferencesContext";
import { UpdatesSettings } from "../updater/UpdatesSettings";

export function GeneralSection() {
  const { t } = useI18n();
  const { breakAtPeriod, setBreakAtPeriod, transcriptTextScale, setTranscriptTextScale } = useDisplayPreferences();

  return (
    <div className="settings-section">
      <label className="modal-checkbox-row">
        <input type="checkbox" checked={breakAtPeriod} onChange={(e) => setBreakAtPeriod(e.target.checked)} />
        {t("breakAtPeriodLabel")}
      </label>
      <label htmlFor="transcript-text-size">
        {t("transcriptTextSizeLabel")}
        <span className="select-wrap">
          <select id="transcript-text-size" value={transcriptTextScale} onChange={(e) => setTranscriptTextScale(Number(e.target.value))}>
            {TRANSCRIPT_TEXT_SCALES.map((scale) => <option key={scale} value={scale}>{scale}%</option>)}
          </select>
        </span>
      </label>
      <hr className="modal-divider" />
      <UpdatesSettings />
    </div>
  );
}
