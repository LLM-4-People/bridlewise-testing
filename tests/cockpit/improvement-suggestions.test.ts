// @vitest-environment jsdom
/** On-demand answer states and lifecycle of the existing metrics analysis. */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import ImprovementSuggestions from "../../src/cockpit/rooms/ImprovementSuggestions.svelte";
import { ClientError } from "../../src/data/errors.ts";
import type { SelfImprovementSuggestions } from "../../shared/wire-types.ts";

vi.mock("../../src/client.ts", () => ({ getSelfImprovementSuggestions: vi.fn() }));
import { getSelfImprovementSuggestions } from "../../src/client.ts";
const read = vi.mocked(getSelfImprovementSuggestions);
const measured: SelfImprovementSuggestions = { count: 1, suggestions: [{
  severity: "high", area: "tool", signal: "Tool 'read_file': 40.0% error rate (2/5)",
  suggestion: "Inspect the recent error outputs.",
  functionKey: { module: "tool", function: "read_file", scope: "private-correlation-scope" },
}] };

beforeEach(() => { read.mockReset(); });
afterEach(cleanup);

test("shows the real observation and advice once, without scope identifiers or automatic refresh", async () => {
  read.mockResolvedValue(measured);
  const view = render(ImprovementSuggestions, { onClose: vi.fn() });
  await waitFor(() => expect(view.getByText(measured.suggestions[0]!.signal)).toBeTruthy());
  expect(view.getByText(measured.suggestions[0]!.suggestion)).toBeTruthy();
  expect(view.queryByText("private-correlation-scope")).toBeNull();
  expect(view.getByText(/across projects and chats/)).toBeTruthy();
  expect(view.getByText(/Read at/)).toBeTruthy();
  expect(read).toHaveBeenCalledOnce();
});

test("empty measurements are an absence, with an explicit manual refresh", async () => {
  read.mockResolvedValueOnce({ count: 0, suggestions: [] }).mockResolvedValueOnce(measured);
  const view = render(ImprovementSuggestions, { onClose: vi.fn() });
  await waitFor(() => expect(view.getByText(/No suggestions in the current measurements/)).toBeTruthy());
  expect(view.container.querySelector('[data-answer="absent"]')).not.toBeNull();
  await fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(view.getByText(measured.suggestions[0]!.signal)).toBeTruthy());
  expect(read).toHaveBeenCalledTimes(2);
});

test("a failed refresh clears the old result and offers Retry without an automatic attempt", async () => {
  read.mockResolvedValueOnce(measured).mockRejectedValueOnce(new ClientError("network", "offline"));
  const view = render(ImprovementSuggestions, { onClose: vi.fn() });
  await waitFor(() => expect(view.getByText(measured.suggestions[0]!.signal)).toBeTruthy());
  await fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(view.container.querySelector('[data-answer="failed"]')).not.toBeNull());
  expect(view.queryByText(measured.suggestions[0]!.signal)).toBeNull();
  expect(view.queryByText(/Read at/)).toBeNull();
  expect(view.getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(2);
});

test("a genuine server refusal keeps its reason and state", async () => {
  read.mockRejectedValue(new ClientError("metrics_unavailable", "recording was declined", 503));
  const view = render(ImprovementSuggestions, { onClose: vi.fn() });
  await waitFor(() => expect(view.container.querySelector('[data-answer="refused"]')).not.toBeNull());
  expect(view.getByText("recording was declined")).toBeTruthy();
  expect(read).toHaveBeenCalledOnce();
});

test("closing a pending read cannot display its late answer", async () => {
  let complete!: (result: SelfImprovementSuggestions) => void;
  read.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
  const view = render(ImprovementSuggestions, { onClose: vi.fn() });
  expect(view.container.querySelector('[data-answer="pending"]')).not.toBeNull();
  expect(view.getByRole("button", { name: "Refresh" }).hasAttribute("disabled")).toBe(true);
  view.unmount();
  complete(measured);
  await Promise.resolve();
  expect(view.container.textContent).toBe("");
});
