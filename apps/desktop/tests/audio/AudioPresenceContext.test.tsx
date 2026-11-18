import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AudioPresenceProvider, useAudioPresence } from "../../src/features/audio/AudioPresenceContext";
import { HistoryProvider } from "../../src/features/history/HistoryContext";
import { QueueProvider, useQueue } from "../../src/features/queue/QueueContext";
import { VoiceInputSettingsProvider } from "../../src/features/preferences/VoiceInputSettingsContext";
import type { HistoryEntry } from "../../src/lib/tauri";

const rows: HistoryEntry[] = [
  { id: 1, sourceFileName: "/audio/a.wav", startedAt: new Date(), model: "m", formats: ["txt"], status: "failed", noteCount: 0 },
  { id: 2, sourceFileName: "/audio/a.wav", startedAt: new Date(), model: "m", formats: ["txt"], status: "failed", noteCount: 0 },
  { id: 3, sourceFileName: "/audio/b.wav", startedAt: new Date(), model: "m", formats: ["txt"], status: "failed", noteCount: 0 },
];

function Probe() {
  const { audioExists } = useAudioPresence();
  const { addFiles } = useQueue();
  return <><span data-testid="a">{String(audioExists("/audio/a.wav"))}</span>
    <span data-testid="b">{String(audioExists("/audio/b.wav"))}</span>
    <button type="button" onClick={() => addFiles(["/audio/c.wav"])}>add</button></>;
}

function Harness({ checkFn }: { checkFn: (paths: string[]) => Promise<boolean[]> }) {
  return <VoiceInputSettingsProvider>
    <QueueProvider transcribeFn={() => new Promise(() => {})} subscribeProgressFn={async () => () => {}}>
      <HistoryProvider listHistoryFn={async () => rows}>
        <AudioPresenceProvider checkFn={checkFn}><Probe /></AudioPresenceProvider>
      </HistoryProvider>
    </QueueProvider>
  </VoiceInputSettingsProvider>;
}

describe("AudioPresenceProvider", () => {
  it("checks unique paths in one batch and re-checks on focus", async () => {
    const check = vi.fn(async (paths: string[]) => paths.map(() => true));
    render(<Harness checkFn={check} />);
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(check).toHaveBeenLastCalledWith(["/audio/a.wav", "/audio/b.wav"]);
    fireEvent.focus(window);
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
  });

  it("ignores an older request that resolves after a newer one", async () => {
    const pending: Array<{ paths: string[]; resolve: (value: boolean[]) => void }> = [];
    const check = vi.fn((paths: string[]) => new Promise<boolean[]>((resolve) => pending.push({ paths, resolve })));
    render(<Harness checkFn={check} />);
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.click(screen.getByText("add"));
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(2));
    const newest = pending[pending.length - 1];
    newest.resolve(newest.paths.map(() => true));
    await waitFor(() => expect(screen.getByTestId("a").textContent).toBe("true"));
    for (const request of pending.slice(0, -1)) request.resolve(request.paths.map(() => false));
    await Promise.resolve();
    expect(screen.getByTestId("a").textContent).toBe("true");
  });
});
