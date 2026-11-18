// Pins handlePing/handleTranscribe/handleListHistory/handleGetHistory/
// handleDeleteHistoryEntry/main in src/sidecar.ts -- the Node sidecar the
// Tauri Rust shell spawns (F15 desktop-ipc, F18 gui-history). All IO is
// injected, same DI shape as packages/cli/tests/cli.test.ts.
import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DrizzleQueryError } from "drizzle-orm/errors";
import {
  handlePing,
  handleTestConnection,
  handleTranscribe,
  handleExpiredRecordings,
  handleListHistory,
  handleSearchHistory,
  handleGetHistory,
  handleDeleteHistoryEntry,
  handleUpdateHistoryTitle,
  handleListDictionary,
  handleAddDictionaryEntry,
  handleUpdateDictionaryEntry,
  handleDeleteDictionaryEntry,
  handleImportDictionary,
  handleListNotes,
  handleAddNote,
  handleUpdateNote,
  handleDeleteNote,
  handleDeleteTranscriptRange,
  handleRestoreTranscriptRange,
  handleTranscribeRange,
  parseDictionaryImport,
  errorMessage,
  main,
} from "../src/sidecar.js";
import type { SidecarDeps } from "../src/sidecar.js";
import { PROGRESS_EVENT_PREFIX } from "../src/config.js";
import type { AudioBackend, AudioChunk } from "../src/audio.js";
import type { Transcriber } from "../src/types.js";
import type { HistoryRecord, HistoryRecordInput } from "../src/db/history.js";
import type { DictionaryRecord } from "../src/db/dictionary.js";
import type { TranscriptNoteRecord } from "../src/db/notes.js";

const HELLO = { text: "hello world", segments: [{ start: 0, end: 2, text: "hello world" }] };

// handleListHistory/handleGetHistory/handleDeleteHistoryEntry fall back to
// createDb(), which reads DATABASE_URL straight from process.env (db/
// client.ts) rather than an injected value. A developer machine or CI
// runner with DATABASE_URL exported ambiently (e.g. a shared Postgres used
// by other projects) would otherwise leak into the "no DB configured" cases
// below and have them try a real network connection instead of taking the
// undefined-db branch. Stub it out for every test in this file and restore
// the ambient value afterwards.
afterEach(() => {
  vi.unstubAllEnvs();
});

function makeAudio(): AudioBackend {
  return {
    assertAvailable: vi.fn(async () => {}),
    probeDuration: vi.fn(async () => 120),
    normalize: vi.fn(async () => ({ path: "/tmp/n.wav", bytes: 1_000_000, duration: 120 })),
    detectSilences: vi.fn(async () => []),
    splitAt: vi.fn(async (_f: string, boundaries: number[]): Promise<AudioChunk[]> => {
      const cuts = [0, ...boundaries, 120];
      const chunks: AudioChunk[] = [];
      for (let i = 1; i < cuts.length; i++) {
        chunks.push({ path: `/tmp/c${i}.wav`, offset: cuts[i - 1], duration: cuts[i] - cuts[i - 1], bytes: 1000 });
      }
      return chunks;
    }),
    readBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
  };
}

// listDictionary defaults to [] here for the same reason recordHistory
// defaults to a mock: handleTranscribe now also fetches the dictionary on
// every call (fetchDictionarySafe), and without a stub it would fall
// through to a real createDb() + network call, same class of ambient-env
// leak the file-level DATABASE_URL comment above already warns about.
function makeDeps(overrides: Partial<SidecarDeps> = {}): { deps: SidecarDeps; recordHistory: ReturnType<typeof vi.fn>; transcriber: Transcriber } {
  const transcriber: Transcriber = { transcribe: vi.fn(async () => HELLO) };
  const recordHistory = vi.fn(async (_input: HistoryRecordInput, _opts: { dictionaryApplied: boolean }) => ({ id: 1, pending: false }));
  const deps: SidecarDeps = {
    env: { GROQ_API_KEY: "gsk_dummy_key_for_tests" },
    audio: makeAudio(),
    makeTranscriber: vi.fn((_key: string) => transcriber),
    recordHistory,
    listDictionary: vi.fn(async () => []),
    ...overrides,
  };
  return { deps, recordHistory, transcriber };
}

describe("ping", () => {
  it("resolves to pong", async () => {
    await expect(handlePing()).resolves.toBe("pong");
  });
});

