#!/usr/bin/env node
// Node sidecar entry point, spawned by the Rust shell
// (apps/desktop/src-tauri/src/commands.rs) via tauri-plugin-shell. Runs
// this package's pipeline + history layer on the desktop app's behalf --
// the webview never gets fs/network/DB access directly (SPEC.md >
// Architecture; .claude/agents/tauri-capability-reviewer.md).
//
// Protocol: argv[2] = command name, argv[3] = JSON-encoded args. Writes
// exactly ONE JSON line to stdout: { ok: true, data } on success,
// { ok: false, error } on a domain failure. Never lets an error escape
// main() uncaught -- a non-JSON stdout line or a nonzero exit is a
// transport-level failure (the process itself broke), not a domain error;
// keeping those distinct gives the Rust side a single, reliable parse path.
import { createFfmpegBackend } from "./audio.js";
import { access } from "node:fs/promises";
import type { AudioBackend } from "./audio.js";
import { GroqClient } from "./groq.js";
import type { Transcriber } from "./types.js";
import { runPipeline } from "./pipeline.js";
import { PROGRESS_EVENT_PREFIX, RANGE_PAD_SEC } from "./config.js";
import { render } from "./formats.js";
import { errorMessage } from "./errors.js";

export { errorMessage };
import { createDb } from "./db/client.js";
import {
  listHistory,
  getHistoryById,
  deleteHistoryEntry,
  searchHistory,
  updateTranscriptionTitle,
  replaceTranscription,
  expiredRecordings,
} from "./db/history.js";
import {
  listDictionary,
  addDictionaryEntry,
  updateDictionaryEntry,
  deleteDictionaryEntry,
  importDictionaryEntries,
} from "./db/dictionary.js";
import type { DictionaryRecord, ImportResult } from "./db/dictionary.js";
import { recordHistoryOrDefer, flushPendingHistory, pendingHistoryDir } from "./db/pending.js";
import { applyDictionary } from "./dictionary.js";
import type { DictionaryEntry } from "./dictionary.js";
import { listNotes, addNote, updateNote, deleteNote } from "./db/notes.js";
import type { TranscriptNoteRecord, NewTranscriptNote } from "./db/notes.js";
import { deleteTranscriptRange, restoreTranscriptRange, replaceTranscriptRange, restoreRangeReplacement } from "./db/transcriptEdits.js";
import type { DeleteTranscriptRangeInput, ReplaceTranscriptRangeInput } from "./db/transcriptEdits.js";
import { segmentWindow } from "./transcriptEdit.js";
import type { DeletionUndo, RangeReplacementUndo } from "./transcriptEdit.js";
import { ensureSchema, defaultMigrationsFolder } from "./db/migrate.js";
import type { HistoryRecordInput, HistoryRecord, HistorySearchResult } from "./db/history.js";
import type { OutputFormat } from "./types.js";

// Amical's vocabulary export shape (source_device/count wrapper, snake_case
// fields, is_replacement as 0|1) -- the ONLY other shape import-dictionary
// accepts besides the plain { word, replacement }[] this app's own DB uses.
// Entries with is_replacement falsy are skipped: Amical also stores plain
// vocabulary hints (no replacement) under the same export, which this app
// has no use for (see SPEC.md > Custom dictionary).
interface AmicalDictionaryExport {
  entries: Array<{ word: string; replacement_word: string; is_replacement?: number }>;
}

function isAmicalExport(value: unknown): value is AmicalDictionaryExport {
  return typeof value === "object" && value !== null && Array.isArray((value as { entries?: unknown }).entries);
}

