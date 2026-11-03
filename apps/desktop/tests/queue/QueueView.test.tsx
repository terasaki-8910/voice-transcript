// F17 (gui-queue) / F18 (gui-history). QueueView touches two real Tauri
// APIs unconditionally on mount/interaction: useDragDrop's
// getCurrentWebview().onDragDropEvent (no __TAURI_INTERNALS__ bridge exists
// under jsdom) and Sidebar's "Add files" button -> pickFiles ->
// @tauri-apps/plugin-dialog's open(). Both are mocked so this stays a
// hermetic unit test instead of depending on a real Tauri runtime.
//
// Sidebar redesign (2026-07-19): the toolbar (brand, Queue/History nav,
// "Add files") moved out of QueueView into Sidebar.tsx -- this file now
// renders AppLayout (Sidebar + QueueView together) so that coverage still
// exists, just through the new composition. Nav assertions moved from
// role="tab"/aria-selected to the sidebar's nav buttons + aria-current.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { ThemeProvider } from "../../src/theme/ThemeContext";
import { DisplayPreferencesProvider } from "../../src/features/preferences/DisplayPreferencesContext";
import { VoiceInputSettingsProvider } from "../../src/features/preferences/VoiceInputSettingsContext";
import { QueueProvider, useQueue } from "../../src/features/queue/QueueContext";
import { RecordingProvider } from "../../src/features/recording/RecordingContext";
import { HistoryProvider, useHistory } from "../../src/features/history/HistoryContext";
import { HistoryNavProvider } from "../../src/features/history/HistoryNavContext";
import { NavProvider } from "../../src/features/nav/NavContext";
import { SelectionProvider } from "../../src/features/selection/SelectionContext";
import { AppLayout } from "../../src/features/layout/AppLayout";
import type { HistoryEntry, RecordingResult, StartRecordingOptions, TranscribeRequest, TranscribeResponse } from "../../src/lib/tauri";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

const onDragDropEvent = vi.fn(() => Promise.resolve(() => {}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent }),
}));

const open = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => open(...args),
}));

// RecordingWaveform.tsx's own listen(RECORDING_LEVEL_EVENT, ...) subscription
// -- same handler-registry mock convention as useMenuEvents.test.tsx.
type LevelHandler = (event: { payload: unknown }) => void;
const levelHandlers = new Map<string, LevelHandler>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, handler: LevelHandler) => {
    levelHandlers.set(event, handler);
    return Promise.resolve(() => levelHandlers.delete(event));
  }),
}));

function QueueProbe() {
  const { items, remove } = useQueue();
  return <>
    <button type="button" onClick={() => items[0] && remove(items[0].id)}>remove-first</button>
    <span data-testid="queue-text">{items[0]?.result?.text}</span>
  </>;
}

function HistoryProbe() {
  const { items } = useHistory();
  return <span data-testid="history-text">{items.find((item) => item.id === 4)?.transcriptText}</span>;
}

function renderView(
  transcribeFn: (request: TranscribeRequest) => Promise<TranscribeResponse> = () =>
    Promise.resolve({ text: "", rendered: "" }),
  recordingFns: {
    startRecordingFn?: (options: StartRecordingOptions) => Promise<void>;
    stopRecordingFn?: () => Promise<RecordingResult>;
  } = {},
  listHistoryFn: () => Promise<HistoryEntry[]> = async () => [],
) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <DisplayPreferencesProvider>
          <VoiceInputSettingsProvider>
            <NavProvider>
              <HistoryNavProvider>
                <SelectionProvider>
                  <QueueProvider transcribeFn={transcribeFn}>
                    <RecordingProvider {...recordingFns}>
                      <HistoryProvider listHistoryFn={listHistoryFn}>
                        <AppLayout preferencesOpen={false} onOpenPreferences={() => {}} onOpenSearch={() => {}} />
                        <QueueProbe />
                        <HistoryProbe />
                      </HistoryProvider>
                    </RecordingProvider>
                  </QueueProvider>
                </SelectionProvider>
              </HistoryNavProvider>
            </NavProvider>
          </VoiceInputSettingsProvider>
        </DisplayPreferencesProvider>
      </ThemeProvider>
    </I18nProvider>,
  );
}