// Settings > Connection's "Test connection" button (2026-09-30,
// user-requested).
describe("testConnection", () => {
  it("resolves connected: false with a clear message when DATABASE_URL is unset", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    await expect(handleTestConnection()).resolves.toEqual({
      connected: false,
      error: "DATABASE_URL is not set.",
    });
  });

  it("uses the injected dependency when provided, bypassing the real DB entirely", async () => {
    const testConnection = vi.fn(async () => ({ connected: true }));
    await expect(handleTestConnection({ testConnection })).resolves.toEqual({ connected: true });
    expect(testConnection).toHaveBeenCalledTimes(1);
  });

  it("surfaces a real connection failure's underlying message via the injected dependency", async () => {
    const testConnection = vi.fn(async () => ({
      connected: false,
      error: "connect ETIMEDOUT 100.122.25.26:5432",
    }));
    await expect(handleTestConnection({ testConnection })).resolves.toEqual({
      connected: false,
      error: "connect ETIMEDOUT 100.122.25.26:5432",
    });
  });
});

describe("transcribe", () => {
  it("replaces a row without recording another or parking pending history", async () => {
    const replace = vi.fn(async () => {});
    const transcriber: Transcriber = { transcribe: vi.fn(async () => ({ ...HELLO, language: "English" })) };
    const { deps, recordHistory } = makeDeps({ replaceTranscription: replace, makeTranscriber: () => transcriber });
    const result = await handleTranscribe({ filePath: "input.m4a", model: "m", format: "txt", replaceId: 9, language: "en" }, deps);
    expect(result).toMatchObject({ id: 9, language: "English" });
    expect(result.historyPending).toBeUndefined();
    expect(replace).toHaveBeenCalledWith(9, expect.objectContaining({
      language: "en", result: expect.objectContaining({ language: "English" }), startedAt: expect.any(Date),
    }));
    expect(recordHistory).not.toHaveBeenCalled();
  });

  it("keeps the row untouched and writes no failed row on pipeline or replacement failure", async () => {
    const replace = vi.fn(async () => { throw new Error("write failed"); });
    const { deps, recordHistory } = makeDeps({ replaceTranscription: replace });
    await expect(handleTranscribe({ filePath: "a", model: "m", format: "txt", replaceId: 9 }, deps)).rejects.toThrow("write failed");
    expect(recordHistory).not.toHaveBeenCalled();
    const failing: Transcriber = { transcribe: vi.fn(async () => { throw new Error("pipeline failed"); }) };
    const pipeline = makeDeps({ replaceTranscription: replace, makeTranscriber: () => failing });
    await expect(handleTranscribe({ filePath: "a", model: "m", format: "txt", replaceId: 9 }, pipeline.deps)).rejects.toThrow("pipeline failed");
    expect(replace).toHaveBeenCalledTimes(1);
    expect(pipeline.recordHistory).not.toHaveBeenCalled();
  });

  // v0.7.0 regression: the Rust shell sends "replaceId": null for every
  // ordinary run, which was taken as a redo of row null.
  it("treats a null replaceId as a new transcription, not a redo", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    const replace = vi.fn(async () => {});
    const { deps, recordHistory } = makeDeps({ replaceTranscription: replace });
    const result = await handleTranscribe({ filePath: "a", model: "m", format: "txt", replaceId: null }, deps);
    expect(result.id).toBe(1);
    expect(recordHistory).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    const failing: Transcriber = { transcribe: vi.fn(async () => { throw new Error("pipeline failed"); }) };
    const failed = makeDeps({ makeTranscriber: () => failing });
    await expect(handleTranscribe({ filePath: "a", model: "m", format: "txt", replaceId: null }, failed.deps)).rejects.toThrow("pipeline failed");
    expect(failed.recordHistory).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }), expect.anything());
  });

  it("rejects a redo without a database before audio is touched", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    const { deps } = makeDeps();
    await expect(handleTranscribe({ filePath: "a", model: "m", format: "txt", replaceId: 9 }, deps)).rejects.toThrow(/DATABASE_URL/);
    expect(deps.audio?.assertAvailable).not.toHaveBeenCalled();
  });

  it("returns only paths selected by the injected expiry query", async () => {
    const query = vi.fn(async () => ["old.wav"]);
    await expect(handleExpiredRecordings({ paths: ["old.wav", "new.wav"], olderThanDays: 7 },
      { expiredRecordings: query })).resolves.toEqual(["old.wav"]);
    expect(query).toHaveBeenCalledWith(["old.wav", "new.wav"], 7);
  });
  it("writes each pipeline event to stderr as one prefixed JSON line for the Rust shell", async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const { deps } = makeDeps();
      await handleTranscribe({ filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt" }, deps);
    } finally {
      spy.mockRestore();
    }
    const events = written
      .filter((line) => line.startsWith(PROGRESS_EVENT_PREFIX))
      .map((line) => JSON.parse(line.slice(PROGRESS_EVENT_PREFIX.length)) as { type: string });
    expect(events.map((e) => e.type)).toEqual(["chunks-planned", "chunk-done"]);
    expect(written.every((line) => line.endsWith("\n"))).toBe(true);
  });

  it("passes trimSilence through to the pipeline, and omitting it means off", async () => {
    const trimAudio = (): AudioBackend => ({
      ...makeAudio(),
      detectSilenceIntervals: vi.fn(async () => [{ start: 20, end: 60 }]),
      keepIntervals: vi.fn(async () => ({ path: "/tmp/t.flac", bytes: 1000, duration: 81 })),
    });
    const on = trimAudio();
    await handleTranscribe(
      { filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt", trimSilence: true },
      makeDeps({ audio: on }).deps,
    );
    expect(on.detectSilenceIntervals).toHaveBeenCalledTimes(1);
    expect(on.keepIntervals).toHaveBeenCalledTimes(1);

    const off = trimAudio();
    await handleTranscribe(
      { filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt" },
      makeDeps({ audio: off }).deps,
    );
    expect(off.detectSilenceIntervals).not.toHaveBeenCalled();
    expect(off.keepIntervals).not.toHaveBeenCalled();
  });

  it("returns the rendered transcript and records success history", async () => {
    const { deps, recordHistory } = makeDeps();
    const result = await handleTranscribe(
      { filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt" },
      deps,
    );
    expect(result.text).toBe("hello world");
    expect(result.rendered).toContain("hello world");
    // The transcriptions.id recordHistory returns -- transcript notes
    // anchor to this, so the GUI needs it back on the response itself, not
    // only from a later listHistory() call.
    expect(result.id).toBe(1);
    expect(recordHistory).toHaveBeenCalledWith(
      expect.objectContaining({ sourceFileName: "input.m4a", status: "success", startedAt: expect.any(Date) }),
      { dictionaryApplied: true },
    );
  });

  it("omits id when recordHistory records nothing (no DB configured)", async () => {
    const { deps } = makeDeps({ recordHistory: vi.fn(async () => ({ pending: false })) });
    const result = await handleTranscribe(
      { filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt" },
      deps,
    );
    expect(result.id).toBeUndefined();
  });

  it("throws when GROQ_API_KEY is missing, without calling the transcriber", async () => {
    const { deps, transcriber } = makeDeps({ env: {} });
    await expect(
      handleTranscribe({ filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt" }, deps),
    ).rejects.toThrow(/GROQ_API_KEY/);
    expect(transcriber.transcribe).not.toHaveBeenCalled();
  });

  it("applies the custom dictionary to the result before rendering/recording history", async () => {
    const listDictionary = vi.fn(async () => [makeDictionaryRecord({ word: "hello", replacement: "HI" })]);
    const { deps, recordHistory } = makeDeps({ listDictionary });
    const result = await handleTranscribe(
      { filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt" },
      deps,
    );
    expect(result.text).toBe("HI world");
    expect(result.rendered).toContain("HI world");
    expect(recordHistory).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ text: "HI world" }) }),
      { dictionaryApplied: true },
    );
  });

  it("records failure history and rethrows when the pipeline fails", async () => {
    const failingTranscriber: Transcriber = {
      transcribe: vi.fn(async () => {
        throw new Error("upstream boom");
      }),
    };
    const { deps, recordHistory } = makeDeps({ makeTranscriber: vi.fn(() => failingTranscriber) });
    await expect(
      handleTranscribe({ filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt" }, deps),
    ).rejects.toThrow("upstream boom");
    expect(recordHistory).toHaveBeenCalledWith(
      expect.objectContaining({ sourceFileName: "input.m4a", status: "failed" }),
      expect.anything(),
    );
  });
});

function makeRecord(overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id: 1,
    sourceFileName: "/audio/a.m4a",
    startedAt: new Date("2026-07-13T00:00:00Z"),
    model: "whisper-large-v3-turbo",
    language: null,
    detectedLanguage: null,
    formats: ["txt"],
    status: "success",
    transcriptText: "hello world",
    segments: null,
    title: null,
    noteCount: 0,
    ...overrides,
  };
}

describe("H6 - deferred history writes", () => {
  const args = { filePath: "input.m4a", model: "whisper-large-v3-turbo", format: "txt" as const };

  it("returns historyPending: true when the write was deferred", async () => {
    const { deps } = makeDeps({ recordHistory: vi.fn(async () => ({ pending: true })) });
    const result = await handleTranscribe(args, deps);
    expect(result.historyPending).toBe(true);
    expect(result.id).toBeUndefined();
  });

  it("omits historyPending when the record was written", async () => {
    const { deps } = makeDeps();
    expect("historyPending" in (await handleTranscribe(args, deps))).toBe(false);
  });

  it("writes a pending file through the default writer when the history write throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-sidecar-pending-"));
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@127.0.0.1:1/none");
    try {
      const { deps } = makeDeps({
        env: { GROQ_API_KEY: "gsk_dummy_key_for_tests", VOICE_TRANSCRIPT_PENDING_DIR: dir, MIGRATIONS_DIR: "/nonexistent" },
      });
      delete deps.recordHistory;
      const result = await handleTranscribe(args, deps);
      expect(result.historyPending).toBe(true);
      const files = await readdir(dir);
      expect(files).toHaveLength(1);
      const body = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
      expect(body.input.result.text).toBe("hello world");
      expect(body.dictionaryApplied).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("flushes the outbox before listing", async () => {
    const order: string[] = [];
    const flushPending = vi.fn(async () => void order.push("flush"));
    const listHistory = vi.fn(async () => (order.push("list"), []));
    await handleListHistory({ flushPending, listHistory });
    expect(order).toEqual(["flush", "list"]);
  });

  it("still lists when the flush throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const record = makeRecord();
    const flushPending = vi.fn(async () => {
      throw new Error("flush boom");
    });
    await expect(handleListHistory({ flushPending, listHistory: vi.fn(async () => [record]) })).resolves.toEqual([record]);
  });
});

