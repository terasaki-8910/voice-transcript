// The current wall-clock time, refreshed while `active`: on a short interval,
// and at once when the window regains focus or becomes visible. Timers stall
// while the computer sleeps, so the focus and visibility events are what
// bring a time-based label up to date right after waking.
import { useEffect, useState } from "react";

const TICK_MS = 15_000;

export function useWallClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const refresh = () => setNow(Date.now());
    refresh();
    const interval = setInterval(refresh, TICK_MS);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active]);
  return now;
}
