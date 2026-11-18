# ACCEPTANCE — Voice Transcript

Every criterion is **pass/fail** and checkable by an automated test (`vitest`),
a typecheck (`tsc`), or lint (`eslint`). Integration criteria (section E) hit the
real Groq API and run only when `GROQ_API_KEY` is set; they must pass before
integration acceptance.

## A. CLI contract (unit)
- **A1** — `transcribe` with no arguments exits non-zero and prints usage to stderr.
- **A2** — `transcribe <missing-file>` exits non-zero with an error naming the file, and makes no API call.
- **A3** — With `GROQ_API_KEY` unset, running against a valid file exits non-zero with an error mentioning the missing key; no ffmpeg or API call is made.
- **A4** — `--format` accepts exactly `txt|srt|vtt|json`; any other value exits non-zero with an error.
- **A5** — Default output goes to stdout; `-o <file>` writes to that file (stdout carries no transcript, only logs go to stderr).
- **A6** — `--trim-silence` is a boolean flag that takes no value (`--trim-silence file.m4a` parses `file.m4a` as the input), defaults to off, and when given is passed into the pipeline (`packages/cli/tests/args.test.ts`, `cli.test.ts`).

## B. Audio handling (unit, mocked ffmpeg/API)
- **B1** — When the 16 kHz-mono encode is ≤ 20 MB (`CHUNK_TARGET_BYTES`), the pipeline makes exactly **one** transcription request (no chunking).
- **B2** — When the encode exceeds 20 MB, the pipeline splits into **N > 1** chunks and makes N requests. Every uploaded chunk is measured and must be ≤ 25,000,000 bytes (`MAX_UPLOAD_BYTES`, Groq's documented 25 MB free-tier cap); a split that overshoots is re-planned with a smaller budget, up to 3 attempts, then fails loudly. Boundaries prefer **detected silence** whenever one falls within budget, falling back to a fixed offset only across a silence-free stretch that alone would otherwise exceed it (2026-07-20: a real 413 from Groq was traced to this gap -- a chunk with no fallback could exceed the cap when its stretch had no detected silence at all). (2026-10-05: a real 413 recurred on a ~90 min file -- chunks landed at 24.26 MiB ≈ 25.4 MB, over Groq's 25 MB cap, because the old 24 MiB target itself exceeded 25,000,000 bytes and nothing measured the split output.)
- **B3** — When stitching M chunks, each chunk's timestamps are offset by the cumulative duration of preceding chunks; merged timestamps are monotonic non-decreasing.
- **B4** — If ffmpeg is not on `PATH`, the CLI exits non-zero with an actionable error naming ffmpeg.
- **B5** — Every temp directory `normalize()`/`splitAt()` creates via `mkdtemp()` is removed
  once a run finishes, whether it succeeds or fails partway (previously never cleaned up,
  leaking into the OS temp dir on every single transcription, CLI and GUI alike --
  `packages/core/tests/pipeline.test.ts`'s "B5" suite plus `packages/core/tests/audio.test.ts`
  against the real filesystem). A failing cleanup never changes the run's own reported
  success/failure.
