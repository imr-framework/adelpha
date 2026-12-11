import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { DEFAULT_DTAM_PREFS, DEFAULT_SCANNER_HARDWARE, saveDtamRuntimePrefs, useDtamScannerProfile } from "../../desktop/dtamRuntime";
import { loadSettingsDraft, persistOperatorSetting } from "./draft";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../desktop/runtime", () => ({ isTauri: () => true, initDesktopRuntime: vi.fn() }));

afterEach(() => {
  localStorage.clear();
  invoke.mockReset();
});

it("loads saved scanner selections and refreshes after switching profiles", async () => {
  const systems = [
    { id: "custom_swoop", display_name: "64 mT", architecture: "Permanent magnet", field_strength_t: 0.064 },
    { id: "custom_access", display_name: "200 mT", architecture: "Permanent magnet", field_strength_t: 0.2 },
  ];
  const prefs = { ...DEFAULT_DTAM_PREFS, custom_systems: systems };
  invoke.mockResolvedValue({ ...prefs, scanner_id: "halbach_48mt" });
  const { result } = renderHook(() => useDtamScannerProfile());
  await waitFor(() => expect(result.current.profile?.fieldStrengthT).toBe(0.048));

  for (const entry of systems) {
    invoke.mockResolvedValue({ ...prefs, scanner_id: entry.id });
    act(() => { window.dispatchEvent(new Event("adelpha:runtime-changed")); });
    await waitFor(() => expect(result.current.profile).toEqual({
      id: entry.id, label: entry.display_name, fieldStrengthT: entry.field_strength_t, hardware: DEFAULT_SCANNER_HARDWARE,
    }));
  }
});

it("restores the operator profile from storage", () => {
  persistOperatorSetting("displayName", "Operator One");
  persistOperatorSetting("role", "Imaging physicist");
  persistOperatorSetting("lab", "MRI Lab");
  expect(loadSettingsDraft()).toMatchObject({
    displayName: "Operator One", role: "Imaging physicist", lab: "MRI Lab",
  });
});

it("rejects a successful command response if the runtime dropped the hardware on disk", async () => {
  const legacy = { id: "custom_lab", display_name: "Lab magnet", architecture: "Permanent magnet", field_strength_t: 0.064 };
  const saved = { ...DEFAULT_DTAM_PREFS, scanner_id: legacy.id, custom_systems: [legacy] };
  const desired = { ...saved, custom_systems: [{ ...legacy, hardware: DEFAULT_SCANNER_HARDWARE }] };
  invoke.mockResolvedValueOnce(desired).mockResolvedValueOnce(saved);

  await expect(saveDtamRuntimePrefs(desired)).rejects.toThrow(/dtam_runtime.json/);
  expect(invoke).toHaveBeenNthCalledWith(1, "set_dtam_runtime_prefs", { prefs: desired });
  expect(invoke).toHaveBeenNthCalledWith(2, "dtam_runtime_prefs");
});