describe("listHistory", () => {
  it("returns the injected list", async () => {
    const record = makeRecord();
    const listHistory = vi.fn(async () => [record]);
    const result = await handleListHistory({ listHistory });
    expect(result).toEqual([record]);
  });

  it("returns [] (not an error) when there is no DB configured and no injection", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    await expect(handleListHistory({})).resolves.toEqual([]);
  });
});

describe("searchHistory", () => {
  it("splits the query on whitespace and passes the terms through", async () => {
    const searchHistory = vi.fn(async () => []);
    await handleSearchHistory({ query: "  2GOMCP  TogoMCP " }, { searchHistory });
    expect(searchHistory).toHaveBeenCalledWith(["2GOMCP", "TogoMCP"]);
  });

  it("returns the injected results", async () => {
    const result = { id: 1, sourceFileName: "a.m4a", startedAt: new Date(), transcriptText: "hi", title: null, matchedNotes: [] };
    const searchHistory = vi.fn(async () => [result]);
    await expect(handleSearchHistory({ query: "hi" }, { searchHistory })).resolves.toEqual([result]);
  });

  it("returns [] without calling searchHistory for an empty or whitespace-only query", async () => {
    const searchHistory = vi.fn(async () => []);
    await expect(handleSearchHistory({ query: "" }, { searchHistory })).resolves.toEqual([]);
    await expect(handleSearchHistory({ query: "   " }, { searchHistory })).resolves.toEqual([]);
    expect(searchHistory).not.toHaveBeenCalled();
  });

  it("returns [] (not an error) when there is no DB configured and no injection", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    await expect(handleSearchHistory({ query: "hi" }, {})).resolves.toEqual([]);
  });
});

