// F17 (gui-queue). Pins QueueRow's status chip mapping, the "View" expand
// for done items, and the "Retry" action for failed items. Driven through a
// real QueueProvider (injectable transcribeFn) rather than a hand-built
// item prop, so the status transitions match what QueueContext actually
// produces.
//
// Post-integration fix batch (2026-07-13): pins the per-row Export button,
// which calls pickSavePath (-> @tauri-apps/plugin-dialog's save()) and
// exportTranscript (-> invoke()) directly -- both mocked at the module
// level since QueueRow has no injectable seam for them (consistent with
// how other direct Tauri API calls are mocked elsewhere in this suite).
import { describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { DisplayPreferencesProvider } from "../../src/features/preferences/DisplayPreferencesContext";
import { VoiceInputSettingsProvider } from "../../src/features/preferences/VoiceInputSettingsContext";
import { QueueProvider, useQueue } from "../../src/features/queue/QueueContext";
import { NavProvider, useNav } from "../../src/features/nav/NavContext";
import { QueueRow } from "../../src/features/queue/QueueRow";
import { SelectionProvider } from "../../src/features/selection/SelectionContext";
import type { TranscribeProgress, TranscribeRequest, TranscribeResponse } from "../../src/lib/tauri";

const save = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...args: unknown[]) => save(...args),
}));

const invoke = vi.fn();
const writeTextMock = vi.fn();
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: (...args: unknown[]) => writeTextMock(...args) }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

function RowHarness({
  transcribeFn,
  subscribeProgressFn,
}: {
  transcribeFn: (request: TranscribeRequest) => Promise<TranscribeResponse>;
  subscribeProgressFn?: (handler: (progress: TranscribeProgress) => void) => Promise<() => void>;
}) {
  return (
    <I18nProvider>
      <DisplayPreferencesProvider>
        <VoiceInputSettingsProvider>
          <SelectionProvider>
            <NavProvider>
            <QueueProvider transcribeFn={transcribeFn} subscribeProgressFn={subscribeProgressFn}>
              <RowList />
            </QueueProvider>
            </NavProvider>
          </SelectionProvider>
        </VoiceInputSettingsProvider>
      </DisplayPreferencesProvider>
    </I18nProvider>
  );
}

function RowList() {
  const { items, addFiles, setNoteCount } = useQueue();
  const { queueReaderId, closeQueueReader } = useNav();
  return (
    <div>
      <button type="button" onClick={() => addFiles(["/audio/a.m4a"])}>
        add
      </button>
      <span data-testid="reader-id">{queueReaderId ?? "none"}</span>
      <button type="button" onClick={closeQueueReader}>close-reader</button>
      <button type="button" onClick={() => items[0] && setNoteCount(items[0].id, 1)}>set-note-count</button>
      {items.map((item) => (
        <QueueRow key={item.id} item={item} />
      ))}
    </div>
  );
}