- **B6** — Silence trimming (opt-in, default off). Off: the audio backend's
  silence-interval/keep methods are never called and requests and output are
  identical to a run without the option. On: only stretches at least 2 s long
  and below -60 dBFS are removed, with 0.5 s kept on each side of each (a
  stretch [a, b] removes [a + 0.5, b - 0.5]); cuts are sample-exact; output
  segment timestamps are mapped back to the ORIGINAL timeline and stay
  monotonic; the result's duration is the original duration; the hourly-budget
  check measures the trimmed audio actually sent; when nothing qualifies, no
  re-encode happens; the trimmed temp file is removed with the other temp
  dirs (`packages/core/tests/timeline.test.ts`, `pipeline.test.ts`'s "silence
  trimming" suite, `audio.test.ts` against real ffmpeg when installed).

## C. Output format correctness (unit)
- **C1** — `--format srt` output parses as valid SRT (sequential integer indices; `HH:MM:SS,mmm --> HH:MM:SS,mmm` timing lines).
- **C2** — `--format vtt` output begins with `WEBVTT` and uses `HH:MM:SS.mmm` timings.
- **C3** — `--format json` output is valid JSON whose segments each contain `start`, `end`, and `text`.
- **C4** — `--format txt` output contains no timestamps and no emoji.

## D. Resilience (unit, mocked API)
- **D1** — On HTTP 429 / 5xx, the client retries with backoff up to a bounded attempt count, then fails with a clear error.
- **D2** — A transient failure on one chunk never silently drops that chunk's text: it is either retried to success or the whole run fails loudly.

## E. End-to-end (integration; real Groq API + `tests/test.m4a`)
- **E1** — `transcribe tests/test.m4a` exits `0` and produces a non-empty transcript.
- **E2** — No single uploaded chunk exceeds 25 MB (asserts each request payload size).
- **E3** — The full ~78-min file is transcribed without truncation: the merged transcript's final segment end time is ≥ 95% of the source duration (~4,674 s).

## F. Project hygiene (lint / typecheck / test)
- **F1** — `pnpm -r lint` passes across every workspace package: ESLint clean
  **and** no emoji anywhere in source, CLI output, or GUI copy.
- **F2** — `pnpm -r test` (vitest) passes with all non-integration tests green,
  across `packages/core`, `packages/cli`, and `apps/desktop`.
- **F3** — `pnpm -r typecheck` (`tsc --noEmit`) reports no errors in any package.
- **F4** — No hardcoded API key in the repo; the key is read only from `process.env.GROQ_API_KEY` (grep/test-enforced, `packages/cli` -- where the CLI entry point reads it from `process.env` -- and `apps/desktop/src-tauri`; corrected 2026-07-12 during the `cli-package` build, since the env-read lives in the CLI entry point, not `packages/core`).

## G. Desktop GUI (Tauri, Windows/Linux/macOS)
- **G1** — The desktop app builds and produces a runnable bundle on all three
  targets in CI (`windows-latest`, `ubuntu-latest`, `macos-latest`).
- **G2** — Static scan of the webview source tree (`apps/desktop/src/**`,
  excluding `src-tauri/`) finds no `GROQ_API_KEY`, no `DATABASE_URL`/DB
  credential literal, and no direct network call to `api.groq.com` —
  mirrors F4's grep-enforced pattern, extended to the GUI's trust boundary.
- **G3** — Every permission declared in `apps/desktop/src-tauri/capabilities/*.json`
  is exercised by at least one registered `#[tauri::command]` in the same
  changeset (no unused/broader-than-needed grants) — checked by
  `tauri-capability-reviewer` at feature acceptance, not a standalone unit test.
- **G4** — Transcribing the same file with the same options via the GUI and via
  the CLI produces byte-identical transcript text (both call the same
  `packages/core`, so this is a parity check against logic duplication).
- **G5** — Queuing N files where one fails (e.g. an unsupported format) still
  transcribes the other N−1 to completion; the failed item is reported, not
  silently dropped and not fatal to the queue (extends D2 to the GUI queue).
- **G6** — GUI copy renders in both Japanese and English; switching the
  language setting updates all visible UI text immediately, without an app
  restart. (Confirmed at the design gate, 2026-07-12; not a vitest-checkable
  item on its own — verified by exercising the setting in the built app,
  same as G1/G3.)
- **G7** — Sending a history item's source audio file to the OS trash moves
  it to the OS trash/recycle bin (recoverable there, per OS convention; never
  a permanent unrecoverable delete) and does NOT remove the history record —
  the stored transcript remains readable afterward (H2). (Confirmed 2026-07-12.)
- **G8** — The app's native OS menu (macOS global menu bar / Windows app
  menu, via Tauri's Menu API) exposes at minimum: Add files, Open history,
  Export (the current transcript, in an existing format — txt/srt/vtt/json),
  View on GitHub, and Preferences.... These are reachable from the native
  menu, not only from in-webview controls. (Confirmed 2026-07-12; Preferences
  item added 2026-07-13.)
- **G9** — Deleting a history entry removes its history record (it no
  longer appears in the history list, and an H2-style lookup for it returns
  nothing); if the source audio file still exists on disk, it is also moved
  to the OS trash (same recoverable guarantee as G7, never a permanent
  delete). (Confirmed 2026-07-12.)
- **G10** — Preferences opens via the native menu's Preferences... item and
  via its platform shortcut (Cmd+, macOS / Ctrl+, Windows/Linux); both reach
  the same view. (Confirmed 2026-07-13.)
- **G11** — Saving an API key in Preferences writes it to a local config
  file in the OS's per-user app-config directory (never inside the git
  repo, never committed — grep/test-enforced, same pattern as F4/H3); the
  webview never reads or writes that file directly, only a Rust command
  does (G3-style capability review applies). The sidecar uses this file's
  key only when the `GROQ_API_KEY` environment variable is unset; the
  environment variable always takes priority when both are present.
  (Confirmed 2026-07-13.)
- **G12** — The Settings dialog exposes General / Voice input / Custom
  dictionary / Connection sections from the existing entry points (sidebar
  item, native menu, Cmd+,/Ctrl+,), defaulting to Voice input; changing
  model/language in Voice input changes what the next queued transcription
  actually sends (closes the previous gap where the GUI hardcoded
  `whisper-large-v3-turbo` and never sent a language at all). Not a
  standalone vitest item beyond the unit tests already covering
  QueueContext's read of the setting — the dialog's rendering is verified by
  exercising it in the built app, same as G1/G6.