// Renaming (2026-09-30, user-requested).
describe("updateHistoryTitle", () => {
  it("sets a custom title and returns the updated id/title pair", async () => {
    const updateHistoryTitle = vi.fn(async (id: number, title: string | null) => ({ id, title }));
    await expect(
      handleUpdateHistoryTitle({ id: 1, title: "Team standup" }, { updateHistoryTitle }),
    ).resolves.toEqual({ id: 1, title: "Team standup" });
    expect(updateHistoryTitle).toHaveBeenCalledWith(1, "Team standup");
  });

  it("trims the title before saving", async () => {
    const updateHistoryTitle = vi.fn(async (id: number, title: string | null) => ({ id, title }));
    await handleUpdateHistoryTitle({ id: 1, title: "  Team standup  " }, { updateHistoryTitle });
    expect(updateHistoryTitle).toHaveBeenCalledWith(1, "Team standup");
  });

  it("normalizes an empty or whitespace-only title to null -- clearing back to the default filename display", async () => {
    const updateHistoryTitle = vi.fn(async (id: number, title: string | null) => ({ id, title }));
    await handleUpdateHistoryTitle({ id: 1, title: "   " }, { updateHistoryTitle });
    expect(updateHistoryTitle).toHaveBeenCalledWith(1, null);
  });

  it("throws a clear error when the id doesn't exist", async () => {
    const updateHistoryTitle = vi.fn(async () => undefined);
    await expect(
      handleUpdateHistoryTitle({ id: 999, title: "x" }, { updateHistoryTitle }),
    ).rejects.toThrow(/999/);
  });

  it("throws a clear error when there is no DB configured and no injection", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    await expect(handleUpdateHistoryTitle({ id: 1, title: "x" }, {})).rejects.toThrow(/DATABASE_URL/);
  });
});

