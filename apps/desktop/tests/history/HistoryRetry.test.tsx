import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { DisplayPreferencesProvider } from "../../src/features/preferences/DisplayPreferencesContext";
import { VoiceInputSettingsProvider } from "../../src/features/preferences/VoiceInputSettingsContext";
import { QueueProvider, useQueue } from "../../src/features/queue/QueueContext";
import { HistoryProvider } from "../../src/features/history/HistoryContext";
import { AudioPresenceProvider } from "../../src/features/audio/AudioPresenceContext";
import { NavProvider } from "../../src/features/nav/NavContext";
import { HistoryNavProvider } from "../../src/features/history/HistoryNavContext";
import { SelectionProvider } from "../../src/features/selection/SelectionContext";
import { HistoryView } from "../../src/features/history/HistoryView";
import type { HistoryEntry, TranscribeRequest, TranscribeResponse } from "../../src/lib/tauri";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: vi.fn(), save: vi.fn() }));

function failed(id: number, path = "/audio/a.wav", startedAt = new Date(id * 1000)): HistoryEntry {
  return { id, sourceFileName: path, startedAt, model: "old", formats: ["txt"], status: "failed", noteCount: 0 };
}

function success(id: number): HistoryEntry {
  return { ...failed(id), status: "success", transcriptText: "existing transcript" };
}

function SeedBusy() {
  const { addFiles } = useQueue();
  return <button type="button" onClick={() => addFiles(["/audio/other.wav"])}>seed busy</button>;
}

function StartReplacement({ replaceId }: { replaceId: number }) {
  const queue = useQueue();
  const replacement = [...queue.items].reverse().find((item) => item.replaceId === replaceId);
  return <>
    <button type="button" onClick={() => queue.retryHistoryEntry({
      filePath: "/audio/a.wav", fileName: "a.wav", replaceId,
    })}>start replacement</button>
    <span data-testid="replacement-status">{replacement?.status ?? "none"}</span>
  </>;
}

function Harness({
  entries,
  exists = () => true,
  transcribeFn = () => new Promise<TranscribeResponse>(() => {}),
  seed = false,
  replacementId,
}: {
  entries: HistoryEntry[];
  exists?: (path: string) => boolean;
  transcribeFn?: (request: TranscribeRequest) => Promise<TranscribeResponse>;
  seed?: boolean;
  replacementId?: number;
}) {
  return <I18nProvider><DisplayPreferencesProvider><VoiceInputSettingsProvider>
    <QueueProvider transcribeFn={transcribeFn} subscribeProgressFn={async () => () => {}}>
      <HistoryProvider listHistoryFn={async () => entries}>
        <AudioPresenceProvider checkFn={async (paths) => paths.map(exists)}>
          <NavProvider><HistoryNavProvider><SelectionProvider>
            {seed && <SeedBusy />}
            {replacementId !== undefined && <StartReplacement replaceId={replacementId} />}
            <HistoryView />
          </SelectionProvider></HistoryNavProvider></NavProvider>
        </AudioPresenceProvider>
      </HistoryProvider>
    </QueueProvider>
  </VoiceInputSettingsProvider></DisplayPreferencesProvider></I18nProvider>;
}

describe("History failed retry and audio reveal", () => {
  beforeEach(() => { invoke.mockReset(); localStorage.clear(); });

  it("retries from audio with replaceId and the current settings language", async () => {
    const requests: TranscribeRequest[] = [];
    render(<Harness entries={[failed(7)]} transcribeFn={(request) => { requests.push(request); return new Promise(() => {}); }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({ filePath: "/audio/a.wav", replaceId: 7, language: undefined });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("Transcribing")).toBeDefined();
  });

  it("shows Queued when another file is already transcribing", async () => {
    const requests: TranscribeRequest[] = [];
    render(<Harness seed entries={[failed(7)]} transcribeFn={(request) => { requests.push(request); return new Promise(() => {}); }} />);
    fireEvent.click(screen.getByText("seed busy"));
    await waitFor(() => expect(requests).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText("Queued")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("shows the failed replacement error on its history row", async () => {
    render(<Harness entries={[failed(7)]} transcribeFn={() => Promise.reject(new Error("redo failed"))} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("redo failed")).toBeDefined());
  });

  it("keeps a success row Done while its replacement is running", async () => {
    render(<Harness entries={[success(7)]} replacementId={7} />);
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByText("start replacement"));
    await waitFor(() => expect(screen.getByTestId("replacement-status").textContent).toBe("transcribing"));
    expect(screen.getByText("Done")).toBeDefined();
    expect(screen.queryByText("Transcribing")).toBeNull();
  });

  it("keeps a success row Done and hides a failed replacement error", async () => {
    render(<Harness entries={[success(7)]} replacementId={7}
      transcribeFn={() => Promise.reject(new Error("success redo failed"))} />);
    await waitFor(() => expect(screen.getByText("Done")).toBeDefined());
    fireEvent.click(screen.getByText("start replacement"));
    await waitFor(() => expect(screen.getByTestId("replacement-status").textContent).toBe("failed"));
    expect(screen.getByText("Done")).toBeDefined();
    expect(screen.queryByText("success redo failed")).toBeNull();
  });

  it("hides Retry and the folder button when audio is missing, while preserving alignment", async () => {
    const { container } = render(<Harness entries={[failed(7)]} exists={() => false} />);
    await waitFor(() => expect(screen.getByText("Failed")).toBeDefined());
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Show in/ })).toBeNull();
    expect(container.querySelector(".icon-slot")).not.toBeNull();
  });

  it("reveals audio and reports a reveal failure in the row", async () => {
    invoke.mockRejectedValue(new Error("file vanished"));
    render(<Harness entries={[failed(7)]} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /Show in/ })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: /Show in/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("reveal_audio_file", { path: "/audio/a.wav" }));
    expect(await screen.findByText("file vanished")).toBeDefined();
  });

  it("bulk retry chooses only the newest eligible row per path and disables when none qualify", async () => {
    const requests: TranscribeRequest[] = [];
    const entries = [failed(1, "/audio/a.wav", new Date(1000)), failed(2, "/audio/a.wav", new Date(2000)), failed(3, "/audio/missing.wav")];
    const { unmount } = render(<Harness entries={entries} exists={(path) => !path.includes("missing")}
      transcribeFn={(request) => { requests.push(request); return new Promise(() => {}); }} />);
    await waitFor(() => expect(screen.getAllByRole("checkbox", { name: "Select entry" })).toHaveLength(3));
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    const bulkRetry = screen.getByRole("button", { name: "Retry failed entries" });
    expect(bulkRetry).toHaveProperty("disabled", false);
    fireEvent.click(bulkRetry);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].replaceId).toBe(2);
    unmount();

    render(<Harness entries={[failed(4, "/audio/missing.wav")]} exists={() => false} />);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Select entry" })).toBeDefined());
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(screen.getByRole("button", { name: "Retry failed entries" })).toHaveProperty("disabled", true);
  });
});
