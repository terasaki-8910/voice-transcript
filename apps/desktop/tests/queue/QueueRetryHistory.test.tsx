import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { DisplayPreferencesProvider } from "../../src/features/preferences/DisplayPreferencesContext";
import { VoiceInputSettingsProvider } from "../../src/features/preferences/VoiceInputSettingsContext";
import { QueueProvider, useQueue } from "../../src/features/queue/QueueContext";
import { QueueRow } from "../../src/features/queue/QueueRow";
import { HistoryProvider, useHistory } from "../../src/features/history/HistoryContext";
import { NavProvider } from "../../src/features/nav/NavContext";
import { SelectionProvider } from "../../src/features/selection/SelectionContext";
import type { HistoryEntry, TranscribeRequest, TranscribeResponse } from "../../src/lib/tauri";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));

function entry(id: number, status: HistoryEntry["status"], startedAt: number): HistoryEntry {
  return { id, sourceFileName: "/audio/a.wav", startedAt: new Date(startedAt), model: "m", formats: ["txt"], status, noteCount: 0 };
}

function Rows() {
  const queue = useQueue();
  const history = useHistory();
  return <>
    <span data-testid="history-status">{history.status}</span>
    <button type="button" onClick={() => queue.addFiles(["/audio/a.wav"])}>add</button>
    <button type="button" onClick={() => queue.retryHistoryEntry({ filePath: "/audio/a.wav", fileName: "a.wav", replaceId: 7 })}>redo</button>
    {queue.items.map((item) => <QueueRow key={item.id} item={item} />)}
  </>;
}

function Harness({ history, transcribeFn }: {
  history: HistoryEntry[];
  transcribeFn: (request: TranscribeRequest) => Promise<TranscribeResponse>;
}) {
  return <I18nProvider><DisplayPreferencesProvider><VoiceInputSettingsProvider><SelectionProvider><NavProvider>
    <QueueProvider transcribeFn={transcribeFn} subscribeProgressFn={async () => () => {}}>
      <HistoryProvider listHistoryFn={async () => history}><Rows /></HistoryProvider>
    </QueueProvider>
  </NavProvider></SelectionProvider></VoiceInputSettingsProvider></DisplayPreferencesProvider></I18nProvider>;
}

describe("QueueRow retry history selection", () => {
  beforeEach(() => localStorage.clear());

  it("retries into the newest history row when it is failed", async () => {
    const requests: TranscribeRequest[] = [];
    render(<Harness history={[entry(2, "failed", 2000), entry(1, "success", 1000)]}
      transcribeFn={(request) => { requests.push(request); return Promise.reject(new Error("failed")); }} />);
    await waitFor(() => expect(screen.getByTestId("history-status").textContent).toBe("ready"));
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].replaceId).toBe(2);
  });

  it("hides Retry when the newest history row is successful", async () => {
    render(<Harness history={[entry(5, "success", 5000), entry(4, "failed", 4000)]}
      transcribeFn={() => Promise.reject(new Error("failed"))} />);
    await waitFor(() => expect(screen.getByTestId("history-status").textContent).toBe("ready"));
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(screen.getByText("Failed")).toBeDefined());
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("shows Retry without a replaceId when there is no history row", async () => {
    const requests: TranscribeRequest[] = [];
    render(<Harness history={[]}
      transcribeFn={(request) => { requests.push(request); return Promise.reject(new Error("failed")); }} />);
    await waitFor(() => expect(screen.getByTestId("history-status").textContent).toBe("ready"));
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].replaceId).toBeUndefined();
  });

  it("keeps the same replaceId even when the newest history row is successful", async () => {
    const requests: TranscribeRequest[] = [];
    render(<Harness history={[entry(8, "success", 8000), entry(7, "failed", 7000)]}
      transcribeFn={(request) => { requests.push(request); return Promise.reject(new Error("failed")); }} />);
    await waitFor(() => expect(screen.getByTestId("history-status").textContent).toBe("ready"));
    fireEvent.click(screen.getByText("redo"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests.map((request) => request.replaceId)).toEqual([7, 7]);
  });
});