describe("getHistory", () => {
  it("returns the record when found", async () => {
    const record = makeRecord({ id: 7 });
    const getHistory = vi.fn(async (id: number) => (id === 7 ? record : undefined));
    await expect(handleGetHistory({ id: 7 }, { getHistory })).resolves.toEqual(record);
  });

  it("throws when the id doesn't exist", async () => {
    const getHistory = vi.fn(async () => undefined);
    await expect(handleGetHistory({ id: 99 }, { getHistory })).rejects.toThrow(/99/);
  });
});

describe("deleteHistoryEntry", () => {
  it("deletes and returns the sourceFileName so the caller can trash the audio", async () => {
    const record = makeRecord({ id: 3, sourceFileName: "/audio/c.m4a" });
    const getHistory = vi.fn(async () => record);
    const deleteHistoryEntry = vi.fn(async () => {});
    const result = await handleDeleteHistoryEntry({ id: 3 }, { getHistory, deleteHistoryEntry });
    expect(result).toEqual({ sourceFileName: "/audio/c.m4a" });
    expect(deleteHistoryEntry).toHaveBeenCalledWith(3);
  });

  it("throws instead of deleting when the id doesn't exist", async () => {
    const getHistory = vi.fn(async () => undefined);
    const deleteHistoryEntry = vi.fn(async () => {});
    await expect(handleDeleteHistoryEntry({ id: 99 }, { getHistory, deleteHistoryEntry })).rejects.toThrow(/99/);
    expect(deleteHistoryEntry).not.toHaveBeenCalled();
  });
});

function makeDictionaryRecord(overrides: Partial<DictionaryRecord> = {}): DictionaryRecord {
  return {
    id: 1,
    word: "スパークル",
    replacement: "SPARQL",
    createdAt: new Date("2026-07-13T00:00:00Z"),
    updatedAt: new Date("2026-07-13T00:00:00Z"),
    ...overrides,
  };
}

describe("listDictionary", () => {
  it("returns the injected list", async () => {
    const record = makeDictionaryRecord();
    const listDictionary = vi.fn(async () => [record]);
    await expect(handleListDictionary({ listDictionary })).resolves.toEqual([record]);
  });

  it("returns [] (not an error) when there is no DB configured and no injection", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    await expect(handleListDictionary({})).resolves.toEqual([]);
  });
});

describe("addDictionaryEntry", () => {
  it("adds and returns the new record", async () => {
    const record = makeDictionaryRecord({ id: 5, word: "cloud.md", replacement: "CLAUDE.md" });
    const addDictionaryEntry = vi.fn(async () => record);
    const result = await handleAddDictionaryEntry(
      { word: "cloud.md", replacement: "CLAUDE.md" },
      { addDictionaryEntry },
    );
    expect(result).toEqual(record);
    expect(addDictionaryEntry).toHaveBeenCalledWith({ word: "cloud.md", replacement: "CLAUDE.md" });
  });
});

describe("updateDictionaryEntry", () => {
  it("updates and returns the record", async () => {
    const record = makeDictionaryRecord({ id: 2, replacement: "updated" });
    const updateDictionaryEntry = vi.fn(async () => record);
    const result = await handleUpdateDictionaryEntry(
      { id: 2, word: "スパークル", replacement: "updated" },
      { updateDictionaryEntry },
    );
    expect(result).toEqual(record);
    expect(updateDictionaryEntry).toHaveBeenCalledWith(2, { word: "スパークル", replacement: "updated" });
  });

  it("throws when the id doesn't exist", async () => {
    const updateDictionaryEntry = vi.fn(async () => undefined);
    await expect(
      handleUpdateDictionaryEntry({ id: 99, word: "x", replacement: "y" }, { updateDictionaryEntry }),
    ).rejects.toThrow(/99/);
  });
});

