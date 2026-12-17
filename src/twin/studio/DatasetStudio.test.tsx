import { render, screen, fireEvent } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { AcquisitionStudio } from "./StudioApplication";
import { manifest } from "./DatasetStudio";
import { open } from "@tauri-apps/plugin-dialog";
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => "/POCEMR001"),
}));
vi.mock("@tauri-apps/api/path", () => ({
  join: async (...paths: string[]) => paths.join("/"),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  readDir: async (p: string) =>
    p.endsWith("001")
      ? [
          { name: "3T", isDirectory: true },
          { name: "64mT", isDirectory: true },
        ]
      : [{ name: "POCEMR001_T2.nii.gz", isFile: true }],
}));
vi.mock("../mri/api", () => ({
  fetchSequences: async () => {
    throw Error("offline");
  },
}));
it("lists paired folder choices and isolates preview from the phantom", async () => {
  render(<AcquisitionStudio projectName="dataset" />);
  const select = screen.getByLabelText(/Simulation dataset/);
  fireEvent.change(select, { target: { value: "custom" } });
  expect(screen.queryByText("Run simulation")).toBeNull();
  expect(screen.getAllByRole("listitem")).toHaveLength(5);
  fireEvent.click(screen.getByText("Browse subject folder…"));
  await screen.findByText("3T/POCEMR001_T2.nii.gz");
  expect(screen.getByText("64mT/POCEMR001_T2.nii.gz")).toBeTruthy();
  expect(open).toHaveBeenCalled();
  fireEvent.change(select, { target: { value: "phantom" } });
  expect(screen.getByText("Run simulation")).toBeTruthy();
});
it("exports metadata without display pixels", () => {
  const scan = {
    path: "a.nii",
    field: "0.064",
    contrast: "T2w",
    sha256: "abc",
    meta: { dims: [2, 2, 2] },
    pixels: new Uint8ClampedArray(8),
  } as unknown as Parameters<typeof manifest>[0];
  expect(manifest(scan)).toMatchObject({
    field_strength_t: 0.064,
    geometry: { dims: [2, 2, 2] },
  });
  expect(manifest(scan)).not.toHaveProperty("pixels");
});