export function parseDictionaryImport(json: string): { entries: DictionaryEntry[]; skipped: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    // Deliberately a clean, fixed message -- Node's own SyntaxError embeds a
    // snippet of the invalid input (e.g. `Unexpected token 'g', "gsk_123"...
    // is not valid JSON`), which this app's Rust side surfaces verbatim to
    // the webview on failure. Now unreachable via an attacker-chosen file
    // (import_dictionary_file only ever reads a path the user just picked
    // through a native dialog -- see commands.rs), but this is the second,
    // defense-in-depth layer flagged by tauri-capability-reviewer: never let
    // a raw parse error carry file content into a UI-visible string.
    throw new Error("Not a valid dictionary JSON file.");
  }

  if (isAmicalExport(parsed)) {
    let skipped = 0;
    const entries: DictionaryEntry[] = [];
    for (const raw of parsed.entries) {
      if (!raw.is_replacement) {
        skipped++;
        continue;
      }
      entries.push({ word: raw.word, replacement: raw.replacement_word });
    }
    return { entries, skipped };
  }

  if (Array.isArray(parsed)) {
    const entries = parsed as Array<{ word: string; replacement: string }>;
    return { entries: entries.map((e) => ({ word: e.word, replacement: e.replacement })), skipped: 0 };
  }

  throw new Error("Unrecognized dictionary import format.");
}

// MIGRATIONS_DIR is set by the Rust shell (apps/desktop/src-tauri/src/
// commands.rs) from Tauri's bundled resource directory when this file runs
// as the pkg-compiled sidecar binary -- see db/migrate.ts's comment on why
// that binary can't resolve migrations/ as a real on-disk sibling of
// itself the way the CLI (running from source) or a test can. The
// defaultMigrationsFolder() fallback below is therefore only reachable here
// if Rust's own resource_dir() resolution failed (see commands.rs's
// migrations_dir_env) -- itself needs its own try/catch, since it throws
// (deliberately, with a clear message) in exactly this bundled context;
// ensureSchema() already treats "no folder available" as non-fatal.
function migrationsFolder(env: Record<string, string | undefined>): string | undefined {
  if (env.MIGRATIONS_DIR) return env.MIGRATIONS_DIR;
  try {
    return defaultMigrationsFolder();
  } catch {
    return undefined;
  }
}

export interface TranscribeArgs {
  filePath: string;
  model: string;
  language?: string;
  format: OutputFormat;
  trimSilence?: boolean; // default false
  // The Rust shell serializes an absent id as null, not by leaving it out.
  replaceId?: number | null;
}

export interface TranscribeResponse {
  text: string;
  rendered: string;
  language?: string;
  duration?: number;
  // The new transcriptions.id, so the GUI can attach notes to a just-
  // finished transcription without waiting for it to show up in a
  // listHistory() call. Absent whenever recordHistory didn't write a row --
  // no DATABASE_URL configured, or the DB write itself failed (both
  // non-fatal to the transcription per ACCEPTANCE H5) -- the GUI treats a
  // missing id as "notes aren't available here," not an error.
  id?: number;
  // True only when the history write failed and the record was parked in the
  // durable outbox (db/pending.ts) to be added once the database is reachable.
  historyPending?: boolean;
}

// Outcome of one history write; see recordHistoryOrDefer.
export interface HistoryWriteResult {
  id?: number;
  pending: boolean;
}

// Same injection shape as packages/cli/src/cli.ts's CliDeps -- lets tests
// exercise handleTranscribe without real ffmpeg, network, or a DB.
export interface SidecarDeps {
  env?: Record<string, string | undefined>;
  audio?: AudioBackend;
  makeTranscriber?: (apiKey: string) => Transcriber;
  recordHistory?: (input: HistoryRecordInput, opts: { dictionaryApplied: boolean }) => Promise<HistoryWriteResult>;
  replaceTranscription?: (id: number, input: { model: string; language?: string; result: import("./types.js").TranscriptResult; startedAt?: Date }) => Promise<void>;
  expiredRecordings?: (paths: string[], olderThanDays: number) => Promise<string[]>;
  // Flushes the pending-history outbox; handleListHistory calls it before listing.
  flushPending?: () => Promise<unknown>;
  listHistory?: () => Promise<HistoryRecord[]>;
  getHistory?: (id: number) => Promise<HistoryRecord | undefined>;
  deleteHistoryEntry?: (id: number) => Promise<void>;
  updateHistoryTitle?: (id: number, title: string | null) => Promise<{ id: number; title: string | null } | undefined>;
  searchHistory?: (terms: string[]) => Promise<HistorySearchResult[]>;
  listDictionary?: () => Promise<DictionaryRecord[]>;
  addDictionaryEntry?: (entry: DictionaryEntry) => Promise<DictionaryRecord>;
  updateDictionaryEntry?: (id: number, entry: DictionaryEntry) => Promise<DictionaryRecord | undefined>;
  deleteDictionaryEntry?: (id: number) => Promise<void>;
  importDictionary?: (entries: DictionaryEntry[]) => Promise<ImportResult>;
  listNotes?: (transcriptionId: number) => Promise<TranscriptNoteRecord[]>;
  addNote?: (input: NewTranscriptNote) => Promise<TranscriptNoteRecord>;
  updateNote?: (id: number, note: string) => Promise<TranscriptNoteRecord | undefined>;
  deleteNote?: (id: number) => Promise<void>;
  deleteTranscriptRange?: (input: DeleteTranscriptRangeInput) => ReturnType<typeof deleteTranscriptRange>;
  restoreTranscriptRange?: (input: { id: number; undo: DeletionUndo }) => ReturnType<typeof restoreTranscriptRange>;
  replaceTranscriptRange?: (input: ReplaceTranscriptRangeInput) => ReturnType<typeof replaceTranscriptRange>;
  restoreRangeReplacement?: (input: { id: number; undo: RangeReplacementUndo }) => ReturnType<typeof restoreRangeReplacement>;
  testConnection?: () => Promise<{ connected: boolean; error?: string }>;
}