describe("deleteDictionaryEntry", () => {
  it("deletes and returns the id", async () => {
    const deleteDictionaryEntry = vi.fn(async () => {});
    await expect(handleDeleteDictionaryEntry({ id: 4 }, { deleteDictionaryEntry })).resolves.toEqual({ id: 4 });
    expect(deleteDictionaryEntry).toHaveBeenCalledWith(4);
  });
});

function makeNoteRecord(overrides: Partial<TranscriptNoteRecord> = {}): TranscriptNoteRecord {
  return {
    id: 1,
    transcriptionId: 10,
    startOffset: 4,
    endOffset: 11,
    quotedText: "2GOMCP",
    note: "正しくはTogoMCP",
    createdAt: new Date("2026-09-25T00:00:00Z"),
    updatedAt: new Date("2026-09-25T00:00:00Z"),
    ...overrides,
  };
}

describe("listNotes", () => {
  it("returns the injected list for the given transcription", async () => {
    const record = makeNoteRecord();
    const listNotes = vi.fn(async () => [record]);
    await expect(handleListNotes({ transcriptionId: 10 }, { listNotes })).resolves.toEqual([record]);
    expect(listNotes).toHaveBeenCalledWith(10);
  });

  it("returns [] (not an error) when there is no DB configured and no injection", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    await expect(handleListNotes({ transcriptionId: 10 }, {})).resolves.toEqual([]);
  });
});

describe("addNote", () => {
  it("adds and returns the new record", async () => {
    const record = makeNoteRecord();
    const addNote = vi.fn(async () => record);
    const args = { transcriptionId: 10, startOffset: 4, endOffset: 11, quotedText: "2GOMCP", note: "正しくはTogoMCP" };
    await expect(handleAddNote(args, { addNote })).resolves.toEqual(record);
    expect(addNote).toHaveBeenCalledWith(args);
  });

  it("rejects a range where end does not come after start", async () => {
    const addNote = vi.fn(async () => makeNoteRecord());
    await expect(
      handleAddNote({ transcriptionId: 10, startOffset: 5, endOffset: 5, quotedText: "x", note: "y" }, { addNote }),
    ).rejects.toThrow(/range/i);
    expect(addNote).not.toHaveBeenCalled();
  });

  it("rejects a negative start offset", async () => {
    const addNote = vi.fn(async () => makeNoteRecord());
    await expect(
      handleAddNote({ transcriptionId: 10, startOffset: -1, endOffset: 3, quotedText: "x", note: "y" }, { addNote }),
    ).rejects.toThrow(/range/i);
    expect(addNote).not.toHaveBeenCalled();
  });
});

describe("updateNote", () => {
  it("updates and returns the record -- the anchor (offsets/quotedText) is untouched", async () => {
    const record = makeNoteRecord({ note: "updated note" });
    const updateNote = vi.fn(async () => record);
    await expect(handleUpdateNote({ id: 1, note: "updated note" }, { updateNote })).resolves.toEqual(record);
    expect(updateNote).toHaveBeenCalledWith(1, "updated note");
  });

  it("throws when the id doesn't exist", async () => {
    const updateNote = vi.fn(async () => undefined);
    await expect(handleUpdateNote({ id: 99, note: "x" }, { updateNote })).rejects.toThrow(/99/);
  });
});

describe("deleteNote", () => {
  it("deletes and returns the id", async () => {
    const deleteNote = vi.fn(async () => {});
    await expect(handleDeleteNote({ id: 7 }, { deleteNote })).resolves.toEqual({ id: 7 });
    expect(deleteNote).toHaveBeenCalledWith(7);
  });
});

