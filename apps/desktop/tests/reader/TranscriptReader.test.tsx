import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { DisplayPreferencesProvider } from "../../src/features/preferences/DisplayPreferencesContext";
import { SelectionProvider, useSelection } from "../../src/features/selection/SelectionContext";
import { TranscriptReader } from "../../src/features/reader/TranscriptReader";
import type { AnnotatedTranscriptProps } from "../../src/features/notes/AnnotatedTranscript";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("../../src/features/recording/RecordingBar", () => ({ RecordingBar: () => null }));
vi.mock("../../src/features/notes/AnnotatedTranscript", () => ({
  AnnotatedTranscript: ({ text, notes, onAddNote, className }: AnnotatedTranscriptProps) => (
    <div className={className}>
      {text}
      {notes.map((n) => <span key={n.id}>{n.note}</span>)}
      <button type="button" onClick={() => onAddNote(3, 5, "th", "new note")}>add note</button>
    </div>
  ),
}));

function SelectionProbe() {
  const { selection } = useSelection();
  return <span data-testid="selection">{selection?.fileName}:{selection?.text}:{selection?.format}</span>;
}

function renderReader(initialNoteCount = 0) {
  const onClose = vi.fn();
  const onNoteCountChange = vi.fn();
  function Fixture() {
    const [count, setCount] = useState(initialNoteCount);
    return (
      <I18nProvider>
        <DisplayPreferencesProvider>
          <SelectionProvider>
            <button type="button">before</button>
            <SelectionProbe />
            <TranscriptReader
              title="Meeting" meta="Today" text="Hi there" transcriptionId={10}
              initialNoteCount={count} onClose={onClose}
              onNoteCountChange={(next) => { onNoteCountChange(next); setCount(next); }}
            />
          </SelectionProvider>
        </DisplayPreferencesProvider>
      </I18nProvider>
    );
  }
  const result = render(<Fixture />);
  return { ...result, onClose, onNoteCountChange };
}

function note(id: number) {
  return { id, transcriptionId: 10, startOffset: 0, endOffset: 2, quotedText: "Hi", note: `note ${id}`, createdAt: "2026-09-25T00:00:00.000Z", updatedAt: "2026-09-25T00:00:00.000Z" };
}

describe("TranscriptReader", () => {
  beforeEach(() => invoke.mockReset());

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
