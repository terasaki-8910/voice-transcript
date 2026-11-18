// Smoke test: proves the Tauri + React + token-styled + provider wiring
// actually renders, not just typechecks. App.tsx grows incrementally across
// F17/F19/F20 (PLAN.md Wave 9); this only pins the toolbar's brand text and
// that the app renders under its real providers (mirroring main.tsx).
// App -> QueueProvider -> QueueView -> useDragDrop mounts
// getCurrentWebview().onDragDropEvent() unconditionally, which has no
// __TAURI_INTERNALS__ bridge under jsdom -- mocked so this stays hermetic.
// App -> HistoryProvider (F18) also calls the real listHistory() -> invoke()
// unconditionally on mount, so @tauri-apps/api/core is mocked too.
// App -> AppShell -> useMenuEvents (F21) calls the real listen()
// unconditionally on mount for four menu events, so @tauri-apps/api/event
// is mocked too.
// Sidebar redesign (2026-07-19): AppShell now renders AppLayout -> Sidebar,
// which needs HistoryNavContext (back/forward through View'd History
// entries) -- that context calls useNav() internally, so HistoryNavProvider
// must sit inside NavProvider in AppShellHarness's tree too. Sidebar itself
// makes no unconditional Tauri calls on mount (pickFiles() only fires on an
// actual "Add files" click, which none of these tests trigger), so no new
// mock is needed for it here.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { App, AppShell } from "../src/App";
import { ThemeProvider } from "../src/theme/ThemeContext";
import { I18nProvider } from "../src/i18n/I18nContext";
import { DisplayPreferencesProvider } from "../src/features/preferences/DisplayPreferencesContext";
import { VoiceInputSettingsProvider } from "../src/features/preferences/VoiceInputSettingsContext";
import { QueueProvider, useQueue } from "../src/features/queue/QueueContext";
import { RecordingProvider } from "../src/features/recording/RecordingContext";
import { HistoryProvider } from "../src/features/history/HistoryContext";
import { HistoryNavProvider, useHistoryNav } from "../src/features/history/HistoryNavContext";
import { NavProvider } from "../src/features/nav/NavContext";
import { SelectionProvider } from "../src/features/selection/SelectionContext";
import { UpdaterProvider } from "../src/features/updater/UpdaterContext";
import type { HistoryEntry, TranscribeRequest, TranscribeResponse, TrashResult } from "../src/lib/tauri";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => []),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

// App() mounts the real UpdaterProvider, whose launch check and version
// lookup would otherwise go through the invoke() mock above.
vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.0.0"),
}));

describe("App", () => {
  it("renders the brand text in the toolbar", () => {
    render(
      <I18nProvider>
        <ThemeProvider>
          <DisplayPreferencesProvider>
            <VoiceInputSettingsProvider>
              <App />
            </VoiceInputSettingsProvider>
          </DisplayPreferencesProvider>
        </ThemeProvider>
      </I18nProvider>,
    );
    expect(screen.getByText("Voice Transcript")).toBeDefined();
  });
});

// Real user report, 2026-07-14: a queue item reaching "Done" didn't show up
// in History until the app was restarted -- HistoryProvider only fetched
// once on mount. AppShell now watches queue completions and calls
// history.refresh(); this pins that wiring with injectable
// transcribeFn/listHistoryFn, independent of the real Tauri bridge.
function AddFilesButton() {
  const { addFiles, retranscribe, retryHistoryEntry } = useQueue();
  const { view } = useHistoryNav();
  return (
    <>
      <button type="button" onClick={() => addFiles(["/audio/a.m4a"])}>
        add
      </button>
      <button type="button" onClick={() => addFiles(["/recordings/r.wav"], "recording")}>
        add-recording
      </button>
      <button type="button" onClick={() => addFiles(["/audio/a.m4a", "/audio/b.m4a"])}>add-two</button>
      <button type="button" onClick={() => view(1)}>view-one</button>
      <button type="button" onClick={() => retranscribe({ filePath: "/audio/a.m4a", fileName: "Meeting", replaceId: 1, language: "en" })}>redo-one</button>
      <button type="button" onClick={() => retryHistoryEntry({ filePath: "/audio/a.m4a", fileName: "Meeting", replaceId: 1 })}>retry-history-one</button>
    </>
  );
}

