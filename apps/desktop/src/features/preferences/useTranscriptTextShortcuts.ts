import { useEffect } from "react";
import { isImeComposing } from "../../lib/ime";
import { useDisplayPreferences } from "./DisplayPreferencesContext";

export function useTranscriptTextShortcuts(): void {
  const { increaseTranscriptText, decreaseTranscriptText, resetTranscriptText } = useDisplayPreferences();

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || isImeComposing(e)) return;
      if (e.key === "+" || e.key === "=" || e.key === ";") {
        e.preventDefault();
        increaseTranscriptText();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        decreaseTranscriptText();
      } else if (e.key === "0") {
        e.preventDefault();
        resetTranscriptText();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [increaseTranscriptText, decreaseTranscriptText, resetTranscriptText]);
}
