// General display preference for the Preferences modal, localStorage-backed
// like theme -- not a secret, so it does not need to round-trip through the
// Tauri backend.
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";

const STORAGE_KEY = "voice-transcript-break-at-period";
const TRANSCRIPT_SCALE_STORAGE_KEY = "voice-transcript-transcript-text-scale";
export const TRANSCRIPT_TEXT_SCALES = [80, 90, 100, 110, 125, 150, 175, 200] as const;

interface DisplayPreferencesContextValue {
  breakAtPeriod: boolean;
  setBreakAtPeriod: (value: boolean) => void;
  transcriptTextScale: number;
  setTranscriptTextScale: (value: number) => void;
  increaseTranscriptText: () => void;
  decreaseTranscriptText: () => void;
  resetTranscriptText: () => void;
}

const DisplayPreferencesContext = createContext<DisplayPreferencesContextValue | null>(null);

function readStoredBreakAtPeriod(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(STORAGE_KEY) === "true";
}

function readStoredTranscriptTextScale(): number {
  if (typeof window === "undefined") return 100;
  const stored = Number(window.localStorage.getItem(TRANSCRIPT_SCALE_STORAGE_KEY));
  return TRANSCRIPT_TEXT_SCALES.some((scale) => scale === stored) ? stored : 100;
}

export function DisplayPreferencesProvider({ children }: { children: ReactNode }) {
  const [breakAtPeriod, setBreakAtPeriodState] = useState<boolean>(() => readStoredBreakAtPeriod());
  const [transcriptTextScale, setTranscriptTextScaleState] = useState(readStoredTranscriptTextScale);

  const setBreakAtPeriod = (next: boolean) => {
    setBreakAtPeriodState(next);
    window.localStorage.setItem(STORAGE_KEY, next ? "true" : "false");
  };

  const setTranscriptTextScale = useCallback((next: number) => {
    if (TRANSCRIPT_TEXT_SCALES.some((scale) => scale === next)) setTranscriptTextScaleState(next);
  }, []);
  const increaseTranscriptText = useCallback(() => {
    setTranscriptTextScaleState((current) => TRANSCRIPT_TEXT_SCALES[Math.min(TRANSCRIPT_TEXT_SCALES.indexOf(current as typeof TRANSCRIPT_TEXT_SCALES[number]) + 1, TRANSCRIPT_TEXT_SCALES.length - 1)]);
  }, []);
  const decreaseTranscriptText = useCallback(() => {
    setTranscriptTextScaleState((current) => TRANSCRIPT_TEXT_SCALES[Math.max(TRANSCRIPT_TEXT_SCALES.indexOf(current as typeof TRANSCRIPT_TEXT_SCALES[number]) - 1, 0)]);
  }, []);
  const resetTranscriptText = useCallback(() => setTranscriptTextScaleState(100), []);

  useEffect(() => {
    window.localStorage.setItem(TRANSCRIPT_SCALE_STORAGE_KEY, String(transcriptTextScale));
    document.documentElement.style.setProperty("--transcript-scale", String(transcriptTextScale / 100));
  }, [transcriptTextScale]);

  const value = useMemo(() => ({
    breakAtPeriod, setBreakAtPeriod, transcriptTextScale, setTranscriptTextScale,
    increaseTranscriptText, decreaseTranscriptText, resetTranscriptText,
  }), [breakAtPeriod, transcriptTextScale, setTranscriptTextScale, increaseTranscriptText, decreaseTranscriptText, resetTranscriptText]);

  return <DisplayPreferencesContext.Provider value={value}>{children}</DisplayPreferencesContext.Provider>;
}

export function useDisplayPreferences(): DisplayPreferencesContextValue {
  const ctx = useContext(DisplayPreferencesContext);
  if (!ctx) {
    throw new Error("useDisplayPreferences must be used within a DisplayPreferencesProvider");
  }
  return ctx;
}
