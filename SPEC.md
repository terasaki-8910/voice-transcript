# SPEC — Voice Transcript

## Purpose
A transcription tool built on a cloud API (Groq hosted Whisper), reliably
handling audio files longer than one hour, usable two ways from the same
core engine: a terminal CLI (original interface, unchanged) and a desktop
GUI for Windows, Linux, and macOS that adds a file queue and a persisted
history of past runs.

## Core approach
- **Provider:** Groq hosted Whisper via the speech-to-text HTTP API.
  Default model `whisper-large-v3-turbo` (fast, multilingual); selectable
  `whisper-large-v3` (max accuracy).
- **Runtime:** TypeScript, run on Node 24. Package management: **pnpm**
  (workspace/monorepo — see Architecture below).
- **Long-audio strategy (hybrid):** normalize with ffmpeg to 16 kHz mono; if the
  encoded file is still larger than the chunk budget (20 MB, headroom under the
  25,000,000-byte cap; each split chunk is measured and the audio re-split with a
  smaller budget if one is still over the cap, up to 3 attempts -- changed
  2026-10-05 after a real 413), split into chunks at **silence boundaries**, transcribe each,
  then stitch results with per-chunk time offsets applied to timestamps. The
  normalized file and any chunks are written to per-run temp directories that
  are removed once the run finishes, success or failure alike (added
  2026-09-30, user-reported: previously never cleaned up).
- **Silence trimming (added 2026-10-13, user-requested, opt-in; off by
  default everywhere).** Removes stretches of complete silence from the
  normalized audio before it is chunked and sent, so less audio counts against
  Groq's free-tier budget (7,200 audio-seconds per hour, 28,800 per day) and
  Whisper is not fed long silence. The rule is fixed, not tunable: a stretch
  counts only if it is below -60 dBFS and lasts at least 2 s, and 0.5 s of it
  is kept on each side (a stretch [a, b] removes [a + 0.5, b - 0.5]), so joined
  speech keeps a 1 s pause and nothing at an edge is clipped. Microphone room
  noise usually sits above -60 dBFS and passes through; the digital silence of
  system-audio capture is removed. Cuts are exact to the sample, and output
  timestamps are mapped back to the original timeline (SRT/VTT still sync with
  the source file; the result's duration is the original's). When nothing
  qualifies, the file is not re-encoded. The trimmed file lives in a per-run
  temp directory cleaned up like the others.
