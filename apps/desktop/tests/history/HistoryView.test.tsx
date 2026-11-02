// F18 (gui-history). Pins HistoryView's rendered states (loading is
// transient and covered indirectly; empty and populated are the
// user-visible steady states) and HistoryRow's View/Trash/Delete/Copy
// actions, driven through a real HistoryProvider (injected functions) the
// same way tests/queue/QueueRow.test.tsx drives QueueRow through a real
// QueueProvider.
//
// Post-integration fix batch (2026-07-13): Trash/Delete now go through an
// OS-native confirm() first -- mocked here so tests control whether the
// "user" accepts or cancels. save()/invoke() are mocked too for Export
// coverage. All three come from modules with no injectable seam on
// HistoryRow, consistent with how other direct Tauri API calls are mocked
// elsewhere in this suite.
//
// Sidebar follow-up (2026-07-19): HistoryRow now reads its expanded state
// from HistoryNavContext (back/forward through View'd entries) instead of
// local state -- that context calls useNav() internally, so both NavProvider
// and HistoryNavProvider are required ancestors now too.
//
// Sidebar polish (2026-07-19): Trash/Delete are reached through a single
// "Delete" menu button (role="button") that opens a 2-item role="menu" --
// tests open it first, then click the target role="menuitem". The menu
// closes after every selection (real UX), so tests that need to inspect
// post-action menu-item state (e.g. "Audio trashed" + disabled) re-open it.
// Copy transcript is new too, backed by @tauri-apps/plugin-clipboard-manager
// (mocked here the same way plugin-dialog/api-core already are).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { DisplayPreferencesProvider } from "../../src/features/preferences/DisplayPreferencesContext";
import { HistoryProvider } from "../../src/features/history/HistoryContext";
import { useHistoryNav } from "../../src/features/history/HistoryNavContext";
import { HistoryNavProvider } from "../../src/features/history/HistoryNavContext";
import { HistoryView } from "../../src/features/history/HistoryView";
import { NavProvider } from "../../src/features/nav/NavContext";
import { SelectionProvider } from "../../src/features/selection/SelectionContext";
import type { HistoryEntry, TrashResult } from "../../src/lib/tauri";

const confirmDialog = vi.fn();
const save = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  confirm: (...args: unknown[]) => confirmDialog(...args),
  save: (...args: unknown[]) => save(...args),
}));

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

const writeTextMock = vi.fn();
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: (...args: unknown[]) => writeTextMock(...args),
}));

function makeEntry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: 1,
    sourceFileName: "/audio/a.m4a",
    startedAt: new Date("2026-07-13T00:00:00Z"),
    model: "whisper-large-v3-turbo",
    formats: ["txt"],
    status: "success",
    transcriptText: "hello world",
    noteCount: 0,
    ...overrides,
  };
}

function renderWithProviders(children: React.ReactNode) {
  return render(
    <I18nProvider>
      <DisplayPreferencesProvider>
        <NavProvider>
          <HistoryNavProvider>
            <SelectionProvider>{children}</SelectionProvider>
          </HistoryNavProvider>
        </NavProvider>
      </DisplayPreferencesProvider>
    </I18nProvider>,
  );
}

function renderView(listHistoryFn: () => Promise<HistoryEntry[]>) {
  return renderWithProviders(<HistoryProvider listHistoryFn={listHistoryFn}>
    <HistoryView />
  </HistoryProvider>);
}

function openDeleteMenu(rowIndex = 0) {
  fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[rowIndex]);
}

