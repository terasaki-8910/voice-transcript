import { describe, expect, it, vi } from "vitest";
import { recordHistory, replaceTranscription } from "../src/db/history.js";
import type { Db } from "../src/db/client.js";

describe("history writes", () => {
  it("stores Whisper's detected language separately from the requested language", async () => {
    const values = vi.fn(() => ({ returning: async () => [{ id: 4 }] }));
    const db = { insert: () => ({ values }) } as unknown as Db;
    await expect(recordHistory(db, { sourceFileName: "a.wav", model: "m", language: "ja",
      formats: ["txt"], status: "success", result: { text: "hello", segments: [], language: "English" } })).resolves.toBe(4);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ language: "ja", detectedLanguage: "English" }));
  });

  it("promotes a failed row to success, moves its date, and deletes notes in one transaction", async () => {
    const startedAt = new Date("2026-11-18T10:00:00.000Z");
    const set = vi.fn(() => ({ where: async () => {} }));
    const deleteWhere = vi.fn(async () => {});
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ status: "failed" }] }) }) }),
      update: () => ({ set }), delete: () => ({ where: deleteWhere }),
    };
    const transaction = vi.fn(async (run: (inner: typeof tx) => Promise<void>) => run(tx));
    const db = { transaction } as unknown as Db;
    await replaceTranscription(db, 4, { model: "new", language: "en",
      result: { text: "new text", segments: [], language: "English" }, startedAt });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({ model: "new", language: "en", detectedLanguage: "English",
      status: "success", transcriptText: "new text", segments: [], startedAt });
    expect(deleteWhere).toHaveBeenCalledTimes(1);
  });

  it("keeps a successful row's original date while replacing it", async () => {
    const set = vi.fn(() => ({ where: async () => {} }));
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ status: "success" }] }) }) }),
      update: () => ({ set }), delete: () => ({ where: async () => {} }),
    };
    const db = { transaction: (run: (inner: typeof tx) => Promise<void>) => run(tx) } as unknown as Db;
    await replaceTranscription(db, 4, { model: "new", result: { text: "new text", segments: [] },
      startedAt: new Date("2026-11-18T10:00:00.000Z") });
    expect(set).toHaveBeenCalledWith({ model: "new", language: null, detectedLanguage: null,
      status: "success", transcriptText: "new text", segments: [] });
  });

  it("rejects an unknown id without updating or deleting anything", async () => {
    const update = vi.fn();
    const remove = vi.fn();
    const missingTx = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
      update,
      delete: remove,
    };
    const missingDb = { transaction: async (run: (inner: typeof missingTx) => Promise<void>) => run(missingTx) } as unknown as Db;
    await expect(replaceTranscription(missingDb, 99, { model: "m", result: { text: "x", segments: [] } }))
      .rejects.toThrow("Transcription 99 not found.");
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});
