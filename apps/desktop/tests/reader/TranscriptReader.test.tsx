import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { DisplayPreferencesProvider } from "../../src/features/preferences/DisplayPreferencesContext";
import { VoiceInputSettingsProvider } from "../../src/features/preferences/VoiceInputSettingsContext";
import { SelectionProvider, useSelection } from "../../src/features/selection/SelectionContext";
import { TranscriptReader } from "../../src/features/reader/TranscriptReader";
import type { TranscriptReaderProps } from "../../src/features/reader/TranscriptReader";
import { resetTranscriptEditorForTests } from "../../src/features/notes/useTranscriptEditor";
import type { AnnotatedTranscriptProps } from "../../src/features/notes/AnnotatedTranscript";

const invoke = vi.fn();
const confirm = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: (...args: unknown[]) => confirm(...args) }));
vi.mock("../../src/features/recording/RecordingBar", () => ({ RecordingBar: () => null }));
vi.mock("../../src/features/notes/AnnotatedTranscript", () => ({
  AnnotatedTranscript: ({ text, notes, onAddNote, onDeleteRange, className }: AnnotatedTranscriptProps) => (
    <div className={className}>
      {text}
      {notes.map((n) => <span key={n.id}>{n.note}</span>)}
      <button type="button" onClick={() => onAddNote(3, 5, text.slice(3, 5), "new note")}>add note</button>
      <button type="button" onClick={() => onDeleteRange(3, 5)}>delete text</button>
    </div>
  ),
}));

function SelectionProbe() {
  const { selection } = useSelection();
  return <span data-testid="selection">{selection?.fileName}:{selection?.text}:{selection?.format}</span>;
}

function renderReader(initialNoteCount = 0, extra: Partial<TranscriptReaderProps> = {}) {
  const onClose = vi.fn();
  const onNoteCountChange = vi.fn();
  const onTextChange = vi.fn();
  function Fixture() {
    const [count, setCount] = useState(initialNoteCount);
    return (
      <I18nProvider>
        <VoiceInputSettingsProvider>
        <DisplayPreferencesProvider>
          <SelectionProvider>
            <button type="button">before</button>
            <SelectionProbe />
            <TranscriptReader
              title="Meeting" meta="Today" text="Hi there" transcriptionId={10}
              initialNoteCount={count} onClose={onClose} onTextChange={onTextChange}
              onNoteCountChange={(next) => { onNoteCountChange(next); setCount(next); }}
              {...extra}
            />
          </SelectionProvider>
        </DisplayPreferencesProvider>
        </VoiceInputSettingsProvider>
      </I18nProvider>
    );
  }
  const result = render(<Fixture />);
  return { ...result, onClose, onNoteCountChange, onTextChange };
}

function note(id: number) {
  return { id, transcriptionId: 10, startOffset: 0, endOffset: 2, quotedText: "Hi", note: `note ${id}`, createdAt: "2026-09-25T00:00:00.000Z", updatedAt: "2026-09-25T00:00:00.000Z" };
}

