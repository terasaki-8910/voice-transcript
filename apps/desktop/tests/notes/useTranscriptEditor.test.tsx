import { act, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTranscriptEditor, resetTranscriptEditorForTests } from "../../src/features/notes/useTranscriptEditor";
import { applyDeletion } from "@voice-transcript/core/transcript-edit";
import type { TranscriptNote } from "../../src/lib/tauri";

const deleteTranscriptRange = vi.fn();
const restoreTranscriptRange = vi.fn();
vi.mock("../../src/lib/tauri", () => ({
  deleteTranscriptRange: (...args: unknown[]) => deleteTranscriptRange(...args),
  restoreTranscriptRange: (...args: unknown[]) => restoreTranscriptRange(...args),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(initialText = "alpha beta gamma", id = 10) {
  const onTextChange = vi.fn();
  const result = renderHook(({ seed }) => {
    const [notes, replaceNotes] = useState<TranscriptNote[]>([]);
    return useTranscriptEditor({ initialText: seed, transcriptionId: id, notes, loaded: true,
      failures: new Map(), replaceNotes, onTextChange });
  }, { initialProps: { seed: initialText } });
  return { ...result, onTextChange };
}

function serverResult(text: string, start: number, end: number) {
  const result = applyDeletion({ text, start, end, notes: [], segments: [] });
  return { transcriptText: result.text, notes: [], undo: result.undo };
}

describe("useTranscriptEditor", () => {
  beforeEach(() => { resetTranscriptEditorForTests(); deleteTranscriptRange.mockReset(); restoreTranscriptRange.mockReset(); });

  it("applies deletion locally before the write and reports text changes", async () => {
    const pending = deferred<ReturnType<typeof serverResult>>();
    deleteTranscriptRange.mockReturnValue(pending.promise);
    const { result, onTextChange } = setup();
    act(() => result.current.deleteRange(6, 10));
    expect(result.current.text).toBe("alpha gamma");
    expect(result.current.canUndo).toBe(true);
    expect(onTextChange).toHaveBeenCalledWith("alpha gamma");
    await waitFor(() => expect(deleteTranscriptRange).toHaveBeenCalledWith({ id: 10, startOffset: 6, endOffset: 11,
      expectedLength: 16, head: "beta ", tail: "beta " }));
    await act(async () => pending.resolve(serverResult("alpha beta gamma", 6, 11)));
    expect(onTextChange).toHaveBeenLastCalledWith("alpha gamma");
  });

  it("serializes writes and undoes in reverse order", async () => {
    deleteTranscriptRange.mockImplementation(async ({ startOffset, endOffset, expectedLength }: { startOffset: number; endOffset: number; expectedLength: number }) => {
      const source = expectedLength === 16 ? "alpha beta gamma" : "alpha gamma";
      return serverResult(source, startOffset, endOffset);
    });
    restoreTranscriptRange.mockResolvedValue({ transcriptText: "alpha beta gamma", notes: [] });
    const { result } = setup();
    act(() => result.current.deleteRange(6, 10));
    await waitFor(() => expect(deleteTranscriptRange).toHaveBeenCalledTimes(1));
    act(() => result.current.deleteRange(0, 5));
    await waitFor(() => expect(deleteTranscriptRange).toHaveBeenCalledTimes(2));
    act(() => result.current.undo());
    await waitFor(() => expect(restoreTranscriptRange).toHaveBeenCalledTimes(1));
    expect(result.current.text).toBe("alpha gamma");
    act(() => result.current.undo());
    await waitFor(() => expect(restoreTranscriptRange).toHaveBeenCalledTimes(2));
    expect(result.current.text).toBe("alpha beta gamma");
  });

  it("starts the next deletion only after the first write settles", async () => {
    const firstWrite = deferred<ReturnType<typeof serverResult>>();
    deleteTranscriptRange.mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValueOnce(serverResult("alpha gamma", 0, 6));
    const { result } = setup();
    act(() => result.current.deleteRange(6, 10));
    await waitFor(() => expect(deleteTranscriptRange).toHaveBeenCalledTimes(1));
    act(() => result.current.deleteRange(0, 5));
    expect(deleteTranscriptRange).toHaveBeenCalledTimes(1);
    await act(async () => firstWrite.resolve(serverResult("alpha beta gamma", 6, 11)));
    await waitFor(() => expect(deleteTranscriptRange).toHaveBeenCalledTimes(2));
  });

  it("rolls back later optimistic deletions when an earlier write fails", async () => {
    const firstWrite = deferred<ReturnType<typeof serverResult>>();
    deleteTranscriptRange.mockReturnValueOnce(firstWrite.promise);
    const { result } = setup();
    act(() => result.current.deleteRange(6, 10));
    await waitFor(() => expect(deleteTranscriptRange).toHaveBeenCalledTimes(1));
    act(() => result.current.deleteRange(0, 5));
    expect(result.current.text).toBe("gamma");
    await act(async () => firstWrite.reject(new Error("offline")));
    await waitFor(() => expect(result.current.error).toBe("offline"));
    expect(result.current.text).toBe("alpha beta gamma");
    expect(result.current.canUndo).toBe(false);
    expect(deleteTranscriptRange).toHaveBeenCalledTimes(1);
  });

  it("waits for a pending deletion after the reader remounts", async () => {
    const pending = deferred<ReturnType<typeof serverResult>>();
    deleteTranscriptRange.mockReturnValue(pending.promise);
    restoreTranscriptRange.mockResolvedValue({ transcriptText: "alpha beta gamma", notes: [] });
    const first = setup();
    act(() => first.result.current.deleteRange(6, 10));
    await waitFor(() => expect(deleteTranscriptRange).toHaveBeenCalledTimes(1));
    first.unmount();
    const second = setup("alpha gamma");
    act(() => second.result.current.undo());
    expect(restoreTranscriptRange).not.toHaveBeenCalled();
    await act(async () => pending.resolve(serverResult("alpha beta gamma", 6, 11)));
    await waitFor(() => expect(restoreTranscriptRange).toHaveBeenCalledTimes(1));
    expect(second.result.current.text).toBe("alpha beta gamma");
  });

  it("waits for pending deletion before restoring", async () => {
    const pending = deferred<ReturnType<typeof serverResult>>();
    deleteTranscriptRange.mockReturnValue(pending.promise);
    restoreTranscriptRange.mockResolvedValue({ transcriptText: "alpha beta gamma", notes: [] });
    const { result } = setup();
    act(() => result.current.deleteRange(6, 10));
    act(() => result.current.undo());
    expect(result.current.text).toBe("alpha beta gamma");
    expect(restoreTranscriptRange).not.toHaveBeenCalled();
    await act(async () => pending.resolve(serverResult("alpha beta gamma", 6, 11)));
    await waitFor(() => expect(restoreTranscriptRange).toHaveBeenCalledTimes(1));
  });

  it("reverts failed deletion and failed undo", async () => {
    deleteTranscriptRange.mockRejectedValueOnce(new Error("offline"));
    const { result } = setup();
    act(() => result.current.deleteRange(6, 10));
    await waitFor(() => expect(result.current.error).toBe("offline"));
    expect(result.current.text).toBe("alpha beta gamma");
    expect(result.current.canUndo).toBe(false);

    deleteTranscriptRange.mockResolvedValueOnce(serverResult("alpha beta gamma", 6, 11));
    restoreTranscriptRange.mockRejectedValueOnce(new Error("restore failed"));
    act(() => result.current.deleteRange(6, 10));
    await waitFor(() => expect(result.current.canUndo).toBe(true));
    act(() => result.current.undo());
    await waitFor(() => expect(result.current.error).toBe("restore failed"));
    expect(result.current.text).toBe("alpha gamma");
    expect(result.current.canUndo).toBe(true);
  });

  it("clears undo on note change and retains it across remount", async () => {
    deleteTranscriptRange.mockResolvedValue(serverResult("alpha beta gamma", 6, 11));
    const first = setup();
    act(() => first.result.current.deleteRange(6, 10));
    await waitFor(() => expect(deleteTranscriptRange).toHaveBeenCalledTimes(1));
    first.unmount();
    const second = setup("alpha gamma");
    expect(second.result.current.canUndo).toBe(true);
    act(() => second.result.current.clearUndo());
    expect(second.result.current.canUndo).toBe(false);
  });
});
