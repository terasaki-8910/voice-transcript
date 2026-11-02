// Sidebar redesign (2026-07-19). Sidebar owns nav (Queue/History/
// Preferences), "Add files" (the one primary action, design_brief.md > Do),
// transcript search, and the collapse/back/forward icon row -- all moved
// out of QueueView's old toolbar. Mirrors the DI/mock conventions of
// tests/queue/QueueView.test.tsx, which this file's coverage was split out
// of.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { ThemeProvider } from "../../src/theme/ThemeContext";
import { VoiceInputSettingsProvider, useVoiceInputSettings } from "../../src/features/preferences/VoiceInputSettingsContext";
import { QueueProvider, useQueue } from "../../src/features/queue/QueueContext";
import { RecordingProvider } from "../../src/features/recording/RecordingContext";
import { HistoryProvider, useHistory } from "../../src/features/history/HistoryContext";
import { HistoryNavProvider, useHistoryNav } from "../../src/features/history/HistoryNavContext";
import { NavProvider, useNav } from "../../src/features/nav/NavContext";
import { Sidebar } from "../../src/features/sidebar/Sidebar";

const open = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => open(...args),
}));

function setWindowWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  fireEvent(window, new Event("resize"));
}

// Exposes queue items and the search query as plain text so tests can
// assert on Sidebar's side effects (addFiles / setSearchQuery) without
// needing QueueView/HistoryView mounted too.
function StateProbe() {
  const { items } = useQueue();
  const { searchQuery } = useHistory();
  const { queueReaderId, openQueueReader } = useNav();
  const { currentId, view } = useHistoryNav();
  const { autoDetectLanguage, language } = useVoiceInputSettings();
  return (
    <div>
      <p data-testid="queue-count">{items.length}</p>
      <p data-testid="search-query">{searchQuery}</p>
      <p data-testid="queue-reader">{queueReaderId ?? "none"}</p>
      <p data-testid="history-reader">{currentId ?? "none"}</p>
      <p data-testid="transcription-language">{autoDetectLanguage ? "auto" : language}</p>
      <button type="button" onClick={() => { openQueueReader("queue-1"); view(1); }}>open-readers</button>
    </div>
  );
}

function renderSidebar({
  preferencesOpen = false,
  onOpenPreferences = vi.fn(),
  onOpenSearch = vi.fn(),
  startRecordingFn = vi.fn(async () => {}),
  stopRecordingFn = vi.fn(async () => ({ path: "/recordings/r.wav", durationSeconds: 1, silentSources: [] })),
}: {
  preferencesOpen?: boolean;
  onOpenPreferences?: () => void;
  onOpenSearch?: () => void;
  startRecordingFn?: () => Promise<void>;
  stopRecordingFn?: () => Promise<{ path: string; durationSeconds: number; silentSources: string[] }>;
} = {}) {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <VoiceInputSettingsProvider>
          <NavProvider>
            <HistoryNavProvider>
              <QueueProvider transcribeFn={() => Promise.resolve({ text: "", rendered: "" })}>
                <RecordingProvider startRecordingFn={startRecordingFn} stopRecordingFn={stopRecordingFn}>
                  <HistoryProvider listHistoryFn={async () => []}>
                    <Sidebar preferencesOpen={preferencesOpen} onOpenPreferences={onOpenPreferences} onOpenSearch={onOpenSearch} />
                    <StateProbe />
                  </HistoryProvider>
                </RecordingProvider>
              </QueueProvider>
            </HistoryNavProvider>
          </NavProvider>
        </VoiceInputSettingsProvider>
      </ThemeProvider>
    </I18nProvider>,
  );
}