// Used by handleTranscribe: a dictionary fetch failure is caught and logged,
// never fatal -- same non-blocking rule recordHistoryOrDefer applies to H5.
// `loaded` distinguishes an empty dictionary from one that could not be read
// (DB down): a record written without it is flagged so the outbox flush
// applies the dictionary later.
async function fetchDictionarySafe(
  env: Record<string, string | undefined>,
  deps: SidecarDeps,
): Promise<{ entries: DictionaryEntry[]; loaded: boolean }> {
  if (deps.listDictionary) return { entries: await deps.listDictionary(), loaded: true };
  try {
    const db = createDb();
    if (!db) return { entries: [], loaded: true };
    await ensureSchema(db, migrationsFolder(env));
    return { entries: await listDictionary(db), loaded: true };
  } catch (err) {
    console.error(`[dictionary] failed to load dictionary (non-blocking): ${errorMessage(err)}`);
    return { entries: [], loaded: false };
  }
}

export async function handlePing(): Promise<string> {
  return "pong";
}

// Settings > Connection's "Test connection" button (2026-09-30,
// user-requested: a real connectivity failure -- Tailscale up, Postgres
// port open, still couldn't connect -- had no way to self-diagnose from
// inside the app). Deliberately a raw connectivity check, not a full
// ensureSchema() + query: the point is "can I reach and authenticate to
// this Postgres," a strictly smaller and faster question than "is the
// schema also set up," which every other DB command already handles
// gracefully on its own (auto-provisions on first real use). Never
// throws -- a connection failure is an ordinary, expected RESULT here
// (connected: false + the real driver error message, e.g. "connect
// ETIMEDOUT", "password authentication failed for user ...", "getaddrinfo
// ENOTFOUND ..."), not an exceptional one; the webview never sees
// DATABASE_URL itself, only this result.
export async function handleTestConnection(
  deps: SidecarDeps = {},
): Promise<{ connected: boolean; error?: string }> {
  if (deps.testConnection) return deps.testConnection();
  const db = createDb();
  if (!db) return { connected: false, error: "DATABASE_URL is not set." };
  try {
    await db.$client.query("SELECT 1");
    return { connected: true };
  } catch (err) {
    return { connected: false, error: errorMessage(err) };
  }
}

