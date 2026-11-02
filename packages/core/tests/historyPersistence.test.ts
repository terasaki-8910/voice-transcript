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

  it("replaces the text and notes in one transaction, and rejects an unknown id", async () => {
    const set = vi.fn(() => ({ where: () => ({ returning: async () => [{ id: 4 }] }) }));
    const deleteWhere = vi.fn(async () => {});
    const tx = { update: () => ({ set }), delete: () => ({ where: deleteWhere }) };
    const transaction = vi.fn(async (run: (inner: typeof tx) => Promise<void>) => run(tx));
    const db = { transaction } as unknown as Db;
    await replaceTranscription(db, 4, { model: "new", language: "en",
      result: { text: "new text", segments: [], language: "English" } });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({ model: "new", language: "en", detectedLanguage: "English",
      transcriptText: "new text", segments: [] });
    expect(deleteWhere).toHaveBeenCalledTimes(1);

    const missingTx = { update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
      delete: () => ({ where: deleteWhere }) };
    const missingDb = { transaction: async (run: (inner: typeof missingTx) => Promise<void>) => run(missingTx) } as unknown as Db;
    await expect(replaceTranscription(missingDb, 99, { model: "m", result: { text: "x", segments: [] } })).rejects.toThrow(/99/);
    expect(deleteWhere).toHaveBeenCalledTimes(1);
  });
});
