import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { audioFilesExist } from "../../lib/tauri";
import { useHistory } from "../history/HistoryContext";
import { useQueue } from "../queue/QueueContext";

interface AudioPresenceContextValue {
  audioExists: (path: string) => boolean | undefined;
  recheck: () => void;
}

const AudioPresenceContext = createContext<AudioPresenceContextValue | null>(null);
const EMPTY_AUDIO_PRESENCE: AudioPresenceContextValue = { audioExists: () => undefined, recheck: () => {} };

export function AudioPresenceProvider({
  children,
  checkFn = audioFilesExist,
}: {
  children: ReactNode;
  checkFn?: (paths: string[]) => Promise<boolean[]>;
}) {
  const queue = useQueue();
  const history = useHistory();
  const [presence, setPresence] = useState<Map<string, boolean>>(new Map());
  const [revision, setRevision] = useState(0);
  const requestRef = useRef(0);
  const paths = useMemo(() => [...new Set([
    ...history.items.map((item) => item.sourceFileName),
    ...queue.items.map((item) => item.filePath),
  ])], [history.items, queue.items]);
  const pathsKey = paths.join("\u0000");
  const queueStatusKey = queue.items.map((item) => `${item.id}:${item.status}`).join("\u0000");

  const recheck = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    const request = ++requestRef.current;
    if (paths.length === 0) {
      setPresence(new Map());
      return;
    }
    void checkFn(paths).then((results) => {
      if (request !== requestRef.current) return;
      setPresence(new Map(paths.map((path, index) => [path, results[index]])));
    }).catch(() => {
      if (request === requestRef.current) setPresence(new Map());
    });
  }, [checkFn, pathsKey, history.items, queueStatusKey, history.trashedIds, revision]);

  useEffect(() => {
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [recheck]);

  const value = useMemo<AudioPresenceContextValue>(() => ({
    audioExists: (path) => presence.get(path),
    recheck,
  }), [presence, recheck]);
  return <AudioPresenceContext.Provider value={value}>{children}</AudioPresenceContext.Provider>;
}

export function useAudioPresence(): AudioPresenceContextValue {
  return useContext(AudioPresenceContext) ?? EMPTY_AUDIO_PRESENCE;
}