export async function handleTranscribe(
  args: TranscribeArgs,
  deps: SidecarDeps = {},
): Promise<TranscribeResponse> {
  const env = deps.env ?? process.env;
  const apiKey = env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error("GROQ_API_KEY environment variable is not set.");
  }

  const audio = deps.audio ?? createFfmpegBackend();
  const makeTranscriber = deps.makeTranscriber ?? ((key: string) => new GroqClient({ apiKey: key }));
  const recordHistory =
    deps.recordHistory ??
    ((input: HistoryRecordInput, opts: { dictionaryApplied: boolean }) =>
      recordHistoryOrDefer(createDb(), input, {
        migrationsFolder: migrationsFolder(env),
        pendingDir: pendingHistoryDir(env),
        dictionaryApplied: opts.dictionaryApplied,
      }));

  const replaceId = args.replaceId ?? undefined;
  // Redo must have a writable history row before spending audio allowance.
  const replacementDb = replaceId === undefined || deps.replaceTranscription ? undefined : createDb();
  if (replaceId !== undefined && !deps.replaceTranscription && !replacementDb) {
    throw new Error("DATABASE_URL not set; cannot replace a transcription.");
  }
  if (replacementDb) await ensureSchema(replacementDb, migrationsFolder(env));
  const replace = deps.replaceTranscription ??
    ((id: number, input: { model: string; language?: string; result: import("./types.js").TranscriptResult; startedAt?: Date }) =>
      replaceTranscription(replacementDb!, id, input));

  await audio.assertAvailable();

  const historyBase = {
    sourceFileName: args.filePath,
    model: args.model,
    language: args.language,
    formats: [args.format],
  };

  const startedAt = new Date();
  try {
    const transcriber = makeTranscriber(apiKey);
    const rawResult = await runPipeline(args.filePath, {
      audio,
      transcriber,
      model: args.model,
      language: args.language,
      trimSilence: args.trimSilence,
      onProgress: (msg) => process.stderr.write(`${msg}\n`),
      // The Rust shell streams stderr while this runs and forwards each
      // prefixed line to the webview as a progress event (commands.rs);
      // the plain onProgress lines above stay for its error log.
      onEvent: (event) => process.stderr.write(`${PROGRESS_EVENT_PREFIX}${JSON.stringify(event)}\n`),
    });
    // Custom dictionary (word replacement) applied here -- after
    // runPipeline, before render()/recordHistory() -- so the stored history
    // text, the rendered/exported output, and this response's text are all
    // the corrected text. runPipeline() itself stays DB-free and pure.
    const dictionary = await fetchDictionarySafe(env, deps);
    const result = applyDictionary(rawResult, dictionary.entries);
    const rendered = render(result, args.format);
    const written = replaceId === undefined
      ? await recordHistory(
          { ...historyBase, status: "success", result, startedAt },
          { dictionaryApplied: dictionary.loaded },
        )
      : (await replace(replaceId, { model: args.model, language: args.language, result, startedAt }), { id: replaceId, pending: false });
    return {
      text: result.text,
      rendered,
      language: result.language,
      duration: result.duration,
      id: written.id,
      ...(written.pending ? { historyPending: true } : {}),
    };
  } catch (err) {
    if (replaceId === undefined) await recordHistory({ ...historyBase, status: "failed", startedAt }, { dictionaryApplied: true }); // no transcript, nothing to correct later
    throw err;
  }
}

// Rust supplies only files from its own recordings directory; the DB decides
// which successful recordings have aged past the selected retention period.
export async function handleExpiredRecordings(
  args: { paths: string[]; olderThanDays: number }, deps: SidecarDeps = {},
): Promise<string[]> {
  if (deps.expiredRecordings) return deps.expiredRecordings(args.paths, args.olderThanDays);
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; cannot sweep recordings.");
  await ensureSchema(db, migrationsFolder(process.env));
  return expiredRecordings(db, args.paths, args.olderThanDays);
}

// ACCEPTANCE H2: list past runs for the GUI's history view. Returns []
// (not an error) when DATABASE_URL is unset -- an empty history list is a
// valid, displayable state, not a failure (mirrors H5's "never blocking"
// spirit for reads too).
//
// Before listing, any records parked in the pending-history outbox are
// flushed (db/pending.ts): the GUI refetches history on start, tab open,
// window focus and queue completion, so this is what makes a database
// reconnect visible. A flush problem is logged, never fatal to the listing.
export async function handleListHistory(deps: SidecarDeps = {}): Promise<HistoryRecord[]> {
  const flush = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (err) {
      console.error(`[history] flushing pending records failed (non-blocking): ${errorMessage(err)}`);
    }
  };
  if (deps.listHistory) {
    if (deps.flushPending) await flush(deps.flushPending);
    return deps.listHistory();
  }
  const db = createDb();
  if (!db) return [];
  await ensureSchema(db, migrationsFolder(process.env));
  await flush(() =>
    flushPendingHistory(db, pendingHistoryDir(), { loadDictionary: () => listDictionary(db) }),
  );
  return listHistory(db);
}