describe("TranscriptReader", () => {
  beforeEach(() => { invoke.mockReset(); confirm.mockReset(); resetTranscriptEditorForTests(); vi.useRealTimers(); });

  it("closes with the labelled back button, shortcut, and mouse back button", () => {
    invoke.mockResolvedValue([]);
    const { onClose } = renderReader();
    const reader = screen.getByRole("main", { name: "Meeting" });
    expect(screen.getByRole("button", { name: "Back to list" }).className).toBe("reader-back");
    fireEvent.keyDown(window, { key: "[", metaKey: true });
    fireEvent.keyDown(window, { key: "[", ctrlKey: true });
    fireEvent.mouseUp(reader, { button: 3 });
    expect(onClose).toHaveBeenCalledTimes(3);
    const toolbar = document.createElement("div");
    toolbar.className = "selection-toolbar";
    reader.append(toolbar);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "[", metaKey: true });
    fireEvent.mouseUp(reader, { button: 3 });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("closes once on a horizontal swipe and ignores vertical scrolling", () => {
    invoke.mockResolvedValue([]);
    const { onClose } = renderReader();
    const reader = screen.getByRole("main", { name: "Meeting" });
    fireEvent.wheel(reader, { deltaX: -200, deltaY: 110 });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.wheel(reader, { deltaX: -80, deltaY: 5 });
    fireEvent.wheel(reader, { deltaX: -80, deltaY: 5 });
    fireEvent.wheel(reader, { deltaX: -80, deltaY: 5 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("steps transcript size on ctrl/meta wheel and WebKit gestures", async () => {
    invoke.mockResolvedValue([]);
    localStorage.setItem("voice-transcript-transcript-text-scale", "100");
    renderReader();
    const reader = screen.getByRole("main", { name: "Meeting" });
    fireEvent.wheel(reader, { ctrlKey: true, deltaY: -25 });
    expect(document.documentElement.style.getPropertyValue("--transcript-scale")).toBe("1");
    fireEvent.wheel(reader, { ctrlKey: true, deltaY: -25 });
    await waitFor(() => expect(document.documentElement.style.getPropertyValue("--transcript-scale")).toBe("1.1"));
    fireEvent.wheel(reader, { metaKey: true, deltaY: 50 });
    await waitFor(() => expect(document.documentElement.style.getPropertyValue("--transcript-scale")).toBe("1"));
    const gesture = (name: string, scale: number) => Object.assign(new Event(name, { bubbles: true, cancelable: true }), { scale });
    reader.dispatchEvent(gesture("gesturestart", 1));
    reader.dispatchEvent(gesture("gesturechange", 1.16));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue("--transcript-scale")).toBe("1.1"));
    reader.dispatchEvent(gesture("gesturechange", 1));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue("--transcript-scale")).toBe("1"));
    reader.dispatchEvent(gesture("gestureend", 1));
  });

  it("renames its title when a rename callback is available", async () => {
    invoke.mockResolvedValue([]);
    const onRename = vi.fn(async () => true);
    renderReader(0, { onRename });
    fireEvent.click(screen.getByRole("button", { name: "Rename: Meeting" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Rename" }), { target: { value: "Minutes" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Rename" }), { key: "Enter" });
    await waitFor(() => expect(onRename).toHaveBeenCalledWith("Minutes"));
  });

  it("shows requested and detected language and disables the current choice", async () => {
    invoke.mockImplementation((command: string) => command === "audio_file_exists" ? Promise.resolve(true) : Promise.resolve([]));
    renderReader(0, { audioPath: "/audio/a.wav", language: "japanese", detectedLanguage: "English" });
    fireEvent.click(screen.getByRole("button", { name: "Transcribe again in" }));
    expect(screen.getAllByText("Japanese")).toHaveLength(2);
    expect(screen.getByRole("menuitem", { name: "Japanese" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("menuitem", { name: "English" })).toHaveProperty("disabled", false);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("audio_file_exists", { path: "/audio/a.wav" }));
  });

  it("disables choices and explains when the audio is gone", async () => {
    invoke.mockImplementation((command: string) => command === "audio_file_exists" ? Promise.resolve(false) : Promise.resolve([]));
    renderReader(0, { audioPath: "/audio/a.wav", detectedLanguage: "English" });
    fireEvent.click(screen.getByRole("button", { name: "Transcribe again in" }));
    expect(screen.getByText("English (auto-detected)")).toBeDefined();
    await waitFor(() => expect(screen.getByText("The audio is no longer available, so this can't be transcribed again.")).toBeDefined());
    expect(screen.getAllByRole("menuitem").every((item) => (item as HTMLButtonElement).disabled)).toBe(true);
  });

  it("shows the folder action only while the audio exists", async () => {
    invoke.mockImplementation((command: string) => command === "audio_file_exists" ? Promise.resolve(true) : Promise.resolve(undefined));
    const { unmount } = renderReader(0, { audioPath: "/audio/a.wav" });
    const reveal = await screen.findByRole("button", { name: /Show in/ });
    fireEvent.click(reveal);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("reveal_audio_file", { path: "/audio/a.wav" }));
    unmount();

    invoke.mockReset();
    invoke.mockImplementation((command: string) => command === "audio_file_exists" ? Promise.resolve(false) : Promise.resolve(undefined));
    renderReader(0, { audioPath: "/audio/missing.wav" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("audio_file_exists", { path: "/audio/missing.wav" }));
    expect(screen.queryByRole("button", { name: /Show in/ })).toBeNull();
  });

  it("cancelled confirmation does nothing and includes the note count", async () => {
    invoke.mockImplementation((command: string) => command === "audio_file_exists" ? Promise.resolve(true) : Promise.resolve([note(1)]));
    confirm.mockResolvedValue(false);
    const onRetranscribe = vi.fn();
    renderReader(1, { audioPath: "/audio/a.wav", onRetranscribe });
    await waitFor(() => expect(screen.getByText("note 1")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Transcribe again in" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "English" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining("1 notes will be removed."),
      { title: "Transcribe again", kind: "warning" }));
    expect(onRetranscribe).not.toHaveBeenCalled();
  });

  it("renders text and notes, sets selection, and focuses the scroll container", async () => {
    invoke.mockResolvedValueOnce([note(1)]);
    renderReader(1);
    const reader = screen.getByRole("main", { name: "Meeting" });
    expect(reader.textContent).toContain("Hi there");
    expect(document.activeElement).toBe(reader);
    expect(screen.getByTestId("selection").textContent).toBe("Meeting:Hi there:txt");
    await waitFor(() => expect(screen.getByText("note 1")).toBeDefined());
  });

  it("returns focus to the previously focused element on unmount", () => {
    const previous = document.createElement("button");
    document.body.append(previous);
    previous.focus();
    const { unmount } = renderReader();
    expect(document.activeElement).toBe(screen.getByRole("main", { name: "Meeting" }));
    unmount();
    expect(document.activeElement).toBe(previous);
    previous.remove();
  });

  it("back and Escape close; Escape belongs to textareas, popovers, and dialogs", () => {
    const { onClose } = renderReader();
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    fireEvent.keyDown(textarea, { key: "Escape" });
    textarea.remove();
    const popover = document.createElement("div");
    popover.className = "note-popover";
    document.body.append(popover);
    fireEvent.keyDown(window, { key: "Escape" });
    popover.remove();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    fireEvent.keyDown(window, { key: "Escape" });
    dialog.remove();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("reports the note count only after the first fetch settles", async () => {
    let resolve!: (notes: ReturnType<typeof note>[]) => void;
    invoke.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const { onNoteCountChange } = renderReader(2);
    expect(onNoteCountChange).not.toHaveBeenCalled();
    await act(async () => resolve([note(1), note(2)]));
    expect(onNoteCountChange).toHaveBeenCalledWith(2);
    expect(onNoteCountChange).not.toHaveBeenCalledWith(0);
  });

  it("an optimistic note changes the count without refetching", async () => {
    invoke.mockResolvedValueOnce([note(1)]);
    invoke.mockReturnValueOnce(new Promise(() => {}));
    const { onNoteCountChange } = renderReader(1);
    await waitFor(() => expect(onNoteCountChange).toHaveBeenCalledWith(1));
    fireEvent.click(screen.getByRole("button", { name: "add note" }));
    await waitFor(() => expect(onNoteCountChange).toHaveBeenCalledWith(2));
    expect(invoke.mock.calls.filter(([command]) => command === "list_notes")).toHaveLength(1);
  });

  it("shows a ten-second undo notice and updates parent text optimistically", () => {
    invoke.mockResolvedValue({ transcriptText: "Hi ere", notes: [], undo: { start: 3, removedText: "th", resultLength: 6, notes: [], segments: [] } });
    vi.useFakeTimers();
    const { onTextChange } = renderReader();
    fireEvent.click(screen.getByRole("button", { name: "delete text" }));
    expect(screen.getByRole("status").textContent).toContain("Deleted");
    expect(onTextChange).toHaveBeenCalledWith("Hi ere");
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByRole("status")).toBeNull();
    vi.useRealTimers();
  });

  it("Cmd+Z undoes outside textareas and leaves textarea editing alone", async () => {
    invoke.mockResolvedValue({ transcriptText: "Hi ere", notes: [], undo: { start: 3, removedText: "th", resultLength: 6, notes: [], segments: [] } });
    renderReader();
    fireEvent.click(screen.getByRole("button", { name: "delete text" }));
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    fireEvent.keyDown(textarea, { key: "z", metaKey: true });
    expect(invoke.mock.calls.some(([name]) => name === "restore_transcript_range")).toBe(false);
    fireEvent.keyDown(screen.getByRole("main", { name: "Meeting" }), { key: "z", metaKey: true });
    await waitFor(() => expect(invoke.mock.calls.some(([name]) => name === "restore_transcript_range")).toBe(true));
    expect(screen.queryByRole("status")).toBeNull();
    textarea.remove();
  });

  it("adding a note clears the text undo stack", () => {
    invoke.mockResolvedValue({ transcriptText: "Hi ere", notes: [], undo: { start: 3, removedText: "th", resultLength: 6, notes: [], segments: [] } });
    renderReader();
    fireEvent.click(screen.getByRole("button", { name: "delete text" }));
    fireEvent.click(screen.getByRole("button", { name: "add note" }));
    fireEvent.keyDown(screen.getByRole("main", { name: "Meeting" }), { key: "z", metaKey: true });
    expect(invoke.mock.calls.some(([name]) => name === "restore_transcript_range")).toBe(false);
  });

  it("one Escape closes a popover that handles Escape itself, not the reader too", () => {
    const { onClose } = renderReader();
    const popover = document.createElement("div");
    popover.className = "note-popover";
    document.body.appendChild(popover);
    const removeOnEscape = () => popover.remove();
    document.addEventListener("keydown", removeOnEscape);

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector(".note-popover")).toBeNull();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", removeOnEscape);
  });
});
