import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ProtocolBrowser } from "./ProtocolBrowser";
import type { SavedProtocol, ScanQueueEntry } from "./mri/types";

const parameters = { TE: 30, Orientation: "Sagittal", FOV: 18 };
const saved: SavedProtocol = {
  id: "brain protocol",
  name: "Brain",
  sequences: [{ name: "Spin Echo", sequence: "se_2D", parameters }],
};

const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");

beforeAll(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

afterAll(() => {
  if (showModal) Object.defineProperty(HTMLDialogElement.prototype, "showModal", showModal);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  if (close) Object.defineProperty(HTMLDialogElement.prototype, "close", close);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

afterEach(() => vi.unstubAllGlobals());

function setup(fetch: typeof globalThis.fetch, examId?: string) {
  const onInsert = vi.fn(async () => {});
  const onAddSequence = vi.fn(async () => {});
  vi.stubGlobal("fetch", fetch);
  render(
    <ProtocolBrowser
      examId={examId}
      scan={examId ? { id: "scan 1", name: "Spin Echo", parameters } : null}
      sequences={[{
        id: "se_2D", name: "2D Spin Echo", description: "", adjustment: false,
        defaults: {}, parameter_schema: { type: "object", properties: {} },
      }]}
      busy={false}
      onClose={vi.fn()}
      onAddSequence={onAddSequence}
      onInsert={onInsert}
    />,
  );
  return { onInsert, onAddSequence, user: userEvent.setup() };
}

const json = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));

describe("Protocol Browser", () => {
  it("uses the existing console overlay when the desktop webview lacks native modal dialogs", async () => {
    const native = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal")!;
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    try {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(() => json([saved]));
      setup(fetch);
      expect(screen.getByRole("dialog", { name: "Protocol Browser" }).tagName).toBe("DIV");
      expect(await screen.findByRole("button", { name: "Brain 1 sequence" })).toBeVisible();
    } finally {
      Object.defineProperty(HTMLDialogElement.prototype, "showModal", native);
    }
  });

  it("saves a named draft, prevents another submission while saving, and preserves server validation errors", async () => {
    let resolveSave: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => { resolveSave = resolve; });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => json([]))
      .mockReturnValueOnce(pending)
      .mockImplementationOnce(() => json(saved));
    const { user } = setup(fetch, "exam-1");
    await screen.findByText("No saved protocols yet.");
    await user.click(screen.getByRole("button", { name: "Save selected scan" }));
    const name = screen.getByRole("textbox", { name: "Protocol name" });
    const save = screen.getByRole("button", { name: "Save" });
    await user.clear(name);
    await user.type(name, "  ");
    expect(save).toBeDisabled();
    await user.type(name, "Brain");
    await user.dblClick(save);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(save).toBeDisabled();
    expect(fetch.mock.calls[1][0]).toBe("/api/mri/scans/scan%201/protocol");
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ name: "Brain", parameters });
    resolveSave(Response.json({ detail: "Invalid parameters" }, { status: 400 }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid parameters");
    expect(name).toHaveValue("  Brain");
    await user.click(save);
    expect(await screen.findByText("Saved Brain.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Brain 1 sequence" })).toHaveAttribute("aria-pressed", "true");
  });

  it("inserts all sequences in an existing protocol using only the pending-insert endpoint", async () => {
    const existing = {
      ...saved,
      sequences: [...saved.sequences, { name: "T2", sequence: "tse_2D", parameters: {} }],
    };
    const entries: Partial<ScanQueueEntry>[] = [{ id: "scan-2", state: "created" }, { id: "scan-3", state: "created" }];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => json([existing]))
      .mockImplementationOnce(() => json(entries));
    const { user, onInsert } = setup(fetch, "exam-1");
    expect(await screen.findByRole("list", { name: "Sequences in selected protocol" })).toHaveTextContent("T2");
    await user.click(screen.getByRole("button", { name: "Insert into exam" }));
    await waitFor(() => expect(onInsert).toHaveBeenCalledWith(entries, existing));
    expect(fetch.mock.calls.map(([path, init]) => [path, init?.method, init?.body])).toEqual([
      ["/api/mri/protocols", undefined, undefined],
      ["/api/mri/protocols/brain%20protocol/insert", "POST", JSON.stringify({ exam_id: "exam-1" })],
    ]);
  });

  it("keeps the catalog separate and lets the user retry a failed library load without an exam", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => json({ detail: "Runtime unavailable" }, 503))
      .mockImplementationOnce(() => json([saved]));
    const { user, onAddSequence } = setup(fetch);
    expect(await screen.findByRole("alert")).toHaveTextContent("Runtime unavailable");
    await user.click(screen.getByRole("button", { name: "Sequence catalog" }));
    expect(screen.getByRole("button", { name: /2D Spin Echo/ })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Saved protocols" }));
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Brain 1 sequence" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /2D Spin Echo/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Insert into exam" })).toBeDisabled();
    expect(onAddSequence).not.toHaveBeenCalled();
  });

  it("renames, duplicates, and deletes only after confirmation", async () => {
    const renamed = { ...saved, name: "Brain screening" };
    const duplicate = { ...renamed, id: "copy", name: "Brain screening copy" };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => json([saved]))
      .mockImplementationOnce(() => json(renamed))
      .mockImplementationOnce(() => json(duplicate))
      .mockImplementationOnce(() => json({ ok: true }));
    const { user } = setup(fetch);
    await screen.findByRole("button", { name: "Brain 1 sequence" });
    await user.click(screen.getByRole("button", { name: "Rename…" }));
    const name = screen.getByRole("textbox", { name: "Protocol name" });
    await user.clear(name);
    await user.type(name, renamed.name);
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByText("Renamed to Brain screening.")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Duplicate…" }));
    await user.click(screen.getByRole("button", { name: "Duplicate" }));
    expect(await screen.findByText("Created Brain screening copy.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Delete…" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(fetch).toHaveBeenCalledTimes(3);
    await user.click(screen.getByRole("button", { name: "Delete…" }));
    const confirm = screen.getByRole("form", { name: "Delete protocol" });
    expect(confirm).toHaveTextContent("Brain screening copy");
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted Brain screening copy.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Brain screening 1 sequence" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Brain screening copy 1 sequence" })).toBeNull();
    expect(fetch.mock.calls.slice(1).map(([path, init]) => [path, init?.method])).toEqual([
      ["/api/mri/protocols/brain%20protocol", "PATCH"],
      ["/api/mri/protocols/brain%20protocol/duplicate", "POST"],
      ["/api/mri/protocols/copy", "DELETE"],
    ]);
  });
});