// Search (SPEC.md > Search). Splits on whitespace here -- the one place
// that owns tokenization, rather than duplicating it on the webview side
// too. Returns [] (not an error) with no DB, same "a read never blocks"
// rule as handleListHistory.
export async function handleSearchHistory(
  args: { query: string },
  deps: SidecarDeps = {},
): Promise<HistorySearchResult[]> {
  const terms = args.query.split(/\s+/).filter((t) => t.length > 0);
  if (terms.length === 0) return [];
  if (deps.searchHistory) return deps.searchHistory(terms);
  const db = createDb();
  if (!db) return [];
  await ensureSchema(db, migrationsFolder(process.env));
  return searchHistory(db, terms);
}

// ACCEPTANCE H2: open one past run and read its stored transcript. Throws
// (surfaced as a domain error) if the id doesn't exist -- this only happens
// via a stale id (e.g. deleted in another window between list and open),
// not the normal path, so an error is the right signal here.
export async function handleGetHistory(
  args: { id: number },
  deps: SidecarDeps = {},
): Promise<HistoryRecord> {
  const record = deps.getHistory
    ? await deps.getHistory(args.id)
    : await (async () => {
        const db = createDb();
        if (!db) throw new Error("DATABASE_URL not set; no history to read.");
        await ensureSchema(db, migrationsFolder(process.env));
        return getHistoryById(db, args.id);
      })();
  if (!record) throw new Error(`History entry ${args.id} not found.`);
  return record;
}

// ACCEPTANCE G9: delete a history record and hand back its sourceFileName
// so the Rust side can also move the still-existing source audio to the OS
// trash. Looks the record up first (for its path) since a plain SQL DELETE
// doesn't return the deleted row's data.
export async function handleDeleteHistoryEntry(
  args: { id: number },
  deps: SidecarDeps = {},
): Promise<{ sourceFileName: string }> {
  if (deps.deleteHistoryEntry) {
    const record = deps.getHistory ? await deps.getHistory(args.id) : undefined;
    if (!record) throw new Error(`History entry ${args.id} not found.`);
    await deps.deleteHistoryEntry(args.id);
    return { sourceFileName: record.sourceFileName };
  }
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; no history to delete.");
  await ensureSchema(db, migrationsFolder(process.env));
  const record = await getHistoryById(db, args.id);
  if (!record) throw new Error(`History entry ${args.id} not found.`);
  await deleteHistoryEntry(db, args.id);
  return { sourceFileName: record.sourceFileName };
}

// Renaming (2026-09-30, user-requested): sets a custom display title,
// separate from sourceFileName (see schema.ts's comment on why -- that
// column is also the real path trash_audio/delete_history_entry use).
// args.title of "" is normalized to null here (not left for the DB layer
// to special-case) -- an intentionally-cleared title and a never-set one
// should be indistinguishable, both falling back to the filename in the
// GUI.
export async function handleUpdateHistoryTitle(
  args: { id: number; title: string },
  deps: SidecarDeps = {},
): Promise<{ id: number; title: string | null }> {
  const title = args.title.trim().length > 0 ? args.title.trim() : null;
  const record = deps.updateHistoryTitle
    ? await deps.updateHistoryTitle(args.id, title)
    : await (async () => {
        const db = createDb();
        if (!db) throw new Error("DATABASE_URL not set; cannot rename a history entry.");
        await ensureSchema(db, migrationsFolder(process.env));
        return updateTranscriptionTitle(db, args.id, title);
      })();
  if (!record) throw new Error(`History entry ${args.id} not found.`);
  return record;
}

// Custom dictionary CRUD + import -- same inject-first-else-createDb()
// pattern as the history handlers above. Reads return [] with no DB (never
// throw); writes throw a clear error when there's no DB to write to.
export async function handleListDictionary(deps: SidecarDeps = {}): Promise<DictionaryRecord[]> {
  if (deps.listDictionary) return deps.listDictionary();
  const db = createDb();
  if (!db) return [];
  await ensureSchema(db, migrationsFolder(process.env));
  return listDictionary(db);
}