describe("QueueView", () => {
  beforeEach(() => {
    invoke.mockImplementation((command: string) => Promise.resolve(command === "audio_file_exists" ? true : []));
  });
  afterEach(() => {
    open.mockReset();
    invoke.mockReset();
    levelHandlers.clear();
    vi.restoreAllMocks();
  });

  it("renders the sidebar nav and the empty-queue state", () => {
    renderView();
    expect(screen.getByText("Voice Transcript")).toBeDefined();
    expect(screen.getByRole("button", { name: "Queue" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "History" }).getAttribute("aria-current")).toBeNull();
    expect(screen.getByText("No files yet")).toBeDefined();
  });

  it("switching to the History nav item responds immediately, even with zero history entries", async () => {
    renderView();

    fireEvent.click(screen.getByRole("button", { name: "History" }));

    expect(screen.getByRole("button", { name: "History" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByText("No files yet")).toBeNull();
    await waitFor(() => expect(screen.getByText("No history yet")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(screen.getByText("No files yet")).toBeDefined();
  });

  it("opening a queue transcript hides the mounted list and closing restores its scroll", async () => {
    open.mockResolvedValue(["/audio/a.m4a"]);
    renderView(async () => ({ text: "hello world", rendered: "hello world", id: 4 }));
    fireEvent.click(screen.getByRole("button", { name: "Add files" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "View" })).toBeDefined());
    const list = document.querySelector("main.queue") as HTMLElement;
    list.scrollTop = 80;
    const row = list.querySelector(".row");
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(list.hidden).toBe(true);
    expect(list.querySelector(".row")).toBe(row);
    expect(screen.getByRole("main", { name: "a.m4a" }).textContent).toContain("hello world");
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(list.hidden).toBe(false);
    expect(list.scrollTop).toBe(80);
  });

  it("renames from a queue reader and updates the queue row after history succeeds", async () => {
    open.mockResolvedValue(["/audio/a.m4a"]);
    invoke.mockImplementation((command: string) => Promise.resolve(command === "update_history_title" ? { id: 4, title: "Minutes" } : command === "audio_file_exists" ? true : []));
    renderView(async () => ({ text: "hello", rendered: "hello", id: 4 }));
    fireEvent.click(screen.getByRole("button", { name: "Add files" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "View" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(screen.getByRole("button", { name: "Rename: a.m4a" }));
    const input = screen.getByRole("textbox", { name: "Rename" });
    fireEvent.change(input, { target: { value: "Minutes" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("update_history_title", { id: 4, title: "Minutes" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(document.querySelector("main.queue .filename")?.textContent).toBe("Minutes");
  });

  it("transcript edits update matching Queue and History entries", async () => {
    const history: HistoryEntry = {
      id: 4, sourceFileName: "/audio/a.m4a", startedAt: new Date("2026-11-02T00:00:00Z"),
      model: "whisper-large-v3-turbo", formats: ["txt"], status: "success", transcriptText: "hello world", noteCount: 0,
    };
    invoke.mockResolvedValue({ transcriptText: "world", notes: [], undo: { start: 0, removedText: "hello ", resultLength: 5, notes: [], segments: [] } });
    open.mockResolvedValue(["/audio/a.m4a"]);
    renderView(async () => ({ text: "hello world", rendered: "hello world", id: 4 }), {}, async () => [history]);
    fireEvent.click(screen.getByRole("button", { name: "Add files" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "View" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    const paragraph = document.querySelector(".reader-text")!;
    const range = document.createRange();
    range.setStart(paragraph.firstChild!, 0);
    range.setEnd(paragraph.firstChild!, 5);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    fireEvent.contextMenu(paragraph);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(screen.getByTestId("queue-text").textContent).toBe("world");
    expect(screen.getByTestId("history-text").textContent).toBe("world");
  });

  it("History View opens the same reader and returns to its mounted list", async () => {
    const entry: HistoryEntry = {
      id: 7, sourceFileName: "/audio/history.m4a", startedAt: new Date("2026-07-13T00:00:00Z"),
      model: "whisper-large-v3-turbo", formats: ["txt"], status: "success",
      transcriptText: "history text", noteCount: 0,
    };
    renderView(undefined, {}, async () => [entry]);
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "View" })).toBeDefined());
    const list = document.querySelector("main.queue") as HTMLElement;
    const row = list.querySelector(".row");
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(list.hidden).toBe(true);
    expect(screen.getByRole("main", { name: "history.m4a" }).textContent).toContain("history text");
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(list.hidden).toBe(false);
    expect(list.querySelector(".row")).toBe(row);
  });

  it("falls back to the queue list if its open item disappears", async () => {
    open.mockResolvedValue(["/audio/a.m4a"]);
    renderView(async () => ({ text: "hello world", rendered: "hello world", id: 4 }));
    fireEvent.click(screen.getByRole("button", { name: "Add files" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "View" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(screen.getByText("remove-first"));
    expect((document.querySelector("main.queue") as HTMLElement).hidden).toBe(false);
    expect(screen.queryByRole("main", { name: "a.m4a" })).toBeNull();
  });

  it("Add files picks paths via the native dialog and queues them", async () => {
    open.mockResolvedValue(["/audio/a.m4a", "/audio/b.m4a"]);
    renderView();

    fireEvent.click(screen.getByRole("button", { name: "Add files" }));

    await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());
    expect(screen.getByText("b.m4a")).toBeDefined();
    expect(screen.queryByText("No files yet")).toBeNull();
  });

  it("does nothing when the native dialog is cancelled", async () => {
    open.mockResolvedValue(null);
    renderView();

    fireEvent.click(screen.getByRole("button", { name: "Add files" }));

    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(screen.getByText("No files yet")).toBeDefined();
  });

  // 2026-09-30, user-requested: the live level meter subscribes only while
  // a recording is actually in progress. Clicks the SAME sidebar toggle
  // button element both times (its accessible name flips between "Start
  // recording"/"Stop recording") rather than re-querying by name the
  // second time -- once recording starts, the recording bar's own Stop
  // link shares that exact same accessible name, so a fresh
  // getByRole("button", { name: "Stop recording" }) would ambiguously
  // match two elements.
  it("the recording bar's level meter subscribes while recording and unsubscribes on stop", async () => {
    levelHandlers.clear();
    renderView(undefined, {
      startRecordingFn: vi.fn(async () => {}),
      stopRecordingFn: vi.fn(async () => ({ path: "/recordings/r.wav", durationSeconds: 1, silentSources: [] })),
    });

    // jsdom has no real canvas; RecordingWaveform's own draw effect
    // otherwise logs "Not implemented: HTMLCanvasElement's getContext()"
    // noise -- this test only cares about the subscription lifecycle.
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(null);

    const recordToggle = screen.getByRole("button", { name: "Start recording" });
    expect(levelHandlers.has("recording-level")).toBe(false);

    fireEvent.click(recordToggle);
    await waitFor(() => expect(levelHandlers.has("recording-level")).toBe(true));

    fireEvent.click(recordToggle);
    await waitFor(() => expect(levelHandlers.has("recording-level")).toBe(false));

    getContextSpy.mockRestore();
  });

  it("shows and hides the microphone unavailable warning in the recording bar", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    renderView(undefined, { startRecordingFn: vi.fn(async () => {}) });
    fireEvent.click(screen.getByRole("button", { name: "Start recording" }));
    await waitFor(() => expect(screen.getByText("Recording")).toBeDefined());

    await act(async () => {
      levelHandlers.get("recording-mic-unavailable")?.({ payload: true });
    });
    expect(screen.getByText("Microphone not found. Recording continues and resumes the microphone when it is available.")).toBeDefined();

    await act(async () => {
      levelHandlers.get("recording-mic-unavailable")?.({ payload: false });
    });
    expect(screen.queryByText("Microphone not found. Recording continues and resumes the microphone when it is available.")).toBeNull();
  });

  it("uses separate input and output silence warnings", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    renderView(undefined, { startRecordingFn: vi.fn(async () => {}) });
    fireEvent.click(screen.getByRole("button", { name: "Start recording" }));
    await waitFor(() => expect(levelHandlers.has("recording-source-silence")).toBe(true));

    await act(async () => {
      levelHandlers.get("recording-source-silence")?.({ payload: { label: "microphone", silent: true } });
    });
    expect(screen.getByText("No sound from the microphone -- check the input device.")).toBeDefined();
    expect(screen.queryByText("No sound from System audio -- check the output device.")).toBeNull();

    await act(async () => {
      levelHandlers.get("recording-source-silence")?.({ payload: { label: "system audio", silent: true } });
    });
    expect(screen.getByText("No sound from System audio -- check the output device.")).toBeDefined();

    await act(async () => {
      levelHandlers.get("recording-source-silence")?.({ payload: { label: "microphone", silent: false } });
    });
    expect(screen.queryByText("No sound from the microphone -- check the input device.")).toBeNull();
    expect(screen.getByText("No sound from System audio -- check the output device.")).toBeDefined();
  });
});