function AppShellHarness({
  transcribeFn,
  listHistoryFn,
  trashAudioFn,
}: {
  transcribeFn: (request: TranscribeRequest) => Promise<TranscribeResponse>;
  listHistoryFn: () => Promise<HistoryEntry[]>;
  trashAudioFn?: (id: number) => Promise<TrashResult>;
}) {
  return (
    <I18nProvider>
      <ThemeProvider>
        <DisplayPreferencesProvider>
          <VoiceInputSettingsProvider>
            <QueueProvider transcribeFn={transcribeFn}>
              <HistoryProvider listHistoryFn={listHistoryFn} trashAudioFn={trashAudioFn}>
                <NavProvider>
                  <HistoryNavProvider>
                    <SelectionProvider>
                      <RecordingProvider>
                        <UpdaterProvider checkOnLaunch={false} getVersionFn={async () => "0.0.0"}>
                          <AddFilesButton />
                          <AppShell />
                        </UpdaterProvider>
                      </RecordingProvider>
                    </SelectionProvider>
                  </HistoryNavProvider>
                </NavProvider>
              </HistoryProvider>
            </QueueProvider>
          </VoiceInputSettingsProvider>
        </DisplayPreferencesProvider>
      </ThemeProvider>
    </I18nProvider>
  );
}

describe("AppShell - history refreshes on queue completion", () => {
  it("promotes a retried failed row with new text and the language actually used", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({
      recordingRetentionDays: -1, autoDetectLanguage: false, language: "fr",
    }));
    const row: HistoryEntry = { id: 1, sourceFileName: "/audio/a.m4a", startedAt: new Date(),
      model: "old", formats: ["txt"], status: "failed", noteCount: 0 };
    let calls = 0;
    const listHistoryFn = vi.fn(() => ++calls === 1 ? Promise.resolve([row]) : new Promise<HistoryEntry[]>(() => {}));
    const requests: TranscribeRequest[] = [];
    render(<AppShellHarness listHistoryFn={listHistoryFn} transcribeFn={async (request) => {
      requests.push(request);
      return { text: "recovered text", rendered: "recovered text", language: "French", id: 1 };
    }} />);
    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText("retry-history-one"));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].language).toBe("fr");
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    await waitFor(() => expect(screen.getByRole("main", { name: "a.m4a" }).textContent).toContain("recovered text"));
    expect(screen.getByRole("button", { name: "Transcribe again in" }).textContent).toContain("French");
    localStorage.clear();
  });

  it("remounts the open reader with replacement text and keeps it after refresh", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({ recordingRetentionDays: -1 }));
    let row: HistoryEntry = { id: 1, sourceFileName: "/audio/a.m4a", startedAt: new Date(),
      model: "old", language: "ja", formats: ["txt"], status: "success", transcriptText: "old text", noteCount: 0 };
    const listHistoryFn = vi.fn(async () => [row]);
    render(<AppShellHarness listHistoryFn={listHistoryFn} transcribeFn={async () => {
      row = { ...row, transcriptText: "new text", language: "en", detectedLanguage: "English", model: "new" };
      return { text: "new text", rendered: "new text", language: "English", id: 1 };
    }} />);
    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(screen.getByText("view-one"));
    await waitFor(() => expect(screen.getByRole("main", { name: "a.m4a" }).textContent).toContain("old text"));
    fireEvent.click(screen.getByText("redo-one"));
    await waitFor(() => expect(screen.getByRole("main", { name: "a.m4a" }).textContent).toContain("new text"));
    expect(screen.getByRole("main", { name: "a.m4a" }).textContent).not.toContain("old text");
    localStorage.clear();
  });
  it("sweeps after completion with unfinished queue paths protected", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({ recordingRetentionDays: 7 }));
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockClear();
    const transcribeFn = vi.fn((request: TranscribeRequest) => request.filePath.endsWith("b.m4a")
      ? new Promise<TranscribeResponse>(() => {}) : Promise.resolve({ text: "first", rendered: "first", id: 1 }));
    render(<AppShellHarness transcribeFn={transcribeFn} listHistoryFn={async () => []} />);
    fireEvent.click(screen.getByText("add-two"));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("sweep_recordings", {
      retentionDays: 7, protectedPaths: ["/audio/b.m4a"],
    }));
    localStorage.clear();
  });

  it("skips sweeping when retention is zero", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({ recordingRetentionDays: 0 }));
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockClear();
    render(<AppShellHarness transcribeFn={async () => ({ text: "hi", rendered: "hi", id: 1 })} listHistoryFn={async () => []} />);
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    expect(invokeMock.mock.calls.some(([command]) => command === "sweep_recordings")).toBe(false);
    localStorage.clear();
  });
  it("calls listHistoryFn again once a queued file finishes transcribing", async () => {
    const listHistoryFn = vi.fn(async () => []);
    render(
      <AppShellHarness
        transcribeFn={() => Promise.resolve({ text: "hello world", rendered: "hello world" })}
        listHistoryFn={listHistoryFn}
      />,
    );

    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1)); // initial mount fetch
    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(listHistoryFn.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("also refreshes when a queued file fails (still recorded to history)", async () => {
    const listHistoryFn = vi.fn(async () => []);
    render(
      <AppShellHarness
        transcribeFn={() => Promise.reject(new Error("network down"))}
        listHistoryFn={listHistoryFn}
      />,
    );

    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(listHistoryFn.mock.calls.length).toBeGreaterThanOrEqual(2));
  });
});