export async function handleAddDictionaryEntry(
  args: DictionaryEntry,
  deps: SidecarDeps = {},
): Promise<DictionaryRecord> {
  if (deps.addDictionaryEntry) return deps.addDictionaryEntry(args);
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; cannot add a dictionary entry.");
  await ensureSchema(db, migrationsFolder(process.env));
  return addDictionaryEntry(db, args);
}

export async function handleUpdateDictionaryEntry(
  args: { id: number } & DictionaryEntry,
  deps: SidecarDeps = {},
): Promise<DictionaryRecord> {
  const { id, ...entry } = args;
  const record = deps.updateDictionaryEntry
    ? await deps.updateDictionaryEntry(id, entry)
    : await (async () => {
        const db = createDb();
        if (!db) throw new Error("DATABASE_URL not set; cannot update a dictionary entry.");
        await ensureSchema(db, migrationsFolder(process.env));
        return updateDictionaryEntry(db, id, entry);
      })();
  if (!record) throw new Error(`Dictionary entry ${id} not found.`);
  return record;
}

export async function handleDeleteDictionaryEntry(
  args: { id: number },
  deps: SidecarDeps = {},
): Promise<{ id: number }> {
  if (deps.deleteDictionaryEntry) {
    await deps.deleteDictionaryEntry(args.id);
    return { id: args.id };
  }
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; cannot delete a dictionary entry.");
  await ensureSchema(db, migrationsFolder(process.env));
  await deleteDictionaryEntry(db, args.id);
  return { id: args.id };
}

// Transcript notes (annotations) -- same inject-first-else-createDb()
// pattern as the dictionary CRUD above. Reads return [] with no DB (never
// throw, mirroring handleListDictionary); writes throw a clear error when
// there's no DB to write to, same as the dictionary writes.
export async function handleListNotes(
  args: { transcriptionId: number },
  deps: SidecarDeps = {},
): Promise<TranscriptNoteRecord[]> {
  if (deps.listNotes) return deps.listNotes(args.transcriptionId);
  const db = createDb();
  if (!db) return [];
  await ensureSchema(db, migrationsFolder(process.env));
  return listNotes(db, args.transcriptionId);
}

export async function handleAddNote(
  args: NewTranscriptNote,
  deps: SidecarDeps = {},
): Promise<TranscriptNoteRecord> {
  if (args.startOffset < 0 || args.endOffset <= args.startOffset) {
    throw new Error(`Invalid note range [${args.startOffset}, ${args.endOffset}).`);
  }
  if (deps.addNote) return deps.addNote(args);
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; cannot add a note.");
  await ensureSchema(db, migrationsFolder(process.env));
  return addNote(db, args);
}

export async function handleUpdateNote(
  args: { id: number; note: string },
  deps: SidecarDeps = {},
): Promise<TranscriptNoteRecord> {
  const record = deps.updateNote
    ? await deps.updateNote(args.id, args.note)
    : await (async () => {
        const db = createDb();
        if (!db) throw new Error("DATABASE_URL not set; cannot update a note.");
        await ensureSchema(db, migrationsFolder(process.env));
        return updateNote(db, args.id, args.note);
      })();
  if (!record) throw new Error(`Note ${args.id} not found.`);
  return record;
}

export async function handleDeleteNote(
  args: { id: number },
  deps: SidecarDeps = {},
): Promise<{ id: number }> {
  if (deps.deleteNote) {
    await deps.deleteNote(args.id);
    return { id: args.id };
  }
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; cannot delete a note.");
  await ensureSchema(db, migrationsFolder(process.env));
  await deleteNote(db, args.id);
  return { id: args.id };
}

export async function handleDeleteTranscriptRange(
  args: DeleteTranscriptRangeInput,
  deps: SidecarDeps = {},
): ReturnType<typeof deleteTranscriptRange> {
  if (deps.deleteTranscriptRange) return deps.deleteTranscriptRange(args);
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; cannot delete transcript text.");
  await ensureSchema(db, migrationsFolder(process.env));
  return deleteTranscriptRange(db, args);
}

export async function handleRestoreTranscriptRange(
  args: { id: number; undo: DeletionUndo },
  deps: SidecarDeps = {},
): ReturnType<typeof restoreTranscriptRange> {
  if (deps.restoreTranscriptRange) return deps.restoreTranscriptRange(args);
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; cannot restore transcript text.");
  await ensureSchema(db, migrationsFolder(process.env));
  return restoreTranscriptRange(db, args);
}