describe("parseDictionaryImport", () => {
  it("parses an Amical export, mapping replacement_word and skipping non-replacement entries", () => {
    const json = JSON.stringify({
      source_device: "windows",
      count: 2,
      entries: [
        { word: "スパークル", replacement_word: "SPARQL", is_replacement: 1 },
        { word: "vocab-hint-only", replacement_word: "", is_replacement: 0 },
      ],
    });
    expect(parseDictionaryImport(json)).toEqual({
      entries: [{ word: "スパークル", replacement: "SPARQL" }],
      skipped: 1,
    });
  });

  it("parses the plain [{ word, replacement }] shape", () => {
    const json = JSON.stringify([{ word: "a", replacement: "b" }]);
    expect(parseDictionaryImport(json)).toEqual({ entries: [{ word: "a", replacement: "b" }], skipped: 0 });
  });

  it("throws on an unrecognized shape", () => {
    expect(() => parseDictionaryImport(JSON.stringify({ nope: true }))).toThrow(/unrecognized/i);
  });

  // tauri-capability-reviewer finding (defense-in-depth): Node's own
  // SyntaxError for invalid JSON embeds a snippet of the offending input
  // (e.g. `Unexpected token 'g', "gsk_123"... is not valid JSON`), which
  // this app's Rust side would otherwise surface verbatim to the webview.
  // A clean, fixed message must never leak any part of the input.
  it("throws a clean, fixed message on invalid JSON -- never the raw input", () => {
    expect(() => parseDictionaryImport("gsk_not_actually_json_1234567890")).toThrow(
      "Not a valid dictionary JSON file.",
    );
    try {
      parseDictionaryImport("gsk_not_actually_json_1234567890");
    } catch (err) {
      expect(String(err)).not.toContain("gsk_");
    }
  });
});

describe("importDictionary", () => {
  it("parses and imports, folding any skipped-by-parse count into the result", async () => {
    const importDictionary = vi.fn(async () => ({ inserted: 1, updated: 0, skipped: 0 }));
    const json = JSON.stringify({
      entries: [
        { word: "a", replacement_word: "b", is_replacement: 1 },
        { word: "hint", replacement_word: "", is_replacement: 0 },
      ],
    });
    const result = await handleImportDictionary({ json }, { importDictionary });
    expect(importDictionary).toHaveBeenCalledWith([{ word: "a", replacement: "b" }]);
    expect(result).toEqual({ inserted: 1, updated: 0, skipped: 1 });
  });
});

describe("main (argv protocol)", () => {
  it("writes { ok: true, data: 'pong' } for the ping command", async () => {
    const chunks: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    await main(["node", "sidecar.js", "ping"]);
    write.mockRestore();
    expect(JSON.parse(chunks.join(""))).toEqual({ ok: true, data: "pong" });
  });

  it("writes { ok: true, data: { connected: false, error } } for the test-connection command with no DB configured", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    const chunks: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    await main(["node", "sidecar.js", "test-connection"]);
    write.mockRestore();
    expect(JSON.parse(chunks.join(""))).toEqual({
      ok: true,
      data: { connected: false, error: "DATABASE_URL is not set." },
    });
  });

  it("writes { ok: false, error } instead of throwing for an unknown command", async () => {
    const chunks: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    await main(["node", "sidecar.js", "not-a-real-command"]);
    write.mockRestore();
    const parsed = JSON.parse(chunks.join(""));
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/unknown sidecar command/i);
  });
});

describe("errorMessage", () => {
  it("reports the driver's reason, not the SQL, for a failed drizzle query", () => {
    const cause = new Error("Connection terminated due to connection timeout");
    const err = new DrizzleQueryError('select "transcriptions"."id" from "transcriptions" limit $1', [50], cause);
    expect(errorMessage(err)).toBe("Connection terminated due to connection timeout");
  });

  it("falls back to the wrapper's own message when drizzle kept no cause", () => {
    expect(errorMessage(new DrizzleQueryError("select 1", []))).toMatch(/^Failed query: select 1/);
  });

  it("passes other errors and non-errors through unchanged", () => {
    expect(errorMessage(new Error("GROQ_API_KEY environment variable is not set."))).toBe(
      "GROQ_API_KEY environment variable is not set.",
    );
    expect(errorMessage("plain string")).toBe("plain string");
  });
});


