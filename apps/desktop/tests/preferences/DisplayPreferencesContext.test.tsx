import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { DisplayPreferencesProvider, useDisplayPreferences } from "../../src/features/preferences/DisplayPreferencesContext";

const storageKey = "voice-transcript-transcript-text-scale";

function Probe() {
  const { transcriptTextScale, setTranscriptTextScale, increaseTranscriptText, decreaseTranscriptText, resetTranscriptText } = useDisplayPreferences();
  return <>
    <output data-testid="scale">{transcriptTextScale}</output>
    <button onClick={() => setTranscriptTextScale(125)}>set</button>
    <button onClick={increaseTranscriptText}>increase</button>
    <button onClick={decreaseTranscriptText}>decrease</button>
    <button onClick={resetTranscriptText}>reset</button>
  </>;
}

function mount() {
  return render(<DisplayPreferencesProvider><Probe /></DisplayPreferencesProvider>);
}

describe("DisplayPreferencesContext transcript text scale", () => {
  beforeEach(() => window.localStorage.clear());

  it("defaults to 100 and writes the root property", () => {
    mount();
    expect(screen.getByTestId("scale").textContent).toBe("100");
    expect(document.documentElement.style.getPropertyValue("--transcript-scale")).toBe("1");
  });

  it("persists changes and reads them on mount", () => {
    const view = mount();
    fireEvent.click(screen.getByText("set"));
    expect(window.localStorage.getItem(storageKey)).toBe("125");
    expect(document.documentElement.style.getPropertyValue("--transcript-scale")).toBe("1.25");
    view.unmount();
    mount();
    expect(screen.getByTestId("scale").textContent).toBe("125");
  });

  it("treats an invalid stored step as 100", () => {
    window.localStorage.setItem(storageKey, "120");
    mount();
    expect(screen.getByTestId("scale").textContent).toBe("100");
  });

  it("stops at both ends and resets to 100", () => {
    window.localStorage.setItem(storageKey, "200");
    mount();
    fireEvent.click(screen.getByText("increase"));
    expect(screen.getByTestId("scale").textContent).toBe("200");
    for (let index = 0; index < 8; index++) fireEvent.click(screen.getByText("decrease"));
    expect(screen.getByTestId("scale").textContent).toBe("80");
    fireEvent.click(screen.getByText("decrease"));
    expect(screen.getByTestId("scale").textContent).toBe("80");
    fireEvent.click(screen.getByText("reset"));
    expect(screen.getByTestId("scale").textContent).toBe("100");
  });
});