export interface TranscribeRangeArgs extends DeleteTranscriptRangeInput {
  model: string;
  language?: string;
}

// Validate the source before spending audio allowance; the transaction checks it again after transcription.
export async function handleTranscribeRange(args: TranscribeRangeArgs, deps: SidecarDeps = {}): ReturnType<typeof replaceTranscriptRange> {
  const env = deps.env ?? process.env;
  const apiKey = env.GROQ_API_KEY;
  if (!apiKey) throw new Error("GROQ_API_KEY environment variable is not set.");
  const injected = deps.getHistory && deps.replaceTranscriptRange;
  const db = injected ? undefined : createDb();
  if (!injected && !db) throw new Error("DATABASE_URL not set; cannot replace transcript text.");
  if (db) await ensureSchema(db, migrationsFolder(env));
  const row = deps.getHistory ? await deps.getHistory(args.id) : await getHistoryById(db!, args.id);
  if (!row) throw new Error(`History entry ${args.id} not found.`);
  if (row.transcriptText === null) throw new Error(`History entry ${args.id} has no transcript text.`);
  if (row.segments === null) throw new Error(`History entry ${args.id} has no transcript segments.`);
  if (!row.sourceFileName) throw new Error(`History entry ${args.id} has no source audio file.`);
  try { await access(row.sourceFileName); } catch { throw new Error(`Source audio file does not exist: ${row.sourceFileName}`); }
  const text = row.transcriptText;
  if (text.length !== args.expectedLength) throw new Error("Transcript length changed; reload and try again.");
  const slice = text.slice(args.startOffset, args.endOffset);
  if (args.startOffset < 0 || args.endOffset > text.length || args.startOffset >= args.endOffset ||
      args.head !== slice.slice(0, 64) || args.tail !== slice.slice(-64)) {
    throw new Error("Transcript selection changed; reload and try again.");
  }
  const window = segmentWindow(text, row.segments, args.startOffset, args.endOffset);
  if (!window) throw new Error("This passage has no timing information.");
  const audio = deps.audio ?? createFfmpegBackend();
  if (!audio.extractRange) throw new Error("Audio backend cannot extract a range.");
  try {
    const cut = await audio.extractRange(row.sourceFileName, window.timeStart, window.timeEnd);
    const raw = await runPipeline(cut, { audio, transcriber: (deps.makeTranscriber ?? ((key) => new GroqClient({ apiKey: key })))(apiKey),
      model: args.model, language: args.language, trimSilence: false });
    const dictionary = await fetchDictionarySafe(env, deps);
    const result = applyDictionary(raw, dictionary.entries);
    const cutStart = Math.max(0, window.timeStart - RANGE_PAD_SEC);
    const replacementSegments = result.segments.map((segment) => ({ ...segment,
      start: segment.start + cutStart, end: segment.end + cutStart }));
    const input = { ...args, textStart: window.textStart, textEnd: window.textEnd,
      firstSegmentIndex: window.first, replacement: result.text, replacementSegments };
    return await (deps.replaceTranscriptRange ? deps.replaceTranscriptRange(input) : replaceTranscriptRange(db!, input));
  } finally {
    try { await audio.cleanup?.(); } catch { /* Preserve the transcription or write error. */ }
  }
}

export async function handleRestoreTranscriptReplacement(
  args: { id: number; undo: RangeReplacementUndo }, deps: SidecarDeps = {},
): ReturnType<typeof restoreRangeReplacement> {
  if (deps.restoreRangeReplacement) return deps.restoreRangeReplacement(args);
  const db = createDb();
  if (!db) throw new Error("DATABASE_URL not set; cannot restore transcript text.");
  await ensureSchema(db, migrationsFolder(process.env));
  return restoreRangeReplacement(db, args);
}

