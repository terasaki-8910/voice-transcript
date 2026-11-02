import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { DisplayPreferencesProvider, useDisplayPreferences } from "../../src/features/preferences/DisplayPreferencesContext";
import { useTranscriptTextShortcuts } from "../../src/features/preferences/useTranscriptTextShortcuts";

function Probe() {
  useTranscriptTextShortcuts();
  const { transcriptTextScale } = useDisplayPreferences();
  return <output>{transcriptTextScale}</output>;
}

function press(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  fireEvent(window, event);
  return event;
}

describe("useTranscriptTextShortcuts", () => {
  beforeEach(() => window.localStorage.clear());

  it.each(["+", "=", ";"])("increases on %s", (key) => {
    render(<DisplayPreferencesProvider><Probe /></DisplayPreferencesProvider>);
    expect(press(key, { metaKey: true }).defaultPrevented).toBe(true);
    expect(screen.getByText("110")).toBeDefined();
  });

  it.each(["-", "_"])("decreases on %s", (key) => {
    render(<DisplayPreferencesProvider><Probe /></DisplayPreferencesProvider>);
    expect(press(key, { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(screen.getByText("90")).toBeDefined();
  });

  it("resets on 0", () => {
    window.localStorage.setItem("voice-transcript-transcript-text-scale", "125");
    render(<DisplayPreferencesProvider><Probe /></DisplayPreferencesProvider>);
    expect(press("0", { metaKey: true }).defaultPrevented).toBe(true);
    expect(screen.getByText("100")).toBeDefined();
  });

  it("ignores no modifier, Alt, and IME composition", () => {
    render(<DisplayPreferencesProvider><Probe /></DisplayPreferencesProvider>);
    for (const options of [{}, { metaKey: true, altKey: true }, { metaKey: true, isComposing: true }, { metaKey: true, keyCode: 229 }]) {
      expect(press("+", options).defaultPrevented).toBe(false);
    }
    expect(screen.getByText("100")).toBeDefined();
  });

  it("removes the keydown listener on cleanup", () => {
    const remove = vi.spyOn(window, "removeEventListener");
    const view = render(<DisplayPreferencesProvider><Probe /></DisplayPreferencesProvider>);
    view.unmount();
    expect(remove).toHaveBeenCalledWith("keydown", expect.any(Function));
    remove.mockRestore();
  });
});