describe("QueueRow", () => {
  it("a done item opens its reader without an inline preview", async () => {
    render(<RowHarness transcribeFn={() => Promise.resolve({ text: "hello world", rendered: "hello world" })} />);
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(screen.getByTestId("reader-id").textContent).not.toBe("none");
    expect(screen.queryByText("hello world")).toBeNull();
    expect(screen.getByRole("button", { name: "View" })).toBeDefined();
    fireEvent.click(screen.getByText("close-reader"));
    expect(screen.getByTestId("reader-id").textContent).toBe("none");
  });

  it("a done item whose history write was deferred says so; otherwise the notice is absent", async () => {
    const { unmount } = render(
      <RowHarness
        transcribeFn={() => Promise.resolve({ text: "hi", rendered: "hi", historyPending: true })}
      />,
    );
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    expect(screen.getByText(/isn't in History yet/)).toBeDefined();
    unmount();

    render(<RowHarness transcribeFn={() => Promise.resolve({ text: "hi", rendered: "hi" })} />);
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    expect(screen.queryByText(/isn't in History yet/)).toBeNull();
  });

  it("a failed item shows the Failed chip, its error, and can be retried", async () => {
    let attempt = 0;
    render(
      <RowHarness
        transcribeFn={() => {
          attempt += 1;
          return attempt === 1 ? Promise.reject(new Error("network down")) : Promise.resolve({ text: "ok", rendered: "ok" });
        }}
      />,
    );
    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(screen.getByText("Failed")).toBeDefined());
    expect(screen.getByText("network down")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
  });

  it("Copy with notes fetches notes only after the menu action", async () => {
    invoke.mockReset();
    writeTextMock.mockReset();
    writeTextMock.mockResolvedValue(undefined);
    render(<RowHarness transcribeFn={() => Promise.resolve({ text: "hello world", rendered: "hello world", id: 10 })} />);
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByText("set-note-count"));
    expect(invoke).not.toHaveBeenCalledWith("list_notes", { transcriptionId: 10 });
    invoke.mockResolvedValueOnce([{
      id: 5, transcriptionId: 10, startOffset: 0, endOffset: 5, quotedText: "hello",
      note: "greeting", createdAt: "2026-09-25T00:00:00.000Z", updatedAt: "2026-09-25T00:00:00.000Z",
    }]);
    fireEvent.click(screen.getByRole("button", { name: "Copy transcript" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy with notes" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("list_notes", { transcriptionId: 10 }));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining("greeting")));
  });

  it("Export picks a save path and writes the transcript directly, without needing View first", async () => {
    save.mockResolvedValue("/tmp/a.m4a.txt");
    invoke.mockResolvedValue(undefined);
    render(<RowHarness transcribeFn={() => Promise.resolve({ text: "hello world", rendered: "hello world" })} />);
    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Export" }));

    await waitFor(() => expect(save).toHaveBeenCalledWith({ defaultPath: "a.m4a.txt" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("export_transcript", { path: "/tmp/a.m4a.txt", content: "hello world" }));
  });

  it("Export does nothing when the save dialog is cancelled", async () => {
    save.mockReset();
    invoke.mockReset();
    save.mockResolvedValue(null);
    render(<RowHarness transcribeFn={() => Promise.resolve({ text: "hello world", rendered: "hello world" })} />);
    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Export" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("an Export failure surfaces an error instead of silently doing nothing", async () => {
    save.mockReset();
    invoke.mockReset();
    save.mockResolvedValue("/tmp/a.m4a.txt");
    invoke.mockRejectedValue(new Error("permission denied"));
    render(<RowHarness transcribeFn={() => Promise.resolve({ text: "hello world", rendered: "hello world" })} />);
    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Export" }));

    await waitFor(() => expect(screen.getByText("permission denied")).toBeDefined());
  });

  // User testing feedback, 2026-07-14: a queue with no way to clear
  // finished items just grows forever until restart.
  it("Remove from queue removes a done item from the list", async () => {
    render(<RowHarness transcribeFn={() => Promise.resolve({ text: "hello world", rendered: "hello world" })} />);
    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Remove from queue" }));

    expect(screen.queryByText("Done")).toBeNull();
  });

  it("Remove from queue removes a failed item from the list", async () => {
    render(<RowHarness transcribeFn={() => Promise.reject(new Error("network down"))} />);
    fireEvent.click(screen.getByText("add"));

    await waitFor(() => expect(screen.getByText("Failed")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Remove from queue" }));

    expect(screen.queryByText("Failed")).toBeNull();
  });

  it("a queued or transcribing item has no Remove from queue button yet", () => {
    render(<RowHarness transcribeFn={() => new Promise(() => {})} />);
    fireEvent.click(screen.getByText("add"));

    expect(screen.queryByRole("button", { name: "Remove from queue" })).toBeNull();
  });
});

describe("QueueRow progress", () => {
  it("shows the over-budget notice, then the parts count, then when a rate-limit wait ends", async () => {
    let emit: ((p: TranscribeProgress) => void) | undefined;
    const requests: TranscribeRequest[] = [];
    render(
      <RowHarness
        transcribeFn={(r) => {
          requests.push(r);
          return new Promise<TranscribeResponse>(() => {});
        }}
        subscribeProgressFn={async (handler) => {
          emit = handler;
          return () => {};
        }}
      />,
    );
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(requests).toHaveLength(1));
    const runId = requests[0].runId;

    act(() => {
      emit?.({ runId, event: { type: "over-hourly-budget", audioSeconds: 9000, budgetSeconds: 7200 } });
      emit?.({ runId, event: { type: "chunks-planned", total: 5 } });
      emit?.({ runId, event: { type: "chunk-done", chunk: 1, done: 1, total: 5 } });
    });
    expect(screen.getByText(/150 min of audio is over the free tier's 120 min per hour/)).toBeDefined();
    expect(screen.getByText("1 of 5 parts done")).toBeDefined();

    const resumeAt = new Date(Date.now() + 990_000).toISOString();
    act(() => emit?.({ runId, event: { type: "rate-limit-wait", chunk: 4, total: 5, waitSeconds: 990, resumeAt } }));
    const time = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit" }).format(new Date(resumeAt));
    expect(screen.getByText(`Waiting for Groq's free-tier limit to reset. Resumes around ${time}.`)).toBeDefined();
    expect(screen.queryByText("1 of 5 parts done")).toBeNull();
  });

  // 2026-12-16: the Mac slept through a wait; the row kept saying "Resumes
  // around 12:07" long after 12:07 while the retry was in flight.
  it("says it is resuming once the wait's end time passes, without a new event", async () => {
    let emit: ((p: TranscribeProgress) => void) | undefined;
    const requests: TranscribeRequest[] = [];
    render(
      <RowHarness
        transcribeFn={(r) => {
          requests.push(r);
          return new Promise<TranscribeResponse>(() => {});
        }}
        subscribeProgressFn={async (handler) => {
          emit = handler;
          return () => {};
        }}
      />,
    );
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(requests).toHaveLength(1));
    const runId = requests[0].runId;

    vi.useFakeTimers({ now: Date.parse("2026-12-16T02:20:00.000Z") });
    try {
      const resumeAt = "2026-12-16T03:07:00.000Z";
      act(() => emit?.({ runId, event: { type: "rate-limit-wait", chunk: 2, total: 3, waitSeconds: 2820, resumeAt } }));
      expect(screen.getByText(/Waiting for Groq's free-tier limit to reset/)).toBeDefined();

      // The computer sleeps past the resume time; the interval catches up after waking.
      vi.setSystemTime(Date.parse(resumeAt) + 58 * 60_000);
      act(() => {
        vi.advanceTimersByTime(15_000);
      });
      expect(screen.getByText("The wait for Groq's free-tier limit is over. Resuming transcription.")).toBeDefined();
      expect(screen.queryByText(/Resumes around/)).toBeNull();

      // A new 429 on the retry goes back to stating when it resumes.
      act(() =>
        emit?.({
          runId,
          event: { type: "rate-limit-wait", chunk: 2, total: 3, waitSeconds: 600, resumeAt: new Date(Date.now() + 600_000).toISOString() },
        }),
      );
      expect(screen.getByText(/Resumes around/)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("brings the label up to date as soon as the window regains focus", async () => {
    let emit: ((p: TranscribeProgress) => void) | undefined;
    const requests: TranscribeRequest[] = [];
    render(
      <RowHarness
        transcribeFn={(r) => {
          requests.push(r);
          return new Promise<TranscribeResponse>(() => {});
        }}
        subscribeProgressFn={async (handler) => {
          emit = handler;
          return () => {};
        }}
      />,
    );
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(requests).toHaveLength(1));
    const runId = requests[0].runId;

    vi.useFakeTimers({ now: Date.parse("2026-12-16T02:20:00.000Z") });
    try {
      const resumeAt = "2026-12-16T03:07:00.000Z";
      act(() => emit?.({ runId, event: { type: "rate-limit-wait", chunk: 2, total: 3, waitSeconds: 2820, resumeAt } }));
      vi.setSystemTime(Date.parse(resumeAt) + 1_000);
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(screen.getByText("The wait for Groq's free-tier limit is over. Resuming transcription.")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