// Parses argv[3] as raw JSON text (Rust reads a user-picked file and hands
// its contents straight through -- see commands.rs's import_dictionary_file)
// and upserts by word. Accepts both an Amical export and this app's own
// plain [{ word, replacement }] shape (parseDictionaryImport above).
export async function handleImportDictionary(
  args: { json: string },
  deps: SidecarDeps = {},
): Promise<ImportResult> {
  const { entries, skipped } = parseDictionaryImport(args.json);
  const result = deps.importDictionary
    ? await deps.importDictionary(entries)
    : await (async () => {
        const db = createDb();
        if (!db) throw new Error("DATABASE_URL not set; cannot import a dictionary.");
        await ensureSchema(db, migrationsFolder(process.env));
        return importDictionaryEntries(db, entries);
      })();
  return { ...result, skipped: result.skipped + skipped };
}

export async function main(argv: string[] = process.argv): Promise<void> {
  const command = argv[2];
  const argJson = argv[3];

  try {
    let data: unknown;
    switch (command) {
      case "ping":
        data = await handlePing();
        break;
      case "transcribe": {
        const args = JSON.parse(argJson ?? "{}") as TranscribeArgs;
        data = await handleTranscribe(args);
        break;
      }
      case "list-history":
        data = await handleListHistory();
        break;
      case "expired-recordings": {
        const args = JSON.parse(argJson ?? "{}") as { paths: string[]; olderThanDays: number };
        data = await handleExpiredRecordings(args);
        break;
      }
      case "get-history": {
        const args = JSON.parse(argJson ?? "{}") as { id: number };
        data = await handleGetHistory(args);
        break;
      }
      case "search-history": {
        const args = JSON.parse(argJson ?? "{}") as { query: string };
        data = await handleSearchHistory(args);
        break;
      }
      case "delete-history-entry": {
        const args = JSON.parse(argJson ?? "{}") as { id: number };
        data = await handleDeleteHistoryEntry(args);
        break;
      }
      case "update-history-title": {
        const args = JSON.parse(argJson ?? "{}") as { id: number; title: string };
        data = await handleUpdateHistoryTitle(args);
        break;
      }
      case "list-dictionary":
        data = await handleListDictionary();
        break;
      case "add-dictionary-entry": {
        const args = JSON.parse(argJson ?? "{}") as DictionaryEntry;
        data = await handleAddDictionaryEntry(args);
        break;
      }
      case "update-dictionary-entry": {
        const args = JSON.parse(argJson ?? "{}") as { id: number } & DictionaryEntry;
        data = await handleUpdateDictionaryEntry(args);
        break;
      }
      case "delete-dictionary-entry": {
        const args = JSON.parse(argJson ?? "{}") as { id: number };
        data = await handleDeleteDictionaryEntry(args);
        break;
      }
      case "import-dictionary": {
        const args = JSON.parse(argJson ?? "{}") as { json: string };
        data = await handleImportDictionary(args);
        break;
      }
      case "list-notes": {
        const args = JSON.parse(argJson ?? "{}") as { transcriptionId: number };
        data = await handleListNotes(args);
        break;
      }
      case "add-note": {
        const args = JSON.parse(argJson ?? "{}") as NewTranscriptNote;
        data = await handleAddNote(args);
        break;
      }
      case "update-note": {
        const args = JSON.parse(argJson ?? "{}") as { id: number; note: string };
        data = await handleUpdateNote(args);
        break;
      }
      case "delete-note": {
        const args = JSON.parse(argJson ?? "{}") as { id: number };
        data = await handleDeleteNote(args);
        break;
      }
      case "delete-transcript-range": {
        const args = JSON.parse(argJson ?? "{}") as DeleteTranscriptRangeInput;
        data = await handleDeleteTranscriptRange(args);
        break;
      }
      case "restore-transcript-range": {
        const args = JSON.parse(argJson ?? "{}") as { id: number; undo: DeletionUndo };
        data = await handleRestoreTranscriptRange(args);
        break;
      }
      case "transcribe-range": {
        data = await handleTranscribeRange(JSON.parse(argJson ?? "{}") as TranscribeRangeArgs);
        break;
      }
      case "restore-transcript-replacement": {
        data = await handleRestoreTranscriptReplacement(JSON.parse(argJson ?? "{}") as { id: number; undo: RangeReplacementUndo });
        break;
      }
      case "test-connection":
        data = await handleTestConnection();
        break;
      default:
        throw new Error(`Unknown sidecar command "${String(command)}"`);
    }
    process.stdout.write(`${JSON.stringify({ ok: true, data })}\n`);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: errorMessage(err) })}\n`);
  }
}