- **G13** — Connection's "Test connection" button checks the currently-ACTIVE
  `DATABASE_URL` (not whatever's typed into the field) and shows the real
  underlying error on failure, not a generic message — including the
  specific "DATABASE_URL is not set" case when nothing is configured at all
  (`packages/core/tests/sidecar.test.ts`'s `testConnection` suite,
  `commands.rs`'s `TestConnectionResult` camelCase-decode tests,
  `PreferencesView.test.tsx`'s "test connection" suite). A failed background
  History refresh shows that same real error alongside the existing
  reassurance message instead of swallowing it
  (`HistoryView.test.tsx`'s syncError-rendering test). That error is the
  driver's reason, never drizzle's "Failed query: <SQL>" wrapper, and a
  connection attempt to an unreachable server fails within 10 s
  (`sidecar.test.ts`'s `errorMessage` suite; `db/client.ts`'s
  `DB_CONNECT_TIMEOUT_MS`).
- **G14** — Settings > Voice input has a "Remove silent stretches before
  sending" toggle, off by default (also for settings saved before it
  existed), persisted like the other Voice input settings, and the queue
  sends it as `trimSilence` with each transcribe request; the Rust
  `TranscribeRequest` treats a missing `trimSilence` as false and forwards it
  to the sidecar (`VoiceInputSection.test.tsx`, `QueueContext.test.tsx`,
  `commands.rs` unit tests, `sidecar.test.ts`).
- **G15** — Cmd/Ctrl with plus (or ";"), minus, or 0 steps transcript body text
  through 80-200% or resets it, the native View menu does the same, and the size
  survives a restart; other text keeps its size (`DisplayPreferencesContext.test.tsx`,
  `useTranscriptTextShortcuts.test.tsx`, `useMenuEvents.test.tsx`).
- **G16** — "View" opens a transcript in the reading view in place of the list,
  from Queue and History; back, Escape (unless a popover, menu or dialog is open,
  or focus is in a field), and the sidebar's Queue and History items return to the
  list with its scroll position and selection intact; a row's "copy with notes"
  fetches notes on click; the note count reported back to the list never reads 0
  before notes have loaded (`TranscriptReader.test.tsx`, `QueueView.test.tsx`,
  `Sidebar.test.tsx`, `QueueRow.test.tsx`, `HistoryView.test.tsx`).
- **G17** — The sidebar's language control and Settings share one setting. The
  reading view shows the requested language or the detected one, and redoing in another
  language confirms first, sends that language and `replaceId` (auto as no language),
  and replaces text, language, and model on success while keeping title, date, and
  source and removing notes; a failure changes nothing and writes no row, and no
  database is an error before any API call. Redo is disabled with a reason when the
  audio is gone (`TranscriptReader.test.tsx`, `QueueContext.test.tsx`, `App.test.tsx`,
  `packages/core/tests/sidecar.test.ts`, `historyPersistence.test.ts`). The SQL was checked
  once on real Postgres inside a rolled-back transaction (2026-11-02). A real Groq redo
  is manual.
- **G18** — The reader closes with its labelled back button, Escape, Cmd/Ctrl+[,
  a mouse back button, and an accumulated horizontal swipe, never on vertical scrolling
  or while a toolbar, menu, popover, or dialog is open; Cmd/Ctrl+wheel and pinch step
  the text size; a size change keeps the anchored line at the same distance from the
  top; selecting text shows the action bar above its first line without moving focus,
  and it hides on collapse, outside click, scroll, resize, Escape, right-click, or an
  action; the acted-on range stays highlighted while a menu, panel, or note box is
  open; clicking a name renames it (Enter or blur saves, Escape cancels, unchanged
  cancels) (`TranscriptReader.test.tsx`, `readerPosition.test.ts`,
  `AnnotatedTranscript.test.tsx`, `placeSelectionToolbar.test.ts`,
  `pendingHighlight.test.ts`, `EditableTitle.test.tsx`, `HistoryView.test.tsx`).
- **G19** — A failed History row offers Retry only when its audio exists, no queue
  item for that file is queued or transcribing, and it is the newest row for that file;
  Retry (row or bulk, at most one per file) queues the file with the row's `replaceId`
  and no language override; while it runs the chip shows its queue state, a failure
  shows the queue item's reason on the row, and success sets the row to success with
  the retry's start time, while a redo of a success row keeps its date and Done chip.
  The Queue's Retry for a never-redone item passes the file's newest row as `replaceId`
  when it failed and is hidden when it succeeded (`historyPersistence.test.ts`,
  `sidecar.test.ts`, the retry-eligibility, `HistoryView`/`HistoryRow`,
  `HistoryBulkBar`, `QueueRow`, and `App` tests). A real Groq retry is manual.
- **G20** — The folder icon appears on History rows, Queue rows, and the reader only
  when the audio file exists, checked in one `audio_files_exist` call per batch and
  again on focus; clicking calls `reveal_audio_file`, and a failure shows on that
  surface and re-checks; a History row without the icon keeps an empty slot
  (`AudioPresenceContext`, `HistoryView`/`HistoryRow`, `QueueRow`,
  `TranscriptReader` tests, the Rust `audio_files_exist` test). Revealing in Finder is
  checked by hand.

## H. Transcription history (Postgres)
- **H1** — Every completed run (CLI or GUI) writes one history record:
  source file name, started-at timestamp, model, language, requested
  format(s), status, and the resulting transcript text (+ segments if the
  format included them).
- **H2** — The GUI's history view lists past runs and, on opening one, displays
  the stored transcript text without making a new Groq API call.
- **H3** — `DATABASE_URL` is read only from the environment; no DB host,
  credential, or connection string is hardcoded in the repo (grep/test-enforced,
  same pattern as F4).
- **H4** — The data-access layer contains no raw vendor-specific SQL strings
  outside migration files — all queries go through the chosen ORM/query-builder
  (grep/test-enforced: no `sql\`...\`` / raw query calls in
  `packages/core/src/db/**` except the migrations directory). Keeps a future
  Postgres → MySQL move a config change, not a rewrite.
- **H5** — If `DATABASE_URL` is unset or the DB is unreachable, a transcription
  request (CLI or GUI) still completes and returns/writes its output; only the
  history write fails, and it fails loudly (logged), never silently and never
  blocking the transcription itself.
- **H6** — `createDb()`'s pool allows the sidecar process to exit as soon as
  it's genuinely idle, instead of pg-pool's default 10s idle timer holding
  the process (and therefore every caller awaiting its exit) open past its
  real work (`packages/core/tests/client.test.ts`).
- **H7** — A history entry's custom title (`transcriptions.title`, a
  separate column from `source_file_name`) can be set, changed, and cleared
  back to null via `updateTranscriptionTitle()`, without ever touching
  `source_file_name` itself — the real path `trash_audio`/
  `delete_history_entry` look up by. An empty/whitespace-only title
  normalizes to null (clearing it), not an error
  (`packages/core/tests/sidecar.test.ts`'s `updateHistoryTitle` suite,
  `commands.rs`'s `HistoryTitleDto` camelCase-decode tests). The GUI's
  rename pencil (next to History's status chip) shows this title everywhere
  a name is shown once set — the row, the suggested export filename,
  confirm dialogs, and search results — falling back to the file name's
  basename otherwise; Enter or a checkmark button saves, Escape cancels
  without saving, and neither fires mid IME-composition (reusing
  `lib/ime.ts`'s guard); a failed save shows the real error inline and
  stays in edit mode so the user can retry
  (`apps/desktop/tests/history/HistoryView.test.tsx`'s "renaming" suite,
  `HistoryContext.test.tsx`'s `rename()` cases).
- **H8** — History rows can be multi-selected with checkboxes: a plain click
  toggles one row, Shift+click applies the clicked row's new state to every row
  between it and the last clicked row, select-all checks every visible row, and
  a new search clears the selection. Bulk copy writes the selected transcripts
  in list order, bulk export writes them to one file, and bulk Remove confirms
  once before trashing audio or deleting entries (`bulkSelection.test.ts` for
  the range and format rules, `HistoryBulkSelection.test.tsx` for the UI).
- **H9** — A history write that fails because the database is unreachable is
  not lost: the record is saved to a durable per-user outbox (owner-only JSON
  files, atomic write; directory per platform, overridable with
  `VOICE_TRANSCRIPT_PENDING_DIR`) and flushed into the database, oldest first
  with its original started-at, after the next successful history write or
  history listing from either the CLI or the app. Concurrent flushers are
  excluded by a lock (a stale one is taken over), a corrupt file is set aside
  as `.bad` without blocking the rest, the dictionary is applied at flush when
  the run could not load it, and a flush failure never breaks the transcription
  or the listing. With no `DATABASE_URL` nothing is saved. The transcribe
  response carries `historyPending`, the CLI prints a stderr notice, and the
  queue row shows a notice (`packages/core/tests/pending.test.ts`,
  `packages/core/tests/sidecar.test.ts`, `packages/cli/tests/cli.test.ts`,
  `apps/desktop/tests/queue/QueueRow.test.tsx`, and the Rust
  `transcribe_response_*history_pending*` tests in `commands.rs`).

## I. Release automation (GitHub Actions)
- **I1** — `.github/workflows/release.yml` exists, triggers only on
  `workflow_dispatch` (never on push/tag automatically), and declares at
  least `title` and `version`/`tag` string inputs — no other inputs.
- **I2** — The workflow's build matrix covers `windows-latest`,
  `ubuntu-latest`, and `macos-latest`, building only `apps/desktop` (not
  `packages/cli`) — mirrors G1's CI build matrix.
- **I3** — Each platform's native installer bundle (macOS `.dmg`, Windows
  `.exe`, Linux `.AppImage`/`.deb`) is uploaded as an asset to a GitHub
  Release identified by the given version/tag input, titled with the given
  title input.
- Like G1, I1–I3 are **not vitest-checkable** (workflow YAML correctness and
  actual multi-platform build success can only be verified by running it) —
  verified by actually running the workflow once as a manual smoke test, at
  or after integration acceptance, not by a unit test.

## J. Audio recording
- **J1** — Starting a recording shows an elapsed-time indicator with no
  auto-stop; nothing in the code imposes a duration cap (no
  timer/interval that calls stop after a fixed duration).
- **J2** — Stopping a recording finalizes it to one audio file on disk and
  adds it to the Queue through the same path a picked file uses;
  transcribing it produces a non-empty transcript. Manual/exploratory — CI
  runners have no microphone, same class of gap as G1's real-build
  verification.
- **J3** — Recorded audio is written to disk sample-by-sample during
  capture via a `cpal` input-stream callback into an open
  `hound::WavWriter`, never buffered whole in memory (Rust unit test:
  `apps/desktop/src-tauri/src/recording.rs`'s `#[cfg(test)]` module).
- **J4** — Recording builds cleanly for Linux (`ubuntu-latest`, with
  `libasound2-dev` present) — the target a webview-`getUserMedia` recorder
  could not reach at all (verified during implementation: WebKitGTK has no
  released Tauri version that enables media-stream capture). Same class of
  check as G1.
- **J5** — macOS: both `NSMicrophoneUsageDescription` (Info.plist) and the
  `com.apple.security.device.audio-input` entitlement are present in the
  built bundle — verified against a real `tauri build` bundle, not
  `tauri dev` (the dev binary has no Info.plist at all, so a dev-only check
  cannot catch a missing entitlement).
- **J6** — The audio source (microphone / system audio / both) chosen in
  Settings > Voice input is what `start_recording` is actually called with,
  and an install that has never chosen one records the microphone only
  (`apps/desktop/tests/recording/RecordingContext.test.tsx`,
  `apps/desktop/tests/preferences/VoiceInputSection.test.tsx`, plus
  `recording.rs`'s `audio_source_defaults_to_microphone_only`).
- **J7** — Mixing two sources is sample-correct and stays continuous across
  mixer ticks: resampling between differing device rates interpolates rather
  than dropping frames, a starved source contributes silence while holding
  its read position, and a source whose clock runs fast has its backlog
  bounded instead of growing for the whole session (Rust unit tests in
  `recording.rs`'s `#[cfg(test)]` module).
- **J8** — A source that captured nothing but digital silence is reported
  back and surfaced in the GUI without failing the recording — the file is
  still finalized and still queued. This is the only detectable form of a
  denied macOS system-audio permission, which TCC enforces silently (Rust
  peak-tracking tests + `RecordingContext.test.tsx`).
- **J9** — Linux refuses system-audio capture with an explicit message
  naming the monitor-source workaround, and the GUI disables the option
  there rather than offering a picker that could only return silence
  (`recording.rs`'s `linux_reports_system_capture_as_unavailable`, and
  `VoiceInputSection.test.tsx`'s empty-output-device case). Manual on Linux
  itself; the platform split is unit-pinned.
- **J10** — macOS: `NSAudioCaptureUsageDescription` is present in the built
  bundle — system capture is its own TCC category, so the microphone keys
  in J5 do not cover it. Same real-`tauri build` check as J5.
- **J11** — While a recording is active, the recording bar shows a live level
  meter driven by real audio loudness, not a static indicator — the loudest
  sample in a mixer tick maps to a visible bar height (a summed overshoot
  across two sources clamps rather than errors; silence draws a minimum
  sliver, not nothing) and the meter's `listen()` subscription is active
  only while recording, torn down on stop (`recording.rs`'s `tick_level`
  unit tests, `apps/desktop/tests/recording/levelMeter.test.ts`,
  `RecordingWaveform.test.tsx`, and `QueueView.test.tsx`'s subscribe/
  unsubscribe case). No raw audio sample ever leaves the Rust process —
  only one derived float per 50ms tick.
- **J12** — A recording's audio moves to the OS trash (recoverable) once the kept
  period has passed: at 0, right after a successful transcription, and otherwise by a
  sweep on launch and after each queue item, which trashes only files in the app's
  own recordings directory with a successful history row and a newest run older
  than the limit. An uploaded file never is; a failed transcription's recording, a
  recording with no history row, and a file still in the queue never are; a redo
  never trashes at 0 (`apps/desktop/tests/App.test.tsx`,
  `packages/core/tests/recordingRetention.test.ts`). The setting defaults to 7 days and
  migrates older settings: off becomes never, anything else 7
  (`VoiceInputSection.test.tsx`).
- **J13** — Changing the audio source, microphone, or output device in Settings
  while a recording is active switches the live capture without ending the
  recording or changing the file's sample rate; a source change made while
  idle applies at the next start; a failed switch keeps the previous capture
  running and surfaces the error (`RecordingContext.test.tsx`'s mid-recording
  switch cases, and `recording.rs`'s `PeakLog` tests for silent-source tracking
  across switches). Stream handover on real devices is manual: start on the
  microphone, switch to "both" mid-recording, and confirm both sources are in
  the output.
- **J14** — With a silence timeout set in Settings > Voice input, a recording
  whose mixed output stays below the audible level for the full timeout ends
  itself, finalizes its file, and is queued exactly like a button stop; sound
  within that window resets the clock; the default (off) never ends a recording
  on its own (`recording.rs`'s `SilenceWatch` tests, and
  `RecordingContext.test.tsx`'s silence-timeout cases). Real-device behavior
  (a lecture video ending mid-session with system audio) is manual.
- **J15** — A system-audio recording on "System default" re-opens its capture on
  the new default output when the default changes, so audio keeps being
  recorded after a Windows output switch; system audio silent for 10 seconds
  mid-recording is shown in the recording bar and cleared once audible again
  (`recording.rs`'s `SourceSilence` and `tick_peak` tests, and
  `RecordingContext.test.tsx`'s live-silence case). Device switching on real
  Windows hardware is manual.
- **J16** — While recording, a microphone whose stream errors, delivers no frames
  for 3 seconds, or whose device or format changes is reopened without ending
  the recording; system audio is never reopened for absent frames. While no
  microphone can be opened the recording continues and the recording bar shows
  it, clearing once the microphone is back; starting "both" with no microphone
  records system audio alone; digital silence from the microphone for 30 seconds
  is shown, room tone is not (`recording.rs`'s `source_needs_reopen` and
  `SourceSilence` tests, `RecordingContext.test.tsx`, `QueueView.test.tsx`).
  Reopen stability on a real microphone: `cargo test mic_refresh_settles --
  --ignored`. Lid close is manual: record, close the lid for 10 seconds, reopen,
  and confirm the level meter responds within about 3 seconds and speech after
  reopening is in the file.

## K. Custom dictionary (word replacement)
- **K1** — `applyDictionary()` replaces every occurrence of a stored word
  with its replacement in both `TranscriptResult.text` and every segment's
  `text` (unit test, pure function, `packages/core/tests/dictionary.test.ts`).
- **K2** — A word made only of ASCII characters matches whole-word only
  (does not fire inside a larger token); a word containing any non-ASCII
  character matches as a plain substring (unit test, using real
  substring-containment and boundary cases from the Amical export).
- **K3** — Importing the same JSON file twice leaves the same row count and
  the same replacement values (idempotent upsert by word).
- **K4** — Dictionary CRUD (`packages/core/src/db/dictionary.ts`) uses only
  the Drizzle query builder, no raw SQL outside migrations (grep/test-
  enforced: `tests/db-hygiene.test.ts`'s H4 regex already scans all of
  `packages/core/src/db/**`, so this is covered by the existing test with no
  changes needed there).
- **K5** — The custom dictionary is applied identically on the CLI and GUI
  paths (`packages/cli/src/cli.ts` and `packages/core/src/sidecar.ts` both
  call `applyDictionary()` right after `runPipeline()`, before
  `render()`/history) — GUI/CLI parity, same principle as G4.
- **K6** — A missing/unreachable `DATABASE_URL` never blocks or fails a
  transcription because of the dictionary fetch — it silently applies zero
  replacements, same non-blocking rule as H5.
- **K7** — Adding a word and saving an inline row edit both flash a visible
  checkmark confirmation, matching the confirmation **Import** already gives
  (`apps/desktop/tests/preferences/DictionarySection.test.tsx`).

## L. Transcript notes (annotations)
- **L1** — Turning a DOM selection into `[startOffset, endOffset)` and
  rendering notes/period-breaks back onto raw text round-trip exactly:
  concatenating the rendered DOM's text content always reproduces the
  original `transcriptText` byte-for-byte, independent of the
  break-at-period display setting (unit tests,
  `apps/desktop/tests/notes/textOffsets.test.ts`, including selections
  that span a `<br>` or a highlighted `<mark>`).
- **L2** — The transcript body is never mutated by any note action: add/
  update/delete only ever touch the separate `transcript_notes` table.
  Verified against a real Postgres instance, not just mocks: adding,
  reading, updating (anchor untouched, only `note` changes), and deleting
  notes, plus `ON DELETE CASCADE` removing a transcript's notes when the
  transcript itself is deleted (manual run against `DATABASE_URL`,
  `packages/core/src/db/notes.ts` + `history.ts`).
- **L3** — A new note whose range overlaps an existing one is rejected
  before any backend call is made (`apps/desktop/tests/notes/
  useTranscriptNotes.test.tsx`); a range that only touches at a boundary is
  allowed.
- **L4** — "Add to dictionary" from a note creates a normal custom-
  dictionary entry (K above) and nothing else — it cannot retroactively
  alter the transcript the note is attached to, because no code path from
  a note ever writes to `transcriptText` (structural guarantee per L2, plus
  `AnnotatedTranscript.test.tsx`'s dictionary-link test asserting the exact
  call and the shown confirmation copy).
- **L5** — "Copy with notes" is a second, distinct action from the existing
  "copy transcript" (unchanged), reachable only once a row actually has
  notes — with no notes, `CopyMenu` renders as the same single instant-copy
  icon it always was, never a menu offering one meaningless choice
  (`apps/desktop/tests/notes/CopyMenu.test.tsx`'s `hasNotes: false` cases).
  Its output appends a footer quoting each note's own snippet and text in
  reading order (`startOffset`), never edits or marks up the body
  (`apps/desktop/tests/notes/notesFormat.test.ts`).
- **L6** — Notes work from the Queue screen, not only History: a `transcribe`
  response now carries the new `transcriptions.id`
  (`recordHistory`'s `.returning()` threaded through
  `TranscribeResponse`/`TranscribeResponseDto` end-to-end — Rust
  camelCase-decode regression tests plus `packages/core/tests/sidecar.test.ts`),
  present whenever a history row was actually written and absent
  (never a crash) when it wasn't. A Queue item's `useTranscriptNotes` call
  never issues its own `list_notes` sidecar call, since a transcription
  `transcribe` just inserted provably has zero notes yet
  (`useTranscriptNotes.test.tsx`'s `knownNoteCount` cases).
- **L7** — `listHistory()` reports each row's note count via a single
  leftJoin+count alongside the rows themselves, not a follow-up query per
  row — so opening a History list of N entries spawns at most one extra
  sidecar subprocess per row that actually HAS notes, not N (this app's IPC
  has no persistent connection; every command is its own process, see
  `commands.rs`'s `call_sidecar`). Verified against a real Postgres: a row
  with notes and a row without both report the correct count in the same
  query (manual run, `packages/core/src/db/history.ts`).
- **L8** — The four note commands (`list_notes`/`add_note`/`update_note`/
  `delete_note`) mirror the dictionary commands' sidecar-proxy pattern
  exactly (thin Rust DTO → sidecar `switch` case → `db/notes.ts`), with the
  same camelCase-decode regression coverage the history/dictionary DTOs
  already have (`commands.rs`'s `#[cfg(test)]` module).
- **L9** — Add/edit/delete apply to the visible transcript and close their
  popover the instant the action is taken (Save, Cmd/Ctrl+Enter, or a
  confirmed Delete) — never waiting on the sidecar round trip
  (`apps/desktop/tests/notes/AnnotatedTranscript.test.tsx`, e.g. "Save
  calls onAddNote... and closes the popover instantly"). Opening a
  different selection or note while a previous action is still syncing in
  the background is never blocked or disabled by that unrelated request
  (no shared busy state exists to leak between popovers — each popover's
  content is derived fresh from current state). If the background write
  ultimately fails, the affected note is shown in a distinct "unsaved"
  style instead of silently reverting; clicking it offers Retry (re-runs
  the same write) or Discard (undoes an unsaved add, reverts an unsaved
  edit, or keeps the note when a delete failed) — pinned by
  `useTranscriptNotes.test.tsx`'s optimistic-apply/failure/retry/discard
  cases and `AnnotatedTranscript.test.tsx`'s "a note with a background
  sync failure" suite.
- **L10** — `CopyMenu`'s "copied" checkmark only appears once the copy has
  actually resolved — a rejected `onCopy`/`onCopyWithNotes` never flashes
  it (`apps/desktop/tests/notes/CopyMenu.test.tsx`).
- **L11** — Cmd+Enter (macOS) / Ctrl+Enter (Windows/Linux) saves from
  either the new-note or edit textarea; plain Enter does not. Escape
  matches the popover's own visible Cancel: it leaves edit mode while
  editing, otherwise closes the popover. Neither fires during an IME
  composition, verified both via `isComposing` and via WebKit's keyCode-229
  case where `isComposing` is already false by the time the confirming/
  canceling keydown arrives (`apps/desktop/tests/notes/
  AnnotatedTranscript.test.tsx`'s keyboard and IME-guard cases).
- **L12** — The note popover always renders fully inside the browser
  window — below its anchor when there's room, flipped above when there
  isn't, clamped to the viewport as a last resort — and the quoted-text
  preview is line-clamped so an unusually long selection can't push the
  textarea off-screen either (`apps/desktop/tests/notes/
  popoverPlacement.test.ts`'s pure placement cases and
  `AnnotatedTranscript.test.tsx`'s placement-wiring test). Line-clamp and
  max-height are otherwise verified visually, same as G6.
- **L13** — Selecting transcript text opens nothing; right-clicking a selection
  offers Copy, Add note, and Delete, with Add note and Delete disabled when they
  cannot apply (`AnnotatedTranscript.test.tsx`).
- **L14** — Delete removes the range from the stored text and adjusts notes and
  segments in one transaction; undo reproduces text, notes (ids and timestamps
  included), and segments exactly, for every position of a note relative to the
  range; a stale request is refused (`packages/core/tests/transcriptEdit.test.ts`,
  `sidecar.test.ts`, `useTranscriptEditor.test.tsx`). The SQL itself was checked once
  on real Postgres inside a rolled-back transaction (2026-11-02), since these
  tests do not connect to a database.
- **L15** — Redoing a selected passage expands to whole segments, cuts that audio,
  and replaces only that text and those segments, with result times on the source's
  timeline; every check that can fail runs before the API call, and text that changed
  during transcribing is refused at the write; undo reproduces text, notes, and
  segments exactly; while it runs, no other edit can start
  (`packages/core/tests/transcriptEdit.test.ts`, `sidecar.test.ts`,
  `useTranscriptEditor.test.tsx`, `AnnotatedTranscript.test.tsx`). Real ffmpeg and
  real SQL were checked once inside a rolled-back transaction with a stubbed
  transcriber (2026-11-02). A real Groq redo is manual.

## M. Search
- **M1** — `searchHistory()` matches a term against title, transcript body,
  OR note text (case-insensitive), and ANDs multiple space-separated terms
  together -- a transcription matching term1 via its title and term2 only
  via a note still comes back, and a transcription matching only one of two
  required terms does not. Verified against a real Postgres instance, not
  just mocks (manual run, `packages/core/src/db/history.ts`).
- **M2** — A note-only match (neither the title nor the transcript body
  contains any search term) still returns the transcription, with the
  specific matching note(s) attached in `matchedNotes` so the UI can show
  why it matched (same manual DB run as M1).
- **M3** — `searchHistory()` uses only `ilike`/`or`/`and`/`exists` from the
  Drizzle query builder, no raw SQL (H4 hygiene test,
  `tests/db-hygiene.test.ts`, already scans all of
  `packages/core/src/db/**` with no changes needed there) -- a note match
  is an `EXISTS` subquery, not a `leftJoin`, so a transcription with several
  matching notes still returns as exactly one result row (covered by the
  same manual DB run).
- **M4** — `handleSearchHistory` splits the query on whitespace and returns
  `[]` without calling the DB at all for an empty or whitespace-only query
  (`packages/core/tests/sidecar.test.ts`).
- **M5** — The webview never sends a search per keystroke: `useHistorySearch`
  debounces (250ms of no typing) before calling `search_history`, and
  resets that timer on every keystroke rather than queuing one call per
  character (`apps/desktop/tests/search/useHistorySearch.test.tsx`) --
  this app's sidecar has no persistent connection (every command is a
  fresh subprocess, `commands.rs`'s `call_sidecar`), so an undebounced
  search would spawn one subprocess per character typed.
- **M6** — Matched terms are highlighted in the rendered title/snippet/note
  text, longest-term-first when one term is a substring of another, and
  `highlightTerms`'s segments always reconstruct the original string
  exactly when concatenated (`apps/desktop/tests/search/
  searchHighlight.test.ts`).
- **M7** — Clicking a result (or pressing Enter on the keyboard-focused
  one) switches to the History tab, opens that entry, and closes the
  search modal; ArrowUp/ArrowDown move the focused result without opening
  it; Escape and a backdrop click close the modal without side effects
  (`apps/desktop/tests/search/SearchModal.test.tsx`).
- **M8** — The search icon sits next to the sidebar's collapse toggle and
  is reachable via Cmd+F/Ctrl+F from anywhere in the app, not only by
  clicking it (`apps/desktop/tests/sidebar/Sidebar.test.tsx`'s search-icon
  test covers the click path; the keyboard shortcut is wired at the
  `AppShell` level in `App.tsx`).
- **M9** — A custom title (H7) is itself searchable, ORed in alongside
  source file name/transcript body/notes rather than replacing the file
  name in the query, and is what's displayed for a matching result once set
  (`apps/desktop/tests/search/SearchModal.test.tsx`'s custom-title case).

## U. In-app updates
- **U1** — A launch check that finds a newer version opens the update
  dialog showing both versions with Update now / Later / Skip this
  version; finding nothing, or a failed check, shows nothing
  (`apps/desktop/tests/updater/UpdateDialog.test.tsx`).
- **U2** — Later, Escape, and a backdrop click close the dialog (a click
  inside the panel doesn't), and the next launch prompts for the same
  version again (same file).
- **U3** — Skip this version suppresses the launch prompt for that version
  only; a newer version prompts again (same file).
- **U4** — Update now reports download progress, relaunches only after the
  install succeeds, can't be dismissed while downloading, and on failure
  shows the error with a Retry and no relaunch (same file).
- **U5** — Update now is disabled, with a note, while a file is queued or
  transcribing (same file; recording uses the same `busy` check in
  `UpdateDialog.tsx`).
- **U6** — Settings > General shows the running version; its manual check
  reports up to date or the error, shows a skipped version, and Escape on a
  dialog opened from there closes only the dialog, not Settings (same
  file).
- **U7** — The capability grants are exactly `updater:allow-check`,
  `updater:allow-download-and-install`, and `process:allow-restart`, with a
  single https endpoint and the pubkey in `tauri.conf.json` (G3-style
  review by `tauri-capability-reviewer`, 2026-10-14: no findings).
- **U8** — Manual, not vitest-checkable: a build pointed at a served
  `latest.json` and a signed newer bundle downloads it, verifies it,
  replaces itself, and relaunches as the new version (done locally on
  macOS 2026-10-14: 0.5.9 -> 0.6.0); and after a release run, the
  GitHub Release carries `latest.json` plus a `.sig` for each update
  bundle.