describe("HistoryView", () => {
  beforeEach(() => {
    confirmDialog.mockReset();
    confirmDialog.mockResolvedValue(true);
    save.mockReset();
    invoke.mockReset();
    writeTextMock.mockReset();
    writeTextMock.mockResolvedValue(undefined);
  });

  it("shows the empty state when there is no history -- responds even with zero entries", async () => {
    renderView(async () => []);
    await waitFor(() => expect(screen.getByText("No history yet")).toBeDefined());
  });

  // 2026-09-30, user-reported: only the generic "Couldn't reach the
  // database" text rendered on a failed background refresh, discarding
  // the one piece of information (the real driver error, e.g. "connect
  // ETIMEDOUT ...") that could actually explain what's wrong. The
  // value-setting side of this (HistoryContext's syncError) is already
  // pinned in HistoryContext.test.tsx -- this only pins that HistoryView
  // actually renders it, not just the static message.
  it("shows the real underlying error alongside the generic message when a background refresh fails", async () => {
    const { rerender } = renderWithProviders(
      <HistoryProvider listHistoryFn={async () => [makeEntry()]}>
        <HistoryView />
      </HistoryProvider>,
    );
    await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());

    rerender(
      <I18nProvider>
        <DisplayPreferencesProvider>
          <NavProvider>
            <HistoryNavProvider>
              <SelectionProvider>
                <HistoryProvider listHistoryFn={() => Promise.reject(new Error("connect ETIMEDOUT 100.122.25.26:5432"))}>
                  <HistoryView />
                </HistoryProvider>
              </SelectionProvider>
            </HistoryNavProvider>
          </NavProvider>
        </DisplayPreferencesProvider>
      </I18nProvider>,
    );

    await waitFor(() => expect(screen.getByText("connect ETIMEDOUT 100.122.25.26:5432")).toBeDefined());
    expect(screen.getByText("Couldn't reach the database -- showing the last saved history.")).toBeDefined();
    // The stale-but-valid list is still shown, not replaced by the error.
    expect(screen.getByText("a.m4a")).toBeDefined();
  });

  it("View records navigation without rendering a row preview", async () => {
    function CurrentId() {
      const { currentId } = useHistoryNav();
      return <span data-testid="current-id">{currentId ?? "none"}</span>;
    }
    renderWithProviders(<HistoryProvider listHistoryFn={async () => [makeEntry()]}>
      <CurrentId />
      <HistoryView />
    </HistoryProvider>);
    await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(screen.getByTestId("current-id").textContent).toBe("1");
    expect(screen.queryByText("hello world")).toBeNull();
    expect(screen.getByRole("button", { name: "View" })).toBeDefined();
  });

  it("Trash audio (via the delete menu) asks for confirmation first, then disables itself once trashed", async () => {
    const trashAudioFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: true }));
    renderWithProviders(
      <HistoryProvider listHistoryFn={async () => [makeEntry()]} trashAudioFn={trashAudioFn}>
        <HistoryView />
      </HistoryProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDefined());
    openDeleteMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Trash audio" }));

    await waitFor(() => expect(confirmDialog).toHaveBeenCalledTimes(1));
    expect(confirmDialog.mock.calls[0][1]).toMatchObject({ title: "Trash audio", kind: "warning" });
    await waitFor(() => expect(trashAudioFn).toHaveBeenCalledWith(1));

    // The menu closes after selecting an item -- re-open it to see the
    // updated (disabled, relabelled) state.
    openDeleteMenu();
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Audio trashed" })).toHaveProperty("disabled", true));
  });

  it("cancelling the confirmation dialog does not trash the audio", async () => {
    confirmDialog.mockResolvedValue(false);
    const trashAudioFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: true }));
    renderWithProviders(
      <HistoryProvider listHistoryFn={async () => [makeEntry()]} trashAudioFn={trashAudioFn}>
        <HistoryView />
      </HistoryProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDefined());
    openDeleteMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Trash audio" }));

    await waitFor(() => expect(confirmDialog).toHaveBeenCalledTimes(1));
    expect(trashAudioFn).not.toHaveBeenCalled();

    openDeleteMenu();
    expect(screen.getByRole("menuitem", { name: "Trash audio" })).toBeDefined();
  });

  // 2026-09-30, user-requested: recordings get an auto-generated,
  // non-descriptive filename ("recording-<timestamp>.wav") -- a pencil
  // next to the status chip lets the user give any entry a real name
  // without touching sourceFileName itself (the real path trash/delete
  // still key off).
  describe("renaming", () => {
    it("clicking the pencil turns the filename into an editable input, pre-filled with the current name", async () => {
      renderView(async () => [makeEntry()]);
      await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());

      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      expect(screen.getByLabelText("Rename")).toHaveProperty("value", "a.m4a");
    });

    it("saving (Enter) calls renameHistoryEntryFn and displays the new title", async () => {
      const renameHistoryEntryFn = vi.fn(async (id: number, title: string) => ({ id, title }));
      renderWithProviders(
        <HistoryProvider listHistoryFn={async () => [makeEntry()]} renameHistoryEntryFn={renameHistoryEntryFn}>
          <HistoryView />
        </HistoryProvider>,
      );
      await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());

      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      const input = screen.getByLabelText("Rename");
      fireEvent.change(input, { target: { value: "Team standup" } });
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() => expect(renameHistoryEntryFn).toHaveBeenCalledWith(1, "Team standup"));
      await waitFor(() => expect(screen.getByText("Team standup")).toBeDefined());
      expect(screen.queryByText("a.m4a")).toBeNull();
      // Back to view mode -- the input (role "textbox") is gone, though the
      // pencil button itself keeps the same "Rename" accessible name idle.
      expect(screen.queryByRole("textbox", { name: "Rename" })).toBeNull();
    });

    it("saving via the checkmark button works the same as pressing Enter", async () => {
      const renameHistoryEntryFn = vi.fn(async (id: number, title: string) => ({ id, title }));
      renderWithProviders(
        <HistoryProvider listHistoryFn={async () => [makeEntry()]} renameHistoryEntryFn={renameHistoryEntryFn}>
          <HistoryView />
        </HistoryProvider>,
      );
      await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());

      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      fireEvent.change(screen.getByLabelText("Rename"), { target: { value: "Team standup" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(renameHistoryEntryFn).toHaveBeenCalledWith(1, "Team standup"));
    });

    it("Escape cancels without saving", async () => {
      const renameHistoryEntryFn = vi.fn(async (id: number, title: string) => ({ id, title }));
      renderWithProviders(
        <HistoryProvider listHistoryFn={async () => [makeEntry()]} renameHistoryEntryFn={renameHistoryEntryFn}>
          <HistoryView />
        </HistoryProvider>,
      );
      await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());

      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      fireEvent.change(screen.getByLabelText("Rename"), { target: { value: "abandoned edit" } });
      fireEvent.keyDown(screen.getByLabelText("Rename"), { key: "Escape" });

      expect(screen.queryByRole("textbox", { name: "Rename" })).toBeNull();
      expect(screen.getByText("a.m4a")).toBeDefined();
      expect(renameHistoryEntryFn).not.toHaveBeenCalled();
    });

    it("clearing the title reverts the row to showing the filename again", async () => {
      const renameHistoryEntryFn = vi.fn(async () => ({ id: 1, title: undefined }));
      renderWithProviders(
        <HistoryProvider
          listHistoryFn={async () => [makeEntry({ title: "Team standup" })]}
          renameHistoryEntryFn={renameHistoryEntryFn}
        >
          <HistoryView />
        </HistoryProvider>,
      );
      await waitFor(() => expect(screen.getByText("Team standup")).toBeDefined());

      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      fireEvent.change(screen.getByLabelText("Rename"), { target: { value: "" } });
      fireEvent.keyDown(screen.getByLabelText("Rename"), { key: "Enter" });

      await waitFor(() => expect(renameHistoryEntryFn).toHaveBeenCalledWith(1, ""));
      await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());
    });

    it("a failed rename shows an inline error and stays in edit mode so the user can retry", async () => {
      const renameHistoryEntryFn = vi.fn(async () => {
        throw new Error("failed to write config file");
      });
      renderWithProviders(
        <HistoryProvider listHistoryFn={async () => [makeEntry()]} renameHistoryEntryFn={renameHistoryEntryFn}>
          <HistoryView />
        </HistoryProvider>,
      );
      await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());

      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      fireEvent.change(screen.getByLabelText("Rename"), { target: { value: "Team standup" } });
      fireEvent.keyDown(screen.getByLabelText("Rename"), { key: "Enter" });

      await waitFor(() => expect(screen.getByText("failed to write config file")).toBeDefined());
      expect(screen.getByLabelText("Rename")).toBeDefined(); // still editable
    });
  });

  it("Delete (via the delete menu) asks for confirmation first, then removes the entry from the list", async () => {
    const deleteHistoryEntryFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: false }));
    renderWithProviders(
      <HistoryProvider
        listHistoryFn={async () => [makeEntry({ id: 1 }), makeEntry({ id: 2, sourceFileName: "/audio/b.m4a" })]}
        deleteHistoryEntryFn={deleteHistoryEntryFn}
      >
        <HistoryView />
      </HistoryProvider>,
    );

    await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());
    openDeleteMenu(0);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    await waitFor(() => expect(confirmDialog).toHaveBeenCalledTimes(1));
    expect(confirmDialog.mock.calls[0][1]).toMatchObject({ title: "Delete", kind: "warning" });
    await waitFor(() => expect(screen.queryByText("a.m4a")).toBeNull());
    expect(screen.getByText("b.m4a")).toBeDefined();
    expect(deleteHistoryEntryFn).toHaveBeenCalledWith(1);
  });

  it("cancelling the confirmation dialog does not delete the entry", async () => {
    confirmDialog.mockResolvedValue(false);
    const deleteHistoryEntryFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: false }));
    renderWithProviders(
      <HistoryProvider listHistoryFn={async () => [makeEntry()]} deleteHistoryEntryFn={deleteHistoryEntryFn}>
        <HistoryView />
      </HistoryProvider>,
    );

    await waitFor(() => expect(screen.getByText("a.m4a")).toBeDefined());
    openDeleteMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    await waitFor(() => expect(confirmDialog).toHaveBeenCalledTimes(1));
    expect(deleteHistoryEntryFn).not.toHaveBeenCalled();
    expect(screen.getByText("a.m4a")).toBeDefined();
  });

  it("Export picks a save path and writes the transcript directly, without needing View first", async () => {
    save.mockResolvedValue("/tmp/a.m4a.txt");
    invoke.mockResolvedValue(undefined);
    renderView(async () => [makeEntry()]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Export" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Export" }));

    await waitFor(() => expect(save).toHaveBeenCalledWith({ defaultPath: "a.m4a.txt" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("export_transcript", { path: "/tmp/a.m4a.txt", content: "hello world" }),
    );
  });

  it("Copy transcript writes the transcript text to the clipboard and briefly shows a confirmation", async () => {
    renderView(async () => [makeEntry()]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Copy transcript" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Copy transcript" }));

    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("hello world"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeDefined());
  });

  it("Copy with notes fetches notes on click and reports a fetch failure", async () => {
    renderView(async () => [makeEntry({ noteCount: 1 })]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy transcript" })).toBeDefined());
    expect(invoke).not.toHaveBeenCalledWith("list_notes", { transcriptionId: 1 });
    invoke.mockResolvedValueOnce([{
      id: 5, transcriptionId: 1, startOffset: 0, endOffset: 5, quotedText: "hello",
      note: "greeting", createdAt: "2026-09-25T00:00:00.000Z", updatedAt: "2026-09-25T00:00:00.000Z",
    }]);
    fireEvent.click(screen.getByRole("button", { name: "Copy transcript" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy with notes" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("list_notes", { transcriptionId: 1 }));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining("greeting")));

    invoke.mockRejectedValueOnce(new Error("notes unavailable"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy transcript" })).toBeDefined(), { timeout: 2500 });
    fireEvent.click(screen.getByRole("button", { name: "Copy transcript" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy with notes" }));
    await waitFor(() => expect(screen.getByText("notes unavailable")).toBeDefined());
  });

  it("a Copy failure surfaces an error instead of silently doing nothing", async () => {
    writeTextMock.mockRejectedValue(new Error("clipboard unavailable"));
    renderView(async () => [makeEntry()]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Copy transcript" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Copy transcript" }));

    await waitFor(() => expect(screen.getByText("clipboard unavailable")).toBeDefined());
  });

  it("the delete menu closes when clicking outside it", async () => {
    renderView(async () => [makeEntry()]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDefined());
    openDeleteMenu();
    expect(screen.getByRole("menuitem", { name: "Trash audio" })).toBeDefined();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menuitem", { name: "Trash audio" })).toBeNull();
  });

  it("the delete menu closes on Escape and returns focus to the trigger", async () => {
    renderView(async () => [makeEntry()]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDefined());
    const trigger = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "Trash audio" })).toBeDefined();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menuitem", { name: "Trash audio" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  // Regression coverage for a real gap found in user testing: if confirm()
  // itself throws (a denied capability on a stale compiled binary, a
  // dialog the OS couldn't show, etc.), the click used to just look like
  // it "did nothing" -- an unhandled rejection with no visible feedback.
  it("a confirm() failure during Trash surfaces an error instead of silently doing nothing", async () => {
    confirmDialog.mockRejectedValue(new Error("window not found"));
    const trashAudioFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: true }));
    renderWithProviders(
      <HistoryProvider listHistoryFn={async () => [makeEntry()]} trashAudioFn={trashAudioFn}>
        <HistoryView />
      </HistoryProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDefined());
    openDeleteMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Trash audio" }));

    await waitFor(() => expect(screen.getByText("window not found")).toBeDefined());
    expect(trashAudioFn).not.toHaveBeenCalled();
  });

  it("a confirm() failure during Delete surfaces an error instead of silently doing nothing", async () => {
    confirmDialog.mockRejectedValue(new Error("window not found"));
    const deleteHistoryEntryFn = vi.fn(async (): Promise<TrashResult> => ({ trashed: false }));
    renderWithProviders(
      <HistoryProvider listHistoryFn={async () => [makeEntry()]} deleteHistoryEntryFn={deleteHistoryEntryFn}>
        <HistoryView />
      </HistoryProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDefined());
    openDeleteMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    await waitFor(() => expect(screen.getByText("window not found")).toBeDefined());
    expect(deleteHistoryEntryFn).not.toHaveBeenCalled();
  });

  it("an Export failure surfaces an error instead of silently doing nothing", async () => {
    save.mockResolvedValue("/tmp/a.m4a.txt");
    invoke.mockRejectedValue(new Error("permission denied"));
    renderView(async () => [makeEntry()]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Export" })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Export" }));

    await waitFor(() => expect(screen.getByText("permission denied")).toBeDefined());
  });
});