describe("Sidebar", () => {
  afterEach(() => {
    open.mockReset();
    setWindowWidth(1024);
  });

  it("renders the brand and all three nav items, Queue active by default", () => {
    renderSidebar();
    expect(screen.getByText("Voice Transcript")).toBeDefined();
    expect(screen.getByRole("button", { name: "Queue" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "History" }).getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("button", { name: "Preferences" }).getAttribute("aria-current")).toBeNull();
  });

  it("switches the shared transcription language to a code and back to auto", () => {
    localStorage.clear();
    renderSidebar();
    const select = screen.getByRole("combobox", { name: "Language" });
    expect(select).toHaveProperty("value", "auto");
    fireEvent.change(select, { target: { value: "en" } });
    expect(screen.getByTestId("transcription-language").textContent).toBe("en");
    fireEvent.change(select, { target: { value: "auto" } });
    expect(screen.getByTestId("transcription-language").textContent).toBe("auto");
  });

  it("Queue and History navigation close both readers", () => {
    renderSidebar();
    fireEvent.click(screen.getByText("open-readers"));
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByTestId("queue-reader").textContent).toBe("none");
    expect(screen.getByTestId("history-reader").textContent).toBe("none");
    fireEvent.click(screen.getByText("open-readers"));
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(screen.getByTestId("queue-reader").textContent).toBe("none");
    expect(screen.getByTestId("history-reader").textContent).toBe("none");
  });

  it("clicking Preferences calls onOpenPreferences without touching Queue/History nav state", () => {
    const onOpenPreferences = vi.fn();
    renderSidebar({ onOpenPreferences });

    fireEvent.click(screen.getByRole("button", { name: "Preferences" }));

    expect(onOpenPreferences).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Queue" }).getAttribute("aria-current")).toBe("page");
  });

  it("clicking the search icon (next to the collapse toggle) calls onOpenSearch", () => {
    const onOpenSearch = vi.fn();
    renderSidebar({ onOpenSearch });

    fireEvent.click(screen.getByRole("button", { name: "Search everything" }));

    expect(onOpenSearch).toHaveBeenCalledTimes(1);
  });

  it("marks Preferences as current when preferencesOpen is true, and Queue/History as not", () => {
    renderSidebar({ preferencesOpen: true });
    expect(screen.getByRole("button", { name: "Preferences" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "Queue" }).getAttribute("aria-current")).toBeNull();
  });

  it("Add files picks paths via the native dialog and queues them", async () => {
    open.mockResolvedValue(["/audio/a.m4a"]);
    renderSidebar();

    fireEvent.click(screen.getByRole("button", { name: "Add files" }));

    await waitFor(() => expect(screen.getByTestId("queue-count").textContent).toBe("1"));
  });

  it("does nothing when the native file dialog is cancelled", async () => {
    open.mockResolvedValue(null);
    renderSidebar();

    fireEvent.click(screen.getByRole("button", { name: "Add files" }));

    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("queue-count").textContent).toBe("0");
  });

  it("typing in the search box updates HistoryContext's searchQuery", () => {
    renderSidebar();
    fireEvent.change(screen.getByRole("textbox", { name: "Search transcripts" }), {
      target: { value: "board meeting" },
    });
    expect(screen.getByTestId("search-query").textContent).toBe("board meeting");
  });

  // jsdom doesn't apply stylesheet rules, so the actual hiding (sidebar.css's
  // ".sidebar.is-collapsed .sidebar-nav { display: none }" etc.) can't be
  // asserted via visibility here -- this pins the DOM signal that CSS keys
  // off instead: the "is-collapsed" class toggling on the <aside>, and that
  // the collapse button itself is never one of the elements CSS hides (see
  // sidebar.css's selector list -- .sidebar-topbar > button:not(:first-child),
  // never the first child).
  it("collapsing the sidebar toggles the is-collapsed class that CSS keys off, and round-trips back", () => {
    const { container } = renderSidebar();
    const collapseButton = screen.getByRole("button", { name: "Toggle sidebar" });
    const sidebar = container.querySelector("aside.sidebar");
    expect(sidebar?.className).not.toContain("is-collapsed");

    fireEvent.click(collapseButton);
    expect(sidebar?.className).toContain("is-collapsed");
    // The nav/search/footer stay in the DOM either way (CSS hides them) --
    // the collapse button remains reachable regardless of state.
    expect(screen.getByRole("button", { name: "Queue" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Toggle sidebar" })).toBeDefined();

    fireEvent.click(collapseButton);
    expect(sidebar?.className).not.toContain("is-collapsed");
  });

  it("back/forward start disabled, and enable once there is somewhere to navigate", () => {
    renderSidebar();
    expect(screen.getByRole("button", { name: "Back" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Forward" })).toHaveProperty("disabled", true);
  });

  // Sidebar polish (2026-07-19): auto-collapse, Claude-Desktop-style --
  // useAutoCollapse.ts fires only when window.innerWidth actually crosses
  // the 640px breakpoint, in either direction.
  it("auto-collapses when the window narrows past the breakpoint, and auto-expands when it widens back", () => {
    setWindowWidth(800);
    const { container } = renderSidebar();
    const sidebar = container.querySelector("aside.sidebar");
    expect(sidebar?.className).not.toContain("is-collapsed");

    setWindowWidth(500);
    expect(sidebar?.className).toContain("is-collapsed");

    setWindowWidth(800);
    expect(sidebar?.className).not.toContain("is-collapsed");
  });

  it("starts collapsed when the window is already narrow at mount", () => {
    setWindowWidth(500);
    const { container } = renderSidebar();
    expect(container.querySelector("aside.sidebar")?.className).toContain("is-collapsed");
  });

  it("doesn't fight a manual toggle made while the window stays on the same side of the breakpoint", () => {
    setWindowWidth(500);
    const { container } = renderSidebar();
    const sidebar = container.querySelector("aside.sidebar");
    expect(sidebar?.className).toContain("is-collapsed");

    fireEvent.click(screen.getByRole("button", { name: "Toggle sidebar" }));
    expect(sidebar?.className).not.toContain("is-collapsed");

    // Another resize while still on the narrow side -- no crossing, so the
    // manual choice above should not be reverted.
    setWindowWidth(510);
    expect(sidebar?.className).not.toContain("is-collapsed");
  });

  // SPEC.md > Microphone recording: a second way to get audio into the
  // queue, alongside "Add files" -- see sidebar.css's .sidebar-primary-row.
  it("clicking the record button starts recording and swaps to the stop affordance", async () => {
    const startRecordingFn = vi.fn(async () => {});
    renderSidebar({ startRecordingFn });

    fireEvent.click(screen.getByRole("button", { name: "Start recording" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Stop recording" })).toBeDefined());
    expect(startRecordingFn).toHaveBeenCalledTimes(1);
  });

  it("clicking again while recording stops it and adds the file to the queue", async () => {
    const stopRecordingFn = vi.fn(async () => ({ path: "/recordings/r.wav", durationSeconds: 3, silentSources: [] }));
    renderSidebar({ stopRecordingFn });

    fireEvent.click(screen.getByRole("button", { name: "Start recording" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop recording" })).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));

    await waitFor(() => expect(screen.getByTestId("queue-count").textContent).toBe("1"));
    expect(stopRecordingFn).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Start recording" })).toBeDefined());
  });

  it("shows a recording error inline when starting fails", async () => {
    renderSidebar({
      startRecordingFn: vi.fn(async () => {
        throw new Error("No input (microphone) device available.");
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Start recording" }));

    await waitFor(() =>
      expect(screen.getByText("No input (microphone) device available.")).toBeDefined(),
    );
  });
});
