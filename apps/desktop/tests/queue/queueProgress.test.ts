// Pins how the sidecar's PipelineEvents fold into a queue row's progress
// (src/features/queue/queueProgress.ts).
import { describe, it, expect } from "vitest";
import { applyProgressEvent, latestResume, waitStatus } from "../../src/features/queue/queueProgress";
import type { QueueProgress } from "../../src/features/queue/queueProgress";

describe("applyProgressEvent", () => {
  it("records the hourly-budget notice, the plan, and finished parts", () => {
    let p: QueueProgress | undefined;
    p = applyProgressEvent(p, { type: "over-hourly-budget", audioSeconds: 9000, budgetSeconds: 7200 });
    p = applyProgressEvent(p, { type: "chunks-planned", total: 5 });
    p = applyProgressEvent(p, { type: "chunk-done", chunk: 2, done: 1, total: 5 });
    expect(p).toEqual({ overBudget: { audioSeconds: 9000, budgetSeconds: 7200 }, total: 5, done: 1, waits: {} });
  });

  it("tracks each waiting chunk and drops it once that chunk finishes", () => {
    let p = applyProgressEvent(undefined, { type: "chunks-planned", total: 5 });
    p = applyProgressEvent(p, { type: "rate-limit-wait", chunk: 4, total: 5, waitSeconds: 990, resumeAt: "2026-10-12T10:16:30.000Z" });
    p = applyProgressEvent(p, { type: "rate-limit-wait", chunk: 5, total: 5, waitSeconds: 1000, resumeAt: "2026-10-12T10:16:40.000Z" });
    expect(latestResume(p)).toBe("2026-10-12T10:16:40.000Z");

    p = applyProgressEvent(p, { type: "chunk-done", chunk: 5, done: 4, total: 5 });
    expect(latestResume(p)).toBe("2026-10-12T10:16:30.000Z");
    p = applyProgressEvent(p, { type: "chunk-done", chunk: 4, done: 5, total: 5 });
    expect(latestResume(p)).toBeUndefined();
  });
});

describe("waitStatus", () => {
  const resumeAt = "2026-12-16T03:07:00.000Z";
  const waiting = applyProgressEvent(undefined, { type: "rate-limit-wait", chunk: 2, total: 3, waitSeconds: 2820, resumeAt });

  it("states when the wait ends while that time is still ahead", () => {
    expect(waitStatus(waiting, Date.parse(resumeAt) - 1)).toEqual({ kind: "waiting", resumeAt });
  });

  it("says the run is resuming once the resume time has passed and the part has not reported back", () => {
    expect(waitStatus(waiting, Date.parse(resumeAt))).toEqual({ kind: "resuming" });
    // The Mac slept through the resume time: still resuming, never a time in the past.
    expect(waitStatus(waiting, Date.parse(resumeAt) + 58 * 60_000)).toEqual({ kind: "resuming" });
  });

  it("has nothing to say when no part is waiting", () => {
    const done = applyProgressEvent(waiting, { type: "chunk-done", chunk: 2, done: 1, total: 3 });
    expect(waitStatus(done, Date.parse(resumeAt) + 1)).toBeUndefined();
  });

  it("goes back to a resume time when the retry is rate-limited again", () => {
    const later = "2026-12-16T03:40:00.000Z";
    const again = applyProgressEvent(waiting, { type: "rate-limit-wait", chunk: 2, total: 3, waitSeconds: 1980, resumeAt: later });
    expect(waitStatus(again, Date.parse(resumeAt) + 60_000)).toEqual({ kind: "waiting", resumeAt: later });
  });
});
