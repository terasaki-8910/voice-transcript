import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../src/i18n/I18nContext";
import { EditableTitle } from "../../src/features/history/EditableTitle";

function setup(onRename = vi.fn(async () => true)) {
  render(<I18nProvider><EditableTitle value="Meeting" className="filename" onRename={onRename} /></I18nProvider>);
  const open = () => fireEvent.click(screen.getByRole("button", { name: "Rename: Meeting" }));
  return { onRename, open };
}

describe("EditableTitle", () => {
  it("focuses and selects the full title, then saves with Enter", async () => {
    const { open, onRename } = setup();
    open();
    const input = screen.getByRole("textbox", { name: "Rename" }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(7);
    fireEvent.change(input, { target: { value: "Minutes" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onRename).toHaveBeenCalledWith("Minutes"));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Rename" })).toBeNull());
  });

  it("saves on blur and cancels unchanged values", async () => {
    const { open, onRename } = setup();
    open();
    fireEvent.blur(screen.getByRole("textbox", { name: "Rename" }));
    expect(onRename).not.toHaveBeenCalled();
    open();
    const input = screen.getByRole("textbox", { name: "Rename" });
    fireEvent.change(input, { target: { value: "New" } });
    fireEvent.blur(input);
    await waitFor(() => expect(onRename).toHaveBeenCalledWith("New"));
  });

  it("Escape cancels and IME confirmation keys are ignored", () => {
    const { open, onRename } = setup();
    open();
    const input = screen.getByRole("textbox", { name: "Rename" });
    fireEvent.change(input, { target: { value: "Draft" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("textbox", { name: "Rename" })).toBe(input);
    expect(onRename).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Rename" })).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
  });

  it("keeps editing after failure", async () => {
    const onRename = vi.fn(async () => false);
    const { open } = setup(onRename);
    open();
    const input = screen.getByRole("textbox", { name: "Rename" });
    fireEvent.change(input, { target: { value: "Failed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onRename).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Rename" }) as HTMLInputElement).disabled).toBe(false));
  });
  it("keeps the draft when the rename promise rejects", async () => {
    const onRename = vi.fn(async () => { throw new Error("write failed"); });
    const { open } = setup(onRename);
    open();
    const input = screen.getByRole("textbox", { name: "Rename" });
    fireEvent.change(input, { target: { value: "Retry" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Rename" }) as HTMLInputElement).disabled).toBe(false));
    expect((screen.getByRole("textbox", { name: "Rename" }) as HTMLInputElement).value).toBe("Retry");
  });
});
