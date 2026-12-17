import { webcrypto, createHash } from "node:crypto";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { readResult, overlay, useSynthSeg } from "./SynthSeg";
import type { Volume } from "./datasetVolume";
const saved = "/data/subject.json",
  run = "synthseg-" + "a".repeat(32);
const input = {
  sha256: "abc",
  field: "0.064",
  pixels: new Uint8ClampedArray([0, 100]),
  meta: {
    dims: [2, 1, 1],
    shape: [2, 1, 1],
    order: [0, 1, 2],
    flips: [true, false, false],
  },
} as unknown as Volume & { sha256: string; field: string };
const mask = new Uint8Array([1, 0]);
const disk = new Map<string, Uint8Array>();
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({
  readFile: async (p: string) => {
    if (!disk.has(p)) throw Error("missing");
    return disk.get(p);
  },
}));
function seed() {
  disk.set(
    "/data/adelpha-synthseg-abc.json",
    new TextEncoder().encode(
      JSON.stringify({
        version: "synthseg-native-v1",
        run,
        input_sha256: "abc",
        dims: [2, 1, 1],
        elapsed_s: 5,
        mode: "robust",
        qc: [{region: "thalamus", value: 0.57}],
        volumes_mm3: [{region: "thalamus", value: 17000}],
        counts: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0],
        sha256: {
          "overlay.u8": createHash("sha256").update(mask).digest("hex"),
        },
      }),
    ),
  );
  disk.set("/data/" + run + "/overlay.u8", mask);
}
beforeEach(() => {
  disk.clear();
  vi.stubGlobal("crypto", webcrypto);
  vi.mocked(invoke).mockReset();
});
afterEach(() => vi.unstubAllGlobals());
function Controls({ dirty = false, subjectPath = saved }) {
  const seg = useSynthSeg(
    input,
    subjectPath,
    dirty,
    "",
    async (_, action) => action(),
    () => {},
  );
  return seg.panel;
}
it("flips labels with the image and preserves background", () => {
  expect([...overlay(input, 0, new Uint8ClampedArray(mask), 1)]).toEqual([
    100, 100, 100, 255, 85, 190, 255, 255,
  ]);
});
it("rejects modified overlay bytes", async () => {
  seed();
  disk.set("/data/" + run + "/overlay.u8", new Uint8Array([0, 1]));
  await expect(readResult(saved, input)).rejects.toThrow(/checksum/);
});
it("uses the saved input digest and restores the preview without repeat inference", async () => {
  vi.mocked(invoke).mockResolvedValueOnce("/FreeSurfer");
  vi.mocked(invoke).mockImplementationOnce(async () => {
    seed();
    return run;
  });
  const view = render(<Controls />);
  const button = screen.getByRole("button", { name: "Segment anatomy" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.change(screen.getByLabelText("Segmentation mode"), {target: {value: "robust"}});
  fireEvent.click(button);
  await screen.findByText("Cerebral WM");
  expect(invoke).toHaveBeenCalledWith("segment_anatomy", {
    subject: saved,
    sha256: "abc",
    mode: "robust",
  });
  view.unmount();
  render(<Controls />);
  await screen.findByText("Cerebral WM");
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenNthCalledWith(1, "check_synthseg");
  expect(screen.getByLabelText("Segmentation mode")).toHaveValue("robust");
  expect(screen.getByText("0.5700")).toBeInTheDocument();
  expect(screen.getByText("17.000")).toBeInTheDocument();
});
it("blocks unsaved metadata and displays worker failures", async () => {
  const app = render(<Controls dirty />);
  expect(screen.getByRole("button")).toBeDisabled();
  expect(screen.getByText(/Click Save changes/)).toBeInTheDocument();
  vi.mocked(invoke).mockRejectedValueOnce(Error("missing FreeSurfer"));
  app.rerender(<Controls />);
  await waitFor(() => expect(screen.getByRole("button")).toBeEnabled());
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findByRole("alert")).toHaveTextContent("missing FreeSurfer");
  expect(screen.getByText("FreeSurfer setup required")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("check_synthseg");
});

it("checks again after setup failure and retains prior result if inference fails", async () => {
  seed();
  vi.mocked(invoke).mockRejectedValueOnce(Error("No FreeSurfer"));
  render(<Controls />);
  await screen.findByText("Cerebral WM");
  const button = screen.getByRole("button", {name: "Run SynthSeg again"});
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("No FreeSurfer");
  expect(screen.getByText("Cerebral WM")).toBeInTheDocument();
  vi.mocked(invoke).mockResolvedValueOnce("/FreeSurfer").mockRejectedValueOnce(Error("Inference failed"));
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Inference failed"));
  expect(screen.queryByText("FreeSurfer setup required")).not.toBeInTheDocument();
  expect(screen.getByText("Cerebral WM")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("shows preflight progress and disables the run button until it finishes", async () => {
  let resolve!: (value: string) => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise<string>((r) => { resolve = r; }));
  vi.mocked(invoke).mockImplementationOnce(async () => { seed(); return run; });
  render(<Controls />);
  const button = screen.getByRole("button", {name: "Segment anatomy"});
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByRole("progressbar", {name: "Checking FreeSurfer"})).toBeInTheDocument();
  expect(button).toBeDisabled();
  expect(invoke).toHaveBeenCalledTimes(1);
  resolve("/FreeSurfer");
  await screen.findByText("Cerebral WM");
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("explains how to unlock segmentation for a new unsaved subject",()=>{
  render(<Controls subjectPath="" dirty/>);
  expect(screen.getByText(/Click Save subject…/)).toBeInTheDocument();
  expect(screen.getByText("Save subject first")).toBeInTheDocument();
  expect(screen.getByRole("button",{name:"Segment anatomy"})).toBeDisabled();
});
