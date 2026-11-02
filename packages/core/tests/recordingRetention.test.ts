import { describe, expect, it } from "vitest";
import { selectExpiredRecordings } from "../src/db/history.js";

describe("selectExpiredRecordings", () => {
  const now = new Date("2026-11-02T00:00:00Z");
  const row = (sourceFileName: string, startedAt: string, status: "success" | "failed") =>
    ({ sourceFileName, startedAt: new Date(startedAt), status });

  it("expires a successful recording only after its newest attempt ages out", () => {
    expect(selectExpiredRecordings([
      row("old.wav", "2026-10-20T00:00:00Z", "success"),
      row("old.wav", "2026-10-21T00:00:00Z", "failed"),
      row("recent.wav", "2026-10-20T00:00:00Z", "success"),
      row("recent.wav", "2026-11-01T00:00:00Z", "failed"),
      row("failed.wav", "2026-10-01T00:00:00Z", "failed"),
    ], now, 7)).toEqual(["old.wav"]);
  });

  it("returns no path when there are no matching history rows", () => {
    expect(selectExpiredRecordings([], now, 7)).toEqual([]);
  });
});
