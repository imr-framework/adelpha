import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { DtamTwinSetupSection } from "./DtamSetupSection";
import { DEFAULT_DTAM_PREFS, readDtamRuntimePrefs, saveDtamRuntimePrefs } from "../../desktop/dtamRuntime";
vi.mock("../../desktop/runtime", () => ({ isTauri: () => true, getRuntime: () => ({}) }));
vi.mock("../../desktop/dtamRuntime", async (original) => ({
  ...await original<typeof import("../../desktop/dtamRuntime")>(),
  readDtamRuntimePrefs: vi.fn(), saveDtamRuntimePrefs: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(readDtamRuntimePrefs).mockResolvedValue(DEFAULT_DTAM_PREFS);
  vi.mocked(saveDtamRuntimePrefs).mockImplementation(async (prefs) => prefs);
});
it("saves and selects a custom hardware system", async () => {
  render(<DtamTwinSetupSection />);
  await waitFor(() => expect(readDtamRuntimePrefs).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "Define new system" }));
  fireEvent.change(screen.getByLabelText("System name"), { target: { value: "Lab magnet" } });
  fireEvent.change(screen.getByLabelText("Nominal field strength in tesla"), { target: { value: "0.1" } });
  fireEvent.click(screen.getByRole("button", { name: "Save and use system" }));
  await waitFor(() => expect(screen.getByRole("option", { name: "Lab magnet" })).toBeInTheDocument());
  const saved = vi.mocked(saveDtamRuntimePrefs).mock.calls.at(-1)![0];
  expect(saved.custom_systems?.[0].field_strength_t).toBe(0.1);
  expect(saved.scanner_id).toBe(saved.custom_systems?.[0].id);
});
it("keeps the active selection if switching fails", async () => {
  vi.mocked(saveDtamRuntimePrefs).mockRejectedValue(new Error("Could not restart"));
  render(<DtamTwinSetupSection />);
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Scanner profile" })).toBeEnabled());
  fireEvent.change(screen.getByRole("combobox", { name: "Scanner profile" }), { target: { value: "halbach_48mt" } });
  await screen.findByText("Could not restart");
  expect(screen.getByRole("combobox", { name: "Scanner profile" })).toHaveValue("simulated_scanner");
});

it("persists edited hardware and repopulates it from saved preferences", async () => {
  const existing = { id: "custom_lab", display_name: "Lab magnet", architecture: "Permanent magnet", field_strength_t: 0.064 };
  let disk = { ...DEFAULT_DTAM_PREFS, scanner_id: existing.id, custom_systems: [existing] } as Awaited<ReturnType<typeof readDtamRuntimePrefs>>;
  vi.mocked(readDtamRuntimePrefs).mockImplementation(async () => disk);
  vi.mocked(saveDtamRuntimePrefs).mockImplementation(async prefs => {
    disk = JSON.parse(JSON.stringify(prefs));
    return disk;
  });

  const editor = render(<DtamTwinSetupSection />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit selected system" }));
  fireEvent.change(screen.getByLabelText("X gradient amplitude · mT/m"), { target: { value: "12" } });
  fireEvent.change(screen.getByLabelText("Y gradient slew · T/m/s"), { target: { value: "32" } });
  fireEvent.change(screen.getByLabelText("B₀ inhomogeneity · ppm peak to peak"), { target: { value: "34" } });
  fireEvent.change(screen.getByLabelText("Receive channels"), { target: { value: "4" } });
  fireEvent.click(screen.getByRole("button", { name: "Save and use system" }));
  await screen.findByText("Saved. The twin is using these settings.");
  expect(disk.custom_systems).toHaveLength(1);
  expect(disk.custom_systems?.[0]).toMatchObject({
    id: existing.id,
    hardware: { inhomogeneity_ppm: 34, gradients: { x: { max_mt_m: 12 }, y: { slew_t_m_s: 32 } }, rf: { rx_channels: 4 } },
  });

  editor.unmount();
  render(<DtamTwinSetupSection />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit selected system" }));
  expect(screen.getByLabelText("X gradient amplitude · mT/m")).toHaveValue(12);
  expect(screen.getByLabelText("Y gradient slew · T/m/s")).toHaveValue(32);
  expect(screen.getByLabelText("B₀ inhomogeneity · ppm peak to peak")).toHaveValue(34);
  expect(screen.getByLabelText("Receive channels")).toHaveValue(4);
});