// User-reported, 2026-09-30: audio files were never cleaned up after
// transcription. AppShell now auto-trashes a RECORDING's (never an
// upload's) audio once its transcription succeeds, reusing the same
// history.trash() a manual "Trash audio" click calls.
describe("AppShell - auto-trash a recording's audio on success", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("trashes a finished recording's history id exactly once", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({ recordingRetentionDays: 0 }));
    const listHistoryFn = vi.fn(async () => []);
    const trashAudioFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: true }));
    render(
      <AppShellHarness
        transcribeFn={() => Promise.resolve({ text: "hi", rendered: "hi", id: 42 })}
        listHistoryFn={listHistoryFn}
        trashAudioFn={trashAudioFn}
      />,
    );
    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText("add-recording"));

    await waitFor(() => expect(trashAudioFn).toHaveBeenCalledWith(42));
    expect(trashAudioFn).toHaveBeenCalledTimes(1);
  });

  it("never trashes an uploaded file's audio", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({ recordingRetentionDays: 0 }));
    const listHistoryFn = vi.fn(async () => []);
    const trashAudioFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: true }));
    render(
      <AppShellHarness
        transcribeFn={() => Promise.resolve({ text: "hi", rendered: "hi", id: 42 })}
        listHistoryFn={listHistoryFn}
        trashAudioFn={trashAudioFn}
      />,
    );
    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(listHistoryFn.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(trashAudioFn).not.toHaveBeenCalled();
  });

  it("never trashes a recording whose transcription failed", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({ recordingRetentionDays: 0 }));
    const listHistoryFn = vi.fn(async () => []);
    const trashAudioFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: true }));
    render(
      <AppShellHarness
        transcribeFn={() => Promise.reject(new Error("network down"))}
        listHistoryFn={listHistoryFn}
        trashAudioFn={trashAudioFn}
      />,
    );
    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText("add-recording"));

    await waitFor(() => expect(listHistoryFn.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(trashAudioFn).not.toHaveBeenCalled();
  });

  it("never trashes a recording with no history id (no DB / write failed)", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({ recordingRetentionDays: 0 }));
    const listHistoryFn = vi.fn(async () => []);
    const trashAudioFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: true }));
    render(
      <AppShellHarness
        transcribeFn={() => Promise.resolve({ text: "hi", rendered: "hi" })}
        listHistoryFn={listHistoryFn}
        trashAudioFn={trashAudioFn}
      />,
    );
    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText("add-recording"));

    await waitFor(() => expect(listHistoryFn.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(trashAudioFn).not.toHaveBeenCalled();
  });

  it("never trashes anything when the setting is off", async () => {
    localStorage.setItem("voice-transcript-voice-input-settings", JSON.stringify({ autoTrashRecordings: false }));
    const listHistoryFn = vi.fn(async () => []);
    const trashAudioFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: true }));
    render(
      <AppShellHarness
        transcribeFn={() => Promise.resolve({ text: "hi", rendered: "hi", id: 42 })}
        listHistoryFn={listHistoryFn}
        trashAudioFn={trashAudioFn}
      />,
    );
    await waitFor(() => expect(listHistoryFn).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText("add-recording"));

    await waitFor(() => expect(listHistoryFn.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(trashAudioFn).not.toHaveBeenCalled();
  });
});
