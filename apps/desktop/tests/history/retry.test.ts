import { describe, expect, it } from "vitest";
import { canRetryHistoryEntry, newestHistoryRowFor } from "../../src/features/history/retry";
import type { HistoryEntry } from "../../src/lib/tauri";
import type { QueueItem } from "../../src/features/queue/QueueContext";

function history(id: number, status: HistoryEntry["status"] = "failed", path = "/audio/a.wav"): HistoryEntry {
  return { id, sourceFileName: path, startedAt: new Date(id * 1000), model: "m", formats: ["txt"], status, noteCount: 0 };
}

describe("canRetryHistoryEntry", () => {
  it("requires a confirmed existing audio file", () => {
    const entry = history(1);
    expect(canRetryHistoryEntry(entry, true, [], [entry])).toBe(true);
    expect(canRetryHistoryEntry(entry, false, [], [entry])).toBe(false);
    expect(canRetryHistoryEntry(entry, undefined, [], [entry])).toBe(false);
  });

  it("blocks a path already queued or transcribing", () => {
    const entry = history(1);
    for (const status of ["queued", "transcribing"] as const) {
      const queued: QueueItem = { id: status, filePath: entry.sourceFileName, fileName: "a.wav", status };
      expect(canRetryHistoryEntry(entry, true, [queued], [entry])).toBe(false);
    }
  });

  it("allows only the newest failed row for one path", () => {
    const older = history(1);
    const newer = history(2);
    expect(canRetryHistoryEntry(older, true, [], [older, newer])).toBe(false);
    expect(canRetryHistoryEntry(newer, true, [], [older, newer])).toBe(true);
  });

  it("blocks a failed row older than a success row", () => {
    const failed = history(1);
    expect(canRetryHistoryEntry(failed, true, [], [failed, history(2, "success")])).toBe(false);
  });

  it("allows a failed row newer than an old success row", () => {
    const success = history(1, "success");
    const failed = history(2);
    expect(canRetryHistoryEntry(failed, true, [], [success, failed])).toBe(true);
  });

  it("breaks equal startedAt ties with the larger id", () => {
    const smaller = { ...history(1), startedAt: new Date(1000) };
    const larger = { ...history(2), startedAt: new Date(1000) };
    expect(newestHistoryRowFor(smaller.sourceFileName, [larger, smaller])).toBe(larger);
    expect(newestHistoryRowFor("/audio/missing.wav", [smaller, larger])).toBeUndefined();
  });
});
