import type { HistoryEntry } from "../../lib/tauri";
import type { QueueItem } from "../queue/QueueContext";

export function newestHistoryRowFor(path: string, historyItems: HistoryEntry[]): HistoryEntry | undefined {
  return historyItems.reduce<HistoryEntry | undefined>((newest, item) => {
    if (item.sourceFileName !== path) return newest;
    if (!newest) return item;
    const timeDifference = item.startedAt.getTime() - newest.startedAt.getTime();
    return timeDifference > 0 || (timeDifference === 0 && item.id > newest.id) ? item : newest;
  }, undefined);
}

export function canRetryHistoryEntry(
  entry: HistoryEntry,
  exists: boolean | undefined,
  queueItems: QueueItem[],
  historyItems: HistoryEntry[],
): boolean {
  return entry.status === "failed" && exists === true &&
    !queueItems.some((item) => item.filePath === entry.sourceFileName &&
      (item.status === "queued" || item.status === "transcribing")) &&
    newestHistoryRowFor(entry.sourceFileName, historyItems)?.id === entry.id;
}