- **Rate limit (added 2026-10-12, user-reported: a 2.5-hour file failed with
  a 429).** Audio past the free tier's 7,200 audio-seconds per hour can't
  finish inside one window however it is chunked. A 429 that states its wait
  (`retry-after`, or the body's "try again in ...") is slept out and that
  chunk retried, up to 6 waits of at most 65 minutes each; a longer ask (the
  daily budget) fails at once, saying so. Chunks still go out in parallel, so
  a file over the budget finishes on its own about an hour after it started.
  When one chunk fails for good, the others are aborted rather than left
  sleeping. The GUI row shows the over-budget notice, parts done, and the
  time a wait ends (streamed from the sidecar while the run is in progress).
  Waits are measured on the wall clock, sleep included (added 2026-12-16,
  user-reported: a wait due at 12:07 retried at 13:05 after the lid was
  closed for an hour, because timers stop during system sleep): the sidecar
  re-checks the time every 15 s, so after waking it retries within one tick.
  Once the stated time has passed with no part reporting back, the row says
  it is resuming instead of a resume time in the past.
- **Auth:** `GROQ_API_KEY` read from the environment only.

## Architecture (monorepo)
- `packages/core` — no UI. Two parts: the **engine** (ffmpeg normalize,
  silence-based chunking, Groq client + retry, stitching, format renderers)
  and the **history/DB layer** (`src/db/**` — Drizzle ORM over `pg`,
  read/write/delete for the `transcriptions` table). Both the CLI and the
  desktop app depend on this package directly and must never re-implement
  either part.
- `packages/cli` — the existing `transcribe` command; a thin wrapper over
  `packages/core`'s engine, and (since the history feature) also calls
  `packages/core`'s DB layer directly to record each run — the CLI is a
  plain Node process with no Rust/Tauri involved, so there is no shell to
  proxy through on this path.
- `apps/desktop` — the Tauri app (`src-tauri/` Rust shell + a React + Vite
  webview). The Rust shell owns every privileged operation the GUI needs
  (ffmpeg, Groq calls, DB access) and exposes narrow `#[tauri::command]`s;
  the webview never touches secrets, the filesystem, or the database
  directly (see `.claude/agents/tauri-capability-reviewer.md`). Concretely,
  Rust never runs SQL itself — it spawns and supervises the sidecar (below),
  which is the only process that actually calls into `packages/core`'s
  engine and DB layer on the GUI's behalf.
- **Reuse strategy:** `packages/core` is TypeScript and already tested; it is
  **not** rewritten in Rust. `apps/desktop` runs it as a Tauri **sidecar**
  process (a bundled Node executable running `packages/core`'s logic —
  engine and DB layer both — spawned and supervised by the Rust shell over
  stdio/local IPC — never reachable from the webview). Rust proxies exactly
  the commands the UI needs.
- **Sidecar lifecycle (added 2026-09-29, user-reported):** every command is a
  fresh, short-lived process, and Rust resolves the webview's call only once
  that process has actually **exited** — not merely once it has written its
  JSON line. So nothing may keep the process alive after its work is done:
  `createDb()` builds its `pg` pool with `allowExitOnIdle`, letting Node exit
  as soon as it's genuinely idle instead of waiting on pg-pool's default 10s
  idle timer. Before this fix, every DB-touching command (history search,
  dictionary, notes, a transcription's history write) paid its real work
  time plus a ~10s dead tail past it. A future non-`pg` driver must keep the
  same property (e.g. close its own pool/connection once a command's work is
  done).
- **Scaffolding tools added for this:** `.claude/skills/tauri-command-scaffold/`
  (keeps a Rust command and its TS `invoke()` wrapper in sync) and
  `.claude/agents/tauri-capability-reviewer.md` (reviews capability scope and
  checks secrets never reach the webview).

## CLI
- Command: `transcribe <audio-file> [options]`
- Options:
  - `-o, --output <file>` — write transcript to file (default: stdout)
  - `--format <txt|srt|vtt|json>` — output format (default: `txt`)
  - `--model <name>` — Whisper model (default: `whisper-large-v3-turbo`)
  - `--language <code>` — force language (default: auto-detect)
  - `--trim-silence` — remove stretches of complete silence before sending
    (see Silence trimming above; takes no value; default: off)
- Exit code `0` on success; non-zero on error, with a message on stderr.
- Unchanged by the GUI addition; still single-file. It does read the same
  history/dictionary DB layer as the GUI (records one history entry per run,
  applies the custom dictionary -- see below), just with no queue/multi-file
  concept of its own.

## GUI (desktop, Tauri)
- **Targets:** Windows, Linux, macOS — all three are formal targets (built and
  smoke-tested in CI on all three; not "Linux/Windows only, macOS best-effort").
- **File queue:** unlike the CLI, the GUI accepts multiple files at once; each
  is transcribed independently and tracked separately (one failure does not
  abort the others — see ACCEPTANCE D2's principle, extended to the queue).
- **Progress:** per-file (and per-chunk, when a file is split) progress is
  shown; no indeterminate spinner for a multi-minute operation.
- **History:** every run (CLI or GUI) is persisted — see Transcription history
  below — and the GUI's history view lists past runs and opens one to read its
  stored transcript without re-calling the API.
- Same output formats/model/language options as the CLI, exposed as GUI
  controls rather than flags.
- **Interface language:** GUI copy is available in Japanese and English,
  switchable via a simple in-app setting (no restart required). This is
  separate from `--language`/transcription-language handling above, which is
  about the audio's spoken language, not the UI's display language. Covers
  the native OS menu bar too (fixed 2026-07-13; previously English-only
  regardless of this setting) — the webview tells Rust to rebuild the menu
  whenever the language changes, including once at startup to sync a
  persisted preference (a brief English flash on a Japanese-preference cold
  start is an accepted tradeoff, not worth added startup-ordering
  complexity to avoid).
- **Theme:** explicit light/dark toggle in the GUI itself (not just following
  the OS setting) — confirmed at the design gate (2026-07-12).
- **Deleting a history item — two distinct actions** (confirmed 2026-07-12):
  1. **Send source audio to trash**: moves only the source audio file to the
     OS trash/recycle bin (never a permanent, unrecoverable delete); the
     history record and stored transcript text are kept and remain viewable
     (H2) — frees disk space without losing the transcript.
  2. **Delete history entry**: removes the history record itself (the entry
     disappears from history). If the source audio file still exists on
     disk, it is also moved to the OS trash (same recoverable guarantee as
     action 1) as part of the same action.
- **Native OS menu integration** (confirmed 2026-07-12; Preferences item
  added 2026-07-13): the app exposes real OS-level menus (macOS global menu
  bar / Windows app menu, via Tauri's Menu API), not just controls inside
  the webview. App-specific items: **Add files**, **Open history**,
  **Export** (the currently-open/selected transcript, in one of the
  existing formats — txt/srt/vtt/json, no new format), **View on GitHub**
  (opens the project repo in the default browser; likely under a Help
  menu), and **Preferences...** (opens the Settings dialog — see
  "Settings" below), bound to the
  platform-conventional shortcut: Cmd+, on macOS, Ctrl+, on Windows/Linux.
  Standard OS/Tauri menu conventions (About, Quit, Edit commands, Window
  menu on macOS, etc.) are included by platform convention and aren't
  itemized here.
- **Reading view (added 2026-11-02, user-requested, for reviewing minutes in the
  app rather than only copying them out).** "View" on a Queue or History row opens
  the transcript in a view that fills the content pane, replacing the small
  preview that used to expand inside the row. A bar that stays in place while the
  text scrolls holds a back button, the title, the date, and copy and export; the
  recording bar stays visible above it. Text runs in one column about 42em wide,
  at a larger size and with more line spacing than the list, and the width grows
  with the text size so lines stay the same length. Back, Escape, and the
  sidebar's Queue and History items return to the list, which was kept mounted, so
  its scroll position and bulk selection are still there. The sidebar's back and
  forward buttons and search results open entries here. Rows still copy and export
  directly; "copy with notes" fetches the row's notes when clicked, since rows no
  longer hold them. Notes are added and edited only in this view.
- **Reading view polish (added 2026-11-02, from real use).** The back control is
  a labelled "Back to list" button, and the reader also closes with Cmd/Ctrl+[,
  a mouse's back button, and a two-finger swipe right on a trackpad (horizontal
  only, so scrolling never closes it). The text column is about 60 full-width
  characters wide (60em): 42 left too much empty space in a normal window.
  Changing the text size keeps the line being read where it was, measured from the
  top of the visible text. Besides the keys, Cmd/Ctrl with the scroll wheel and a
  trackpad pinch change it, still for the text only.
- **Selection actions (revised 2026-11-02, user-requested).** Selecting text shows
  a small bar just above the selection's first line (below its last line when
  there is no room) with Copy, Add note, Other language, and Delete. It takes no
  focus and covers nothing selected, since text is sometimes selected only to read
  it, and Cmd+C keeps working; it goes away when the selection does, on scrolling,
  on Escape, or when an action runs. Right-click keeps its menu. While a menu,
  panel, or note box is open, the acted-on range stays painted in the system
  selection color through the CSS Custom Highlight API, because focus moving into
  the menu could otherwise make WebKit drop the visible selection.
- **Renaming by clicking the name (revised 2026-11-02, user-requested).** Clicking
  an entry's name, in the History list or in the reader's bar, edits it in place:
  Enter or clicking away saves, Escape cancels. The pencil icon is gone. A queue
  item can be renamed in the reader once it has a history entry.
- **Choosing the language, and transcribing again in another one (added
  2026-11-02, user-reported: English practice sometimes came back translated into
  Japanese).** Whisper does not refuse speech in another language: it outputs the
  language it was told or detected, and translates to get there. On 2026-11-02 the
  same recording gave English with `en` and Japanese with auto-detect, word for word
  a translation. Auto-detection runs per uploaded chunk, so a long recording can
  also change language partway through. Two things follow. The language control
  moved from Settings alone to the sidebar as well, sharing the same setting, since
  a choice left behind in Settings is how a Japanese meeting went out as English. And
  the reading view shows the language used and offers "Transcribe again in" another
  one. The detected language is now stored (`detected_language`), separately from
  the one requested. Redoing confirms first, runs through the queue so progress and
  rate limits behave as usual, and replaces the row in place only on success: its
  title, date, and source stay, its notes are removed, and anything deleted from the
  text comes back. A new row was rejected because two rows would share one audio
  file, and deleting either trashes it. A failure writes nothing, and a database that
  cannot be reached is an error rather than a parked record. Redoing a whole
  transcript in one language translates anything spoken in another, so a mixed session
  needs the range version.
- **Redoing one passage (added 2026-11-02).** Redoing a whole transcript in one
  language translates everything spoken in another, so a mixed session such as English
  practice needs this: select a passage, right-click, and choose "Redo this part
  in..." and a language. The whole segments the selection touches are cut from the
  audio, with 0.2 seconds of padding, and only that goes to Groq. Audio cannot be cut
  more finely than Whisper's segments, so the replaced text can be a little longer than
  the selection. The result replaces those segments' text, in one transaction that
  first checks the text has not changed while transcribing; notes in that text are
  treated as for a deletion. There is no confirmation, since the audio is short and
  the result can be undone like a deletion: a short clip gives Whisper little context
  and can come back worse than what it replaced. It needs the audio and the segment
  times; both whole-transcript and passage redo are disabled when the audio is gone.
- **Keeping recordings (revised 2026-11-02; the previous setting moved audio to the
  trash right after transcribing, which left nothing to redo from).** Settings > Voice
  input sets how long a recording stays: trash right after transcribing, 1, 7 (default),
  or 30 days, or never. An old "trash after transcription" setting becomes 7 days and
  an old "off" becomes never. On launch and when a queue item finishes, the app looks
  at the files in its own recordings directory and trashes those whose history has a
  success and whose newest run is older than the limit. A file with no history row (a
  crash-recovered recording) or only failed runs is kept, as are files still in the
  queue. Uploaded files are never touched. At 48 kHz this keeps about 345 MB per hour
  of recording for the period chosen. With no database, nothing is swept.
- **Retrying a failed entry from History (added 2026-11-18, user-requested: five
  recordings failed in one day and could only be retried from the Queue, which is
  empty after a restart).** A failed History row whose audio still exists offers
  "Retry", and the bulk bar offers it for the selected rows. The run goes through the
  queue with the current Settings model and language, and on success replaces the
  failed row in place: it becomes a success row dated by the retry, not a second row.
  A retry that fails again writes nothing and shows its reason on the row. A retry
  never adds a row, so Retry is offered only on the newest row for that file (by date)
  and only while the file is not already queued: of several failed rows for one file
  only the newest offers it, and a failure followed by a success offers nothing. The
  Queue's own Retry replaces the file's newest row when that row failed, and is hidden
  when the newest row is a success (the file was retried from History meanwhile); a
  file re-added on purpose after an old success can still be retried. Accepted limits, stated
  rather than hidden: a retry is a redo, so it needs the database at the end of the run
  and does not use the deferred-history outbox; and with "trash right after
  transcribing", a retried recording is not trashed automatically.
- **Show in Finder (added 2026-11-18, user-requested).** History and Queue rows and
  the reading view show a folder icon while the audio file exists on disk; it reveals
  the file in Finder (File Explorer on Windows, the file manager on Linux). Existence
  is checked in one batch for all listed files, again on each history refresh, queue
  change, trash, and window focus, so a file removed in Finder loses its icon. History
  rows keep an empty slot where the icon would be, so their icons stay aligned.
- **Transcript text size (added 2026-11-02, user-requested, for reading minutes
  in the app rather than only copying them out):** Cmd/Ctrl with plus, minus, or
  0 changes the size of transcript body text in Queue and History, in fixed steps
  from 80% to 200%, and the size is remembered. The same commands are in the
  native View menu and Settings > General. Only the body text changes, not the
  rest of the UI; Tauri's whole-page zoom was rejected for that reason. On a
  Japanese keyboard plus is Shift+";", so ";" counts as plus, as it does in
  browsers. Native accelerators are registered on macOS only: elsewhere the
  webview's key handler does the work, and an accelerator could fire a second
  time.

## Audio recording
- The GUI can record directly from the microphone as a second way to get
  audio into the queue, alongside picking a file — a "Record" control sits
  beside "Add files" in the sidebar, and a persistent bar (visible
  regardless of which tab is active) shows elapsed time and a Stop control
  while recording. A finished recording is finalized to a WAV file and
  queued exactly like a picked file — no special-casing in the
  transcription pipeline downstream.
- **No duration cap**: the app imposes no timer/stop-after-N-minutes logic.
  Capture happens natively in Rust (not the webview) and streams samples
  straight to disk as they arrive, never buffering the whole recording in
  memory — duration is bounded only by available disk space, not by a
  software limit. (A standard WAV file's own RIFF size field is 32-bit,
  which physically caps a single file around 3–4 hours at typical capture
  rates — well past Groq's own free-tier hourly audio budget below, so not
  the practical constraint on a useful single session; stated here as an
  accepted, honest limit rather than hidden.)
- **Implementation choice (decided after research): native capture via
  `cpal`, not the webview's `getUserMedia`/`MediaRecorder`.** Verified
  against this app's actual Tauri/wry versions: WebKitGTK (Linux) has no
  released Tauri version that enables webview media-stream capture or wires
  a permission-request handler, so a webview-based recorder would silently
  not work on one of this app's three formal targets. `cpal`
  (CoreAudio/WASAPI/ALSA) is the one implementation that is uniformly
  correct across macOS, Windows, and Linux, at no extra setup cost on macOS
  versus the webview route (microphone access is gated by the same
  TCC/hardened-runtime mechanism either way).
- **macOS permission**: requires both `NSMicrophoneUsageDescription`
  (Info.plist) and the `com.apple.security.device.audio-input` entitlement
  (Tauri enables hardened runtime by default, which enforces the
  entitlement even with the Info.plist key present) — both ship with the
  app, not left to a future build step.
- Microphone selection is a Settings > Voice input control (see below);
  listing devices needs no prior permission grant, only actually opening a
  capture stream does.
- **Audio source (added 2026-09-10): microphone, system audio, or both.**
  "System audio" records what the computer itself is playing — the other
  side of a call, a video — and "both" mixes it with the microphone into a
  single track, which is the meeting/interview case. Microphone-only stays
  the default: system capture needs a permission grant on macOS and does not
  exist at all on Linux, so it is chosen, never inherited on upgrade.
- **Implementation: the same `cpal` capture path, pointed at an output
  device.** cpal turns an output device into a capture device when you open
  an input stream on it — WASAPI loopback on Windows, a Core Audio process
  tap feeding a private aggregate device on macOS 14.6+. No second audio
  library, no virtual-device install (BlackHole/VB-Cable) asked of the user.
- **Linux is microphone-only, stated up front.** ALSA has no loopback path,
  and PulseAudio/PipeWire monitor sources are not visible to cpal's ALSA
  host, so the GUI disables the system-audio options there and
  `start_recording` refuses them with a message naming the workaround (route
  playback through a monitor source and select it as the microphone) rather
  than opening a stream that would return silence.
- **macOS permission**: system capture is its own TCC category, separate
  from the microphone — it needs `NSAudioCaptureUsageDescription` in
  Info.plist, and it prompts on the first stream *start*, not when the tap
  is created. A denial is enforced **silently**: every Core Audio call still
  returns `noErr` and the tap simply delivers zeroes. Because no API reports
  this, the recorder tracks each source's peak level and reports any source
  that produced nothing but digital silence back to the GUI, which shows a
  "check the permission" note next to the Record control. The recording
  itself still succeeds and is still queued.
- **Output format: 16-bit mono PCM at the capture rate**, for every source
  including microphone-only — one mixing path, no branch for the two-source
  build. Two capture devices cannot be summed without first agreeing on a
  rate and a channel count, and the pipeline downstream re-encodes every
  input to 16 kHz mono before upload anyway (`packages/core/src/audio.ts`),
  so nothing that reaches Groq is lost. Accepted tradeoffs, stated rather
  than hidden: recordings are no longer archival stereo, and summing two
  sources is hard-clamped at full scale rather than each being attenuated by
  half — a quiet microphone keeps its level, at the cost of clipping in the
  rare instant where both sources peak together.
- **Alignment between the two sources is driven by the wall clock**, not by
  sample counts: two devices run on two independent clocks, so a source that
  falls behind contributes silence for that stretch instead of pushing
  everything after it out of sync for the rest of an hour-long session.
- **Auto-trash after a successful transcription (superseded 2026-11-02 by Keeping
  recordings, below; added 2026-09-30, user-
  reported: recordings' audio otherwise accumulates indefinitely with no
  automatic cleanup).** A Settings > Voice input toggle, on by default,
  moves a *recording's* audio to the OS trash (recoverable, same mechanism
  as the existing manual "Trash audio" button) once its transcription
  succeeds. Deliberately scoped to app-recorded audio only, never to an
  uploaded file — an upload is the user's own pre-existing file, wherever
  they keep it, and this app never touches it regardless of the setting. A
  failed transcription keeps its recording so it can be retried from the
  same file. Has no effect when there's no saved history entry to trigger
  it from (`DATABASE_URL` unset, or the history write itself failed).
- **Live level meter while recording (added 2026-09-30, user-requested):**
  a small scrolling waveform in the recording status bar, confirming audio
  is actually being captured. Capture stays entirely native (see above) —
  the meter is driven by one derived loudness number pushed from Rust to
  the webview every mixer tick (50ms), never raw audio samples.
- **Change the source during a recording (added 2026-10-05, user-requested):**
  changing the audio source, microphone, or captured output device in
  Settings > Voice input while recording switches the live capture at once,
  and the recording continues in the same file. New microphone streams open
  before the old ones close, so a microphone that fails to open leaves the
  current capture running and shows the error. System audio is the exception:
  cpal's macOS loopback builds its capture device under one fixed identifier,
  so only one system-audio stream can exist per process, and the old one is
  closed first; if the switch then fails, the previous selection stays in
  effect and its system audio is reopened within about a second. Sample rate
  and output format are fixed at the start, so the file stays one continuous
  track. A source that was live for only part of the recording still counts
  toward the silent-source check.
- **Auto-stop after silence (added 2026-10-06, user-requested, for transcribing
  lecture videos):** Settings > Voice input sets how long audio may stay silent
  before the recording ends by itself: off (default), 5, 10, 20, 30, or 60
  minutes. "Silent" means the mixed output stays below about -50 dBFS, so
  digital silence from system capture counts, and room noise from a microphone
  may keep the timer from ever running out. The setting is read when a recording
  starts. When it fires, the mixer finalizes the file and announces it; the
  webview then finishes the recording through the same stop path as the Stop
  button, so the file is queued for transcription like any other recording.
- **Follow the default output, and warn on silence (added 2026-10-06, user-
  reported: switching Windows output from headphones to speakers mid-recording
  made system audio go flat with no indication).** WASAPI loopback captures one
  output device, so a system-audio source opened on the default output keeps
  reading that device after the default moves, and records silence. When the
  output is "System default", the mixer now checks the default once a second and
  re-opens system audio on the new device (closing the old stream first, for the
  one-stream limit above). Separately, system audio that stays below the audible level
  for 10 seconds while recording is shown in the recording bar, and cleared once
  it is audible again. Not verified on Windows hardware yet.
- **Bluetooth headsets switching to their call profile (added 2026-10-22, user-
  reported: recording a Zoom meeting failed with "timeout waiting for sample rate
  update for device").** A Bluetooth headset such as AirPods drops its output
  from 48 kHz stereo to a 24 kHz mono call profile as soon as anything opens its
  microphone, whether Zoom or this app's own microphone source, and returns when
  the microphone is released. Two consequences, both handled: each source's
  format is read immediately before its stream opens, never ahead of time,
  because cpal answers a stale rate by trying to set the device back, which a
  headset in its call profile never confirms; and the once-a-second check
  re-opens system audio whenever the captured device's format changes, with or
  without an explicit output device, because an open stream does not fail on
  the switch, it silently delivers the new format. Audio from the moment of the
  switch until the re-open (about a second) may be garbled or missing. Verified
  on macOS with AirPods Pro.
- **The microphone follows its device too (added 2026-11-02, user-reported:
  closing a MacBook's lid left the microphone dead for the rest of the
  recording).** Every Apple-silicon or T2 Mac laptop [disconnects its built-in
  microphone in hardware while the lid is closed](https://support.apple.com/guide/security/hardware-microphone-disconnect-secbbd20b00b/web),
  and on battery the Mac also sleeps, so nothing can be captured from that
  microphone while the lid is shut; the app makes sure capture comes back
  afterward. The once-a-second check now covers the microphone as well and
  reopens it when the stream reports an error, when no frames have arrived for 3
  seconds (a stream can stop without reporting anything), or when the device or
  its format changes, which is what makes "System default" follow the OS default
  and returns a chosen microphone once it resolves again. The new stream opens
  before the old one closes, so a failed attempt changes nothing and the next
  check retries. While no microphone can be opened the recording keeps going,
  with silence from that source, and the recording bar says the microphone is
  missing until it is back. "No frames" counts only for the microphone: WASAPI
  loopback delivers nothing while nothing is playing, which is not a failure.
  Starting with "both" when no microphone is available records system audio
  alone and attaches the microphone later; microphone-only still refuses to
  start. A microphone delivering digital silence (below -80 dBFS, which room tone
  stays above) for 30 seconds is also shown in the recording bar, which catches a
  silent virtual input such as ZoomAudioDevice becoming the default.

## Settings
- A sectioned Settings dialog (renamed in substance from the original
  single-panel Preferences view, same entry points) — sections: **Voice
  input** (spoken-language auto-detect + override, Whisper model, audio
  source, recording microphone, captured output device, how long to keep
  recordings), **Custom
  dictionary** (see below), **General** (display
  preferences, plus the running version and a manual "Check for updates" --
  see In-app updates below), **Connection** (`GROQ_API_KEY` / `DATABASE_URL`, described
  next). Reachable via the sidebar's Settings item, the native menu's
  **Preferences...** item, and its platform shortcut (Cmd+,/Ctrl+,) — all
  three open the same dialog, defaulting to the Voice input section.
- **Settings > Voice input has a "Remove silent stretches before sending"
  toggle (silence trimming, above; off by default).** The queue sends its
  value with each file's model/language, so changing it affects the next
  file started.
- **Voice input's model/language become the GUI's actual transcription
  defaults** (previously the GUI silently hardcoded
  `whisper-large-v3-turbo` and never sent a language at all, despite this
  spec's own promise below that these are "exposed as GUI controls") —
  changing them here changes what the next queued transcription (including
  a finished recording) actually sends.

## Connection (API key, database URL)
- The Connection settings section lets the user set `GROQ_API_KEY` and
  `DATABASE_URL` from the GUI instead of only via environment variables.
- **Storage (decided 2026-07-13): a local config file**, not the OS
  keychain. Written by the Rust shell to a file in the OS's per-user
  app-config directory (e.g. via Tauri's `path` API — platform-appropriate:
  `~/Library/Application Support/...` on macOS, `%APPDATA%\...` on Windows,
  `~/.config/...` on Linux), outside the git repo, never committed. The
  Node sidecar reads this file at startup as a fallback when the matching
  environment variable isn't set (environment variable still wins if both
  are present, for CLI/scripting use).
- **DATABASE_URL Preferences field (added 2026-07-13):** same
  storage/precedence pattern as the API key, in its own config file. Never
  read back to the webview — only a set/unset status is shown, same as the
  API key, since a Postgres connection string embeds a password.
- **Tradeoff, stated plainly:** this is plaintext-on-disk, not
  encrypted-at-rest the way an OS keychain entry would be. Mitigated only
  by OS file permissions (owner-read/write only, e.g. `0600` on
  macOS/Linux) and the file living outside the repo. Acceptable for this
  app's current scope (a single-user personal tool); would need revisiting
  (e.g. moving to OS keychain storage) before any multi-user or
  shared-machine use.
- The webview never reads or writes these files directly — the Connection
  section sends the entered key/URL to a Rust command, which alone touches
  the filesystem, same trust-boundary pattern as every other secret/fs/DB
  operation in this app (see Architecture above).
- **"Test connection" (added 2026-09-30, user-reported):** a button next to
  the database URL field that checks whether the currently-ACTIVE
  `DATABASE_URL` (the same value every real DB command already reads — see
  Architecture's sidecar section) can actually be connected to right now,
  and shows the real underlying error if not (e.g. "connect ETIMEDOUT
  ...", "password authentication failed for user ...", "getaddrinfo
  ENOTFOUND ..."). Prompted by a real case where Tailscale was up and the
  Postgres port was reachable, yet the app still couldn't connect, with no
  way to see why from inside it. Deliberately a plain connectivity check
  (one trivial query), not a schema check — every other DB command already
  auto-provisions the schema on first real use, a materially different and
  slower question. Tests the SAVED value, not whatever may or may not be
  typed into the field — saving and testing stay separate actions, and the
  webview never receives the URL back either way, only this pass/fail
  result. The same real error is now also shown (not just a generic "can't
  reach the database" message) wherever a background history refresh fails
  (History view), for the same reason. (2026-10-13, user-reported: with
  Tailscale stopped, the History view showed drizzle's "Failed query: <SQL>
  params: ..." wrapper instead of a reason. Every sidecar error now reports
  the driver error drizzle wraps, and a connection attempt gives up after
  10 s instead of waiting out the OS's TCP connect timeout -- over a minute,
  during which the GUI piled up a hung sidecar per history/notes call.)
- **History refresh timing (2026-10-06, user-reported: history written from
  another window, machine, or the CLI didn't appear until the app restarted).**
  The list refetches on app start, when the History tab opens, when the window
  regains focus, and when a queue item finishes. Tab-open and focus refetches
  are throttled to one per 30 seconds so switching apps doesn't re-query the
  remote database each time; queue-completion refetches are not throttled.
  This is not live sync: a change made elsewhere shows up the next time one of
  those moments happens.
- **Bulk selection (added 2026-10-06, user-requested).** Each history row has a
  checkbox. Shift+click selects, or deselects, every row between the last clicked
  row and this one in the order the list shows. A toolbar above the list offers
  select-all, copy (the selected transcripts, in list order, separated by rules),
  export (one .txt file for the selection), a Remove menu (trash the selected
  audio, or delete the selected entries, each behind one confirmation), and clear.
  A new search clears the selection, and entries that disappear leave it.

## Custom dictionary (word replacement)
- A user-maintained list of word → replacement pairs, applied to every
  completed transcription (CLI and GUI alike, so both interfaces produce
  identical corrected text — see Architecture's shared-engine principle)
  before the result is rendered, recorded to history, or returned. Managed
  from Settings > Custom dictionary: add, edit, delete entries, and
  **Import** a JSON file of entries.
- **Add/edit confirmation (added 2026-09-29, user-reported):** the Add
  button flashes a checkmark for 1.5s on success (same pattern as
  CopyMenu's "Copied"), and saving an inline row edit flashes a checkmark
  next to that row — previously a new/updated entry only appeared silently
  in a list that can be long enough to scroll the change out of view,
  inconsistent with **Import**, which already summarizes its result next to
  its own button.
- **Storage**: a `dictionary_entries` table in the same Postgres database as
  transcription history, via the same Drizzle ORM layer (portability rule
  below applies equally). `word` is unique, making import an idempotent
  upsert. Like history, this means the dictionary is unavailable when
  `DATABASE_URL` is unset/unreachable — consistent with H5's existing
  non-blocking rule: a missing dictionary never fails or blocks a
  transcription, it just means no replacements are applied that run.
- **Matching**: case-sensitive and literal. A word made only of ASCII
  characters matches whole-word only (won't fire inside a larger token); a
  word containing any non-ASCII character (i.e. any Japanese entry) matches
  as a plain substring, since Japanese has no whitespace word boundaries.
  Replacement is a single pass over the text (entries sorted longest-word-
  first), not a sequential per-entry pass — this is what keeps the result
  correct and non-cascading as the dictionary grows, and what makes a
  longer entry take precedence over a shorter one it contains.
- **Import formats accepted**: this app's own `{ word, replacement }[]`
  shape, and Amical's vocabulary export shape (`{ entries: [{ word,
  replacement_word, is_replacement, ... }] }` — entries with `is_replacement`
  falsy are skipped, since those are Amical's plain vocabulary hints with no
  replacement, a concept this app doesn't have a use for). Re-importing the
  same file is idempotent: row count and replacement values don't change on
  a repeat import.

## Transcript notes (annotations, added 2026-09-25)
- A side comment anchored to a specific word/phrase in a transcript — e.g.
  flagging that "2GOMCP" was misheard and should read "TogoMCP" — without
  touching the transcript body itself. Available on any row that has a
  saved history entry, in both **Queue** (a just-finished item, before it's
  even been looked at in History) and **History**: select a run of text in
  the reading view and right-click it, choose Add note, and a small popover
  opens for the note; a saved
  note renders as a highlighted span, click it to view/edit/delete.
- **A note never edits the transcript body.** A note is a comment ABOUT the
  transcript, not a correction TO it. This was originally stated as "the body is
  never edited" at all; deleting text (below, 2026-11-02) replaced that, and is a
  separate action from notes.
- **Selecting text does nothing by itself (revised 2026-11-02, user-requested).**
  A selection used to open the note popover at once, which got in the way of
  reading and of copying part of a transcript. Right-clicking the selection now
  opens a menu with Copy, Add note, and Delete. It is the app's own menu rather than
  a native one, matching its other row menus and testable like them.
- **Deleting text (added 2026-11-02, user-requested: removing unwanted sentences
  from minutes).** Delete removes the selected text from the saved transcript, not
  just from the view. Rewriting `transcriptText` was chosen over keeping the original
  and hiding ranges: search, copy, export, and the CLI all read that column and need
  no change, and a deleted sentence really is gone rather than still sitting in the
  database. Deletion has no confirmation dialog, since editing repeats it; the
  text changes at once, the write runs in the background, and an Undo notice shows
  for 10 seconds. Cmd/Ctrl+Z also undoes, until the app quits, including after the
  reader is closed and reopened. Any note change clears the undo history of that
  transcript, because undo records assume nothing else changed. A failed write puts the
  text back and says so. When deleting would leave a doubled space or a space at either
  end of the text, one adjacent space goes too.
  Notes follow in the same transaction: ones after the range shift, ones inside it
  are deleted, ones partly overlapping keep what remains with their quoted text
  updated. Whisper segments are cut the same way, so they keep matching the text.
  The write refuses when the stored text no longer has the expected length and
  selected characters, so stale offsets can never delete the wrong text. Undo
  sends the sidecar only what changed, since its input is a command-line argument;
  undoing a very long deletion could exceed the platform's argument limit, which
  shows as an error and leaves the deletion in place. A transcript with no saved
  history entry can be copied but not edited or annotated.
- **Anchoring: a raw character-offset range into `transcriptText`, not a
  timestamp.** Two reasons: Whisper segment data (the only timing this app
  keeps) is sentence/clause-granularity, far coarser than a single
  misheard word; and `transcriptText` only changes through deletion, which
  re-anchors notes in the same transaction, so a plain `[startOffset, endOffset)`
  pair is always valid. Overlapping
  notes are rejected — kept simple for v1, editing an existing note covers
  the same-spot case.
- **Display formatting must not shift the offsets it's measured against.**
  The existing "line break after each 。" display option
  (`breakAfterJapanesePeriod`) inserts real `\n` characters into the string
  it returns — fine for plain display, but it would silently desynchronize
  any offset measured against its output from the raw stored text. The
  annotated view instead renders the SAME break points as zero-width
  `<br>` elements around the raw, unmodified text, so a browser selection's
  measured offsets always match `transcriptText` exactly, independent of
  whether that display option is on.
- **Dictionary link, explicitly not automatic**: a saved note offers an
  "Add to dictionary" action (prefilled with the note's own quoted
  snippet). This creates a normal custom-dictionary entry (above) — nothing
  more. Because the dictionary only applies at transcribe time, doing this
  does **not** retroactively correct the transcript the note is attached
  to; it only affects transcriptions made afterward. This is the intended
  behavior (a note never edits the body, above), not a limitation
  to paper over — the GUI says so in the confirmation message rather than
  leaving it to be discovered. (2026-10-07, user-requested; re-confirmed
  that registering must not rewrite the transcript.) The "Correct to" field
  shows the note's first line as its placeholder, and registering with the
  field left empty uses that line as the replacement, so a note that is the
  correction itself registers in one click. Only the first line is used
  because a replacement containing a newline would break every later
  transcript at that word. Typing in the field overrides it.
- **Copy, two modes**: the existing "copy transcript" action is unchanged
  (transcript text only, exactly as before — most transcripts have no
  notes at all, so nothing about the common case should change). A second
  "copy with notes" mode appears ONLY once a row actually has notes (never
  a redundant control when it would behave identically to the first) and
  appends a footer after the transcript body — quoting each note's own
  snippet and text, in reading order — rather than editing the body or
  inserting inline markers. **Presentation (revised 2026-09-25, user-
  reported):** the two modes share ONE icon-sized trigger, not two
  differently-shaped controls side by side — a plain copy icon while there
  are no notes (unchanged), which becomes a small 2-item menu (same
  pattern as the row's Trash/Delete control) only once notes exist. An
  icon-plus-text-link pair was tried first and read as visually
  mismatched and wider than every other row action.
- **Add/edit/delete are optimistic (revised 2026-09-29, user-reported;
  supersedes the 2026-09-25 "immediate working feedback" version below):**
  clicking Save/Delete (or its keyboard equivalent) applies the change to
  the visible transcript and closes the popover **instantly** — it does not
  wait for the sidecar round trip (still a fresh subprocess per call, no
  persistent connection — see Architecture; the 2026-09-25 version's "easily
  several hundred ms" was measured before the ~10s idle-pool tail described
  there was found and fixed, and was itself the actual cause of the popover
  reading as unresponsive). The 2026-09-25 version shared one busy flag
  across both popovers, so a save still in flight could leave an unrelated,
  freshly-opened popover stuck disabled until it finished — this version has
  no shared busy state to leak: each popover's displayed note is derived
  fresh from current state, so a background result landing after the user
  has moved on simply has nothing left to touch. If the background write
  ultimately fails, the note is shown in a distinct "unsaved" highlight
  instead of silently reverting or blocking further interaction; clicking it
  offers Retry (re-attempts the same write) or Discard (undoes the add,
  reverts the edit, or keeps the note when a delete failed). "Add to
  dictionary" is a secondary action and intentionally NOT optimistic — it
  still waits and shows inline success/error, same as before.
- **Keyboard (added 2026-09-29, user-requested):** Cmd+Enter (macOS) /
  Ctrl+Enter (Windows/Linux) saves from either textarea; plain Enter inserts
  a newline. Escape matches what the popover's own visible Cancel does —
  while editing an existing note it leaves edit mode, otherwise it closes
  the popover — rather than always closing everything. Neither key acts
  while an IME conversion is in progress (checked via `isComposing` OR
  keyCode 229, since WebKit — this app's webview engine on macOS/Linux —
  fires `compositionend` before the keydown that ends a composition, so
  `isComposing` alone misses exactly the Enter/Escape that confirm or
  cancel a conversion).
- **Popover placement (added 2026-09-29, user-reported):** the popover
  always renders fully inside the window — below its anchor by default,
  flipped above when there's no room below, clamped to the viewport as a
  last resort — instead of a long selection being able to push it (and its
  textarea) off-screen. The quoted-text preview is clamped to a few lines
  so an unusually long selection can't inflate the popover past a
  reasonable height either.
- **Storage**: a `transcript_notes` table (Postgres, same DB/ORM as history
  and the dictionary), foreign-keyed to `transcriptions.id` with an
  `ON DELETE CASCADE` — deleting a history entry also removes its notes,
  so they can never outlive the transcript they're about. Listing a
  transcript's notes is a single query keyed by that id; a bulk
  note-count is computed alongside `listHistory()`'s own query (a
  leftJoin+count, not a per-row follow-up call) so the History list can
  decide whether a given row has anything to fetch without a separate
  round trip per row.

## Search (added 2026-09-25, user-requested)
- A dedicated search icon sits next to the sidebar's collapse toggle
  (top of the sidebar, reachable even when the sidebar itself is
  collapsed to its icon-only rail) and opens a modal covering **title,
  transcript body, and note text, all three at once** — not the sidebar's
  own existing inline "文字起こしを検索" filter box, which is unchanged
  and stays as the quick, always-visible filter it already was.
- **Why a separate modal, not an extension of the inline filter**: the
  inline box only filters the page of history already loaded client-side
  (at most `listHistory()`'s own row limit) by title and body — it can't
  reach older history, and it can't reach note text at all (note bodies
  aren't bulk-loaded client-side for every row, see Transcript notes'
  `noteCount` design above). This modal instead queries the whole table
  through a dedicated backend search, so it reaches everything.
- **Multi-word search is AND, one word can match a different field than
  another**: space-separated terms in the query box must ALL match
  somewhere in a given transcript, but each term is free to match the
  title, the transcript body, or a note — they don't all have to match
  the same field. Matching is case-insensitive. "Title" here originally
  meant the source file name (this section predates a real title concept);
  since renaming (Transcription history, above) it means whichever of the
  two is actually showing for that entry — a custom title, once set, is
  searched right alongside it, not in addition to a filename that's no
  longer what's displayed.
- **A note-only match is still explained, not just a bare filename**: if
  neither the title nor the transcript body contains a term but one of
  the transcript's notes does, the result still surfaces (that's the
  point of searching notes at all) and shows the matching note's own
  text, not an empty-looking row with no visible reason it matched.
- **Convenience behavior**: results update as you type, debounced (not
  fired per keystroke — see the architecture note on why below); matched
  terms are highlighted inline in the title/snippet/note text shown;
  arrow keys move a focused result and Enter opens it, without needing to
  leave the text field; Escape or a backdrop click closes the modal
  (same light-dismiss convention as every other modal in this app);
  Cmd+F/Ctrl+F opens it from anywhere in the app, not only by clicking
  the icon.
- **Debounced, deliberately**: this app's sidecar has no persistent
  connection — every command is its own freshly spawned Node subprocess
  (see Architecture) — so searching on every keystroke would spawn one
  subprocess per character typed. A short pause in typing (250ms) before
  a search actually fires keeps this to roughly one call per completed
  thought, not one per letter.
- **Implementation**: `ilike`/`or`/`and`/`exists` from the query builder
  (no raw SQL, same H4 portability rule as every other query) — a note
  match uses an `EXISTS` subquery against `transcript_notes` rather than
  a join, so a transcription with several matching notes still produces
  exactly one result row.

## Transcription history (persistence)
- Every completed run (CLI and GUI both write to the same store) records:
  source file name, started-at timestamp, model, language, requested
  format(s), status, and the resulting transcript text (+ segments, if any).
- **Database, chosen for this v1: PostgreSQL**, reachable via a single
  `DATABASE_URL`-style connection string read from the environment (mirrors
  how `GROQ_API_KEY` is handled — never hardcoded). Run locally for now
  (your own local Postgres instance); intended to point at a self-hosted
  server later purely by changing `DATABASE_URL` — no app changes.
- **Portability requirement:** since a later move to MySQL (or a different
  Postgres host) is explicitly anticipated, the data-access layer must go
  through an ORM/query-builder that abstracts dialect differences — no
  vendor-specific raw SQL outside migration files. (Library choice — e.g.
  Drizzle, which supports Postgres/MySQL/SQLite from one API — is a build-time
  decision; verify current dialect-portability behavior against its docs
  before committing to it.)
- The app does not provision or manage the DB server — you run your own
  Postgres (or later MySQL) instance; the app only connects to it.
- **Schema auto-creation (added 2026-07-13):** on connecting, the app
  creates its own tables automatically if they don't already exist yet (an
  idempotent, tracked migration via the ORM's own migration runner — safe
  to run on every connect, not just once). This is schema initialization
  within a database you already stood up, not DB *provisioning* — it still
  never creates the database itself, installs Postgres, or manages the
  server.
- **Renaming (added 2026-09-30, user-requested):** a history entry can be
  given a custom display title — clicking the name turns it into an editable
  field (Enter or clicking away to save, Escape to cancel; clearing it back to
  empty reverts to the default; a pencil icon did this until 2026-11-02). This is a
  separate `title` column, never an edit to the underlying source file
  name: the file name doubles as the real on-disk path `trash_audio`/
  `delete_history_entry` use to find the audio to trash, so it can never
  safely be rewritten in place — a recording's auto-generated,
  non-descriptive name (`recording-<timestamp>.wav`) was the actual
  motivation, but this applies to any entry. Once set, the title is what's
  shown everywhere a name appears (the row, the suggested export filename,
  confirm dialogs, search results) and is itself searchable alongside the
  transcript body and notes.
- **Deferred history writes (added 2026-10-13, user-reported: a 75-minute
  recording was transcribed while the home Postgres server was unreachable
  and the result existed only in the in-memory queue):** the non-blocking
  H5 write is now also non-lossy. When the write fails (and `DATABASE_URL`
  is set), the record is saved as a JSON file in a per-user outbox shared
  by the CLI and the desktop sidecar (macOS `~/Library/Application
  Support/voice-transcript/pending-history`, Windows `%APPDATA%\voice-transcript\pending-history`,
  Linux `${XDG_DATA_HOME:-~/.local/share}/voice-transcript/pending-history`;
  files are owner-only, written atomically). The outbox is flushed into the
  database, oldest first, after any successful history write and whenever
  the GUI lists history (start, tab open, window focus, queue completion),
  so a reconnect becomes visible without user action; a lock file keeps
  concurrent processes from flushing at once. A record keeps the time the
  run actually happened as its started-at, and if the dictionary could not
  be loaded during the run it is applied at flush time. The CLI prints a
  one-line stderr notice when it defers, and a done queue row shows that
  the entry is not in History yet.

## In-app updates (added 2026-10-14, user-requested)
- The desktop app updates itself from this repo's GitHub Releases instead of
  the user checking the Releases page by hand. Built on Tauri's official
  updater plugin (`tauri-plugin-updater`) plus `tauri-plugin-process` for
  the relaunch.
- **Launch check.** On every launch the app reads
  `https://github.com/terasaki-8910/voice-transcript/releases/latest/download/latest.json`.
  If it names a newer version, a dialog shows the new and current version
  with three answers:
  - **Update now** -- downloads the platform's update bundle, verifies its
    signature, installs it, and relaunches into the new version (the
    Windows installer exits and restarts the app itself).
  - **Later** -- closes the dialog; the next launch asks again.
  - **Skip this version** -- never prompts at launch for that version
    again; a newer version prompts as usual. Stored in localStorage (one
    version at a time).
  Nothing new, or a failed check (offline, GitHub unreachable), stays
  silent at launch.
- **Manual check.** Settings > General shows the running version and a
  "Check for updates" button. It always reports what it found, including a
  skipped version, "You're on the latest version.", or the error, and opens
  the same dialog when there is an update.
- **Never mid-work.** Installing restarts the app, so "Update now" is
  disabled while a file is queued or transcribing, or a recording is in
  progress, with a note saying why. Once the download starts the dialog
  can't be dismissed: the app restarts as soon as the install finishes, and
  leaving it usable meanwhile would let new work start that the restart then
  kills. This is a deliberate exception to the light-dismiss rule for a
  progress state, not for the choice prompt itself.
- **Trust.** Update bundles are signed with a minisign key pair generated by
  `tauri signer generate`. The public key is in `tauri.conf.json`; the
  private key and its password are repo secrets
  (`TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) and
  exist locally only at `~/.tauri/voice-transcript-updater.key` (password
  in the macOS Keychain, service `voice-transcript-updater-key`). The
  updater refuses any bundle not signed by that key, and the endpoint is
  fixed in config (the webview can't change it). Losing the private key
  means installed copies can never accept another update -- back it up.
- **Release side.** The release workflow passes the signing secrets to
  `tauri-action`, which then signs each platform's update bundle
  (`bundle.createUpdaterArtifacts`) and uploads `latest.json` alongside the
  installers. Local debug builds use `pnpm --filter desktop build:local`,
  which turns updater artifacts off so they don't need the private key.
- **Bootstrapping.** Versions before 0.6.0 have no updater; 0.6.0 itself
  has to be installed by hand once, and every release after that arrives
  through the dialog.

## Release automation
- A manually triggered GitHub Actions workflow, `.github/workflows/release.yml`
  — `workflow_dispatch` only, run from a button in the GitHub UI. It never
  fires automatically on push or tag.
- Inputs: release **title** and **version/tag** (e.g. `v0.2.0`). No other
  inputs (no release-notes body, no draft/prerelease toggle, no build-target
  picker) — kept minimal by explicit choice.
- Builds **`apps/desktop` (the Tauri app) only** — `packages/cli` is not
  included in release artifacts; it continues to be used from source
  (`pnpm --filter cli`), not published or bundled here.
- Matrix: `windows-latest`, `ubuntu-latest`, `macos-latest` (mirrors the G1 CI
  build matrix). Each platform's native installer bundle is uploaded to a
  GitHub Release tagged with the given version: macOS → `.dmg`, Windows →
  `.exe` installer, Linux → Tauri's default bundle (`.AppImage`/`.deb`).
- The same run signs each platform's update bundle and uploads `latest.json`
  (see In-app updates above), which is what installed copies poll.
- README regeneration (`run.sh readme`, from `SPEC.md`) and adding this
  workflow both happen automatically once all implementation is done — at or
  after `integration_accept`, not mid-build (see `CLAUDE.md` > Release).

## Scope — IN
- Single **local** audio file input (m4a, mp3, wav, flac, and other ffmpeg-decodable formats).
- Files **> 1 hour** (validated against `tests/test.m4a` ≈ 78 min / 73 MB).
- Output formats: `txt` (default), `srt`, `vtt`, `json` (segment/word timestamps).
- Automatic language detection with optional override.
- ffmpeg-based normalization + silence-based chunking + stitching.
- Actionable errors for: missing API key, missing/invalid file, ffmpeg not
  installed, and API failures (with bounded retry on transient errors / 429 / 5xx).
- **Desktop GUI** (Tauri, Windows/Linux/macOS): multi-file queue, progress
  display, transcription history browsing.
- **Persisted transcription history** in a relational DB (Postgres now,
  portable to MySQL/another host later), covering both CLI and GUI runs.
- **In-app microphone recording**, no duration cap, via native (`cpal`)
  capture — a second way to get audio into the GUI's queue, alongside
  picking a file.
- **Custom dictionary** (word → replacement pairs) applied to every
  transcript, CLI and GUI alike, manageable from the GUI (add/edit/delete).
- **Dictionary import** from a JSON file, including Amical's vocabulary
  export shape specifically, as an idempotent upsert.
- **Manually triggered release workflow** building `apps/desktop` installers
  for Windows/Linux/macOS and publishing them to a GitHub Release.
- **In-app updates** from GitHub Releases: launch check, Update now / Later /
  Skip this version, and a manual check in Settings.

## Scope — OUT (explicit)
- **Speaker diarization** — Groq/Whisper does not support it; would require a paid
  API (Deepgram/AssemblyAI/ElevenLabs) or heavy local `pyannote.audio`. Out.
- **Translation** to other languages.
- **Summarization** / any LLM post-processing — explicitly includes
  Amical-style automated re-punctuation/reformatting of the transcript via a
  cloud LLM (considered and declined during the recording/settings/
  dictionary work): it would need a paid LLM call beyond Groq's
  transcription endpoint, contradicting the "free tier only" constraint
  below, and falls under this same exclusion by name so it doesn't get
  reconsidered piecemeal later.
- **Batch / directory / multi-file processing in the CLI** — `transcribe` stays
  single-file. (The GUI's multi-file queue, above, is a GUI-only capability —
  it does not add a CLI batch flag.)
- **Real-time / streaming** transcription.
- **Remote URL input** (local file only, in both CLI and GUI).
- **Multi-user accounts / auth** — the DB holds one local user's history; no
  login, no per-user access control, for v1.
- **DB provisioning/hosting automation** — the app connects to a Postgres/MySQL
  instance you already have; it does not stand one up, migrate data between
  hosts automatically, or manage backups.
- **Cross-device sync beyond "point every install at the same DB server"** — no
  offline queue, conflict resolution, or merge logic; if two installs write
  concurrently, last-write-wins at the DB level is acceptable for v1.

## Constraints
- **Free tier only (Groq).** Must respect Groq free limits: 25 MB per request,
  7,200 audio-seconds/hour, 2,000 requests/day. The hybrid strategy exists to
  honor the 25 MB cap. The ~78-min test file (4,674 s) fits within the hourly
  audio budget.
- **No emoji** in source, CLI output, or GUI copy (see `~/.claude/rules/ui.md`
  and `design_brief.md` for the full GUI direction).
- **Colors only via design tokens** in the GUI; no hardcoded hex (design-gate
  enforced).
- A reachable Postgres instance (`DATABASE_URL` set) is required for history
  features; the transcription itself (CLI or GUI) must still work if the DB is
  unreachable — history recording fails loudly (logged) but never blocks or
  corrupts the transcription result itself.
- Local-only git; no push unless asked. Generated artifacts in English.

## Notes / unverified
- macOS builds are ad-hoc signed (no Apple Developer ID). macOS ties
  microphone and system-audio permission to the code signature, so each new
  build -- whether installed by the updater or by hand -- asks for those
  permissions again (observed in the 2026-10-14 local update test). A
  Developer ID, or a stable self-signed code-signing certificate used for
  every build, would keep them across updates; neither is set up.
- Groq free-tier numbers (25 MB, 7,200 s/hr, 2,000/day) are from public docs as of
  2026-07; re-verify against `console.groq.com/docs/speech-to-text` at build time.
- m4a is directly accepted by Groq; ffmpeg normalization still runs to guarantee
  16 kHz mono and to control payload size.
- Tauri sidecar packaging (bundling a Node executable + `packages/core` per
  platform, including Windows code-signing and macOS notarization
  requirements) is unverified against Tauri's current docs; re-verify at
  build time before committing to exact bundling config.
- The ORM/query-builder choice for Postgres-now/MySQL-later portability is
  unverified beyond the general claim that such libraries exist; confirm the
  specific library's dialect-portability guarantees before relying on them at
  build time.