describe("transcript edit sidecar handlers", () => {
  it("passes delete and restore requests through injected writers", async () => {
    const undo = { start: 1, removedText: "b", resultLength: 2, notes: [], segments: [] };
    const deleted = { transcriptText: "ac", notes: [], undo };
    const restored = { transcriptText: "abc", notes: [] };
    const deleteTranscriptRange = vi.fn(async () => deleted);
    const restoreTranscriptRange = vi.fn(async () => restored);
    const request = { id: 7, startOffset: 1, endOffset: 2, expectedLength: 3, head: "b", tail: "b" };
    await expect(handleDeleteTranscriptRange(request, { deleteTranscriptRange })).resolves.toEqual(deleted);
    await expect(handleRestoreTranscriptRange({ id: 7, undo }, { restoreTranscriptRange })).resolves.toEqual(restored);
    expect(deleteTranscriptRange).toHaveBeenCalledWith(request);
    expect(restoreTranscriptRange).toHaveBeenCalledWith({ id: 7, undo });
  });

  it("requires a database when no writer was injected", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await expect(handleDeleteTranscriptRange({ id: 1, startOffset: 0, endOffset: 1, expectedLength: 1, head: "x", tail: "x" })).rejects.toThrow("DATABASE_URL not set");
    await expect(handleRestoreTranscriptRange({ id: 1, undo: { start: 0, removedText: "x", resultLength: 0, notes: [], segments: [] } })).rejects.toThrow("DATABASE_URL not set");
  });
});

describe("transcribe-range", () => {
  const request = { id: 7, startOffset: 2, endOffset: 4, expectedLength: 6,
    head: "cd", tail: "cd", model: "whisper-large-v3", language: "en" };

  it("requires the key and database before looking up a row or calling audio", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const getHistory = vi.fn();
    const audio = makeAudio();
    await expect(handleTranscribeRange(request, { env: {}, getHistory, audio })).rejects.toThrow(/GROQ_API_KEY/);
    await expect(handleTranscribeRange(request, { env: { GROQ_API_KEY: "dummy" }, getHistory, audio })).rejects.toThrow(/DATABASE_URL/);
    expect(getHistory).not.toHaveBeenCalled();
    expect(audio.assertAvailable).not.toHaveBeenCalled();
  });

  it("cuts, shifts segments, applies dictionary, and removes the cut even when the locked write rejects stale text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-range-test-"));
    const source = join(dir, "source.flac");
    const cut = join(dir, "cut.flac");
    await import("node:fs/promises").then(({ writeFile }) => writeFile(source, "source"));
    const audio: AudioBackend = {
      ...makeAudio(),
      extractRange: vi.fn(async () => {
        await import("node:fs/promises").then(({ writeFile }) => writeFile(cut, "cut"));
        return cut;
      }),
      normalize: vi.fn(async () => ({ path: cut, bytes: 100, duration: 1 })),
      splitAt: vi.fn(async () => [{ path: cut, offset: 0, duration: 1, bytes: 100 }]),
      cleanup: vi.fn(async () => { await rm(cut, { force: true }); }),
    };
    const row = makeRecord({ id: 7, sourceFileName: source, transcriptText: "abcdef",
      segments: [{ start: 10, end: 11, text: "ab" }, { start: 11, end: 12, text: "cd" }, { start: 12, end: 13, text: "ef" }] });
    const replaceTranscriptRange = vi.fn(async (input) => ({ transcriptText: input.replacement,
      notes: [], undo: { deletion: { start: 2, removedText: "cd", resultLength: 4, notes: [], segments: [] },
        insertedLength: 6, insertedSegmentCount: 1, firstSegmentIndex: 1, resultLength: 10 },
      replaced: { start: 2, end: 4, insertedLength: 6 } }));
    const deps: SidecarDeps = { env: { GROQ_API_KEY: "dummy" }, audio,
      getHistory: vi.fn(async () => row), replaceTranscriptRange,
      listDictionary: vi.fn(async () => [makeDictionaryRecord({ word: "スパークル", replacement: "SPARQL" })]),
      makeTranscriber: vi.fn(() => ({ transcribe: vi.fn(async () => ({ text: "スパークル",
        segments: [{ start: 0.1, end: 0.8, text: "スパークル" }] })) })) };
    try {
      await expect(handleTranscribeRange(request, deps)).resolves.toMatchObject({ transcriptText: "SPARQL" });
      expect(replaceTranscriptRange).toHaveBeenCalledWith(expect.objectContaining({ replacement: "SPARQL",
        textStart: 2, textEnd: 4, firstSegmentIndex: 1,
        // The cut starts RANGE_PAD_SEC before the segment at 11, so times
        // from Whisper count from 10.8.
        replacementSegments: [{ start: expect.closeTo(10.9), end: expect.closeTo(11.6), text: "SPARQL" }] }));
      replaceTranscriptRange.mockRejectedValueOnce(new Error("Transcript selection changed"));
      await expect(handleTranscribeRange(request, deps)).rejects.toThrow(/selection changed/);
      await expect(import("node:fs/promises").then(({ access }) => access(cut))).rejects.toThrow();
      expect(audio.cleanup).toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
