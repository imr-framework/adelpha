import { useEffect, useState } from "react";
import { initDesktopRuntime, isTauri, restartRuntime, type RuntimeStatus } from "./runtime";

export const GRADIENT_AXES = ["x", "y", "z"] as const;
export type GradientAxis = typeof GRADIENT_AXES[number];

export type ScannerHardware = {
  inhomogeneity_ppm: number;
  gradients: Record<GradientAxis, { max_mt_m: number; slew_t_m_s: number }>;
  rf: { tx_channels: number; rx_channels: number; max_b1_ut: number };
};

export const DEFAULT_SCANNER_HARDWARE: ScannerHardware = {
  inhomogeneity_ppm: 20,
  gradients: {
    x: { max_mt_m: 15, slew_t_m_s: 40 },
    y: { max_mt_m: 15, slew_t_m_s: 40 },
    z: { max_mt_m: 15, slew_t_m_s: 40 },
  },
  rf: { tx_channels: 1, rx_channels: 1, max_b1_ut: 120 },
};

export type DtamRuntimePrefs = {
  scanner_id: string;
  environment: string;
  agent_model: string;
  agent_mode: string;
  custom_systems?: { id: string; display_name: string; architecture: string; field_strength_t: number; hardware?: ScannerHardware }[];
};

export const DEFAULT_DTAM_PREFS: DtamRuntimePrefs = {
  scanner_id: "simulated_scanner",
  environment: "development",
  agent_model: "gemini-2.5-flash",
  agent_mode: "observe",
};

export const DTAM_SCANNERS = [
  { value: "simulated_scanner", label: "Simulated scanner", field_strength_t: 0.048 },
  { value: "halbach_48mt", label: "48 mT Halbach", field_strength_t: 0.048 },
] as const;

export const DTAM_ENVIRONMENTS = [
  { value: "development", label: "Development" },
  { value: "production", label: "Production" },
  { value: "testing", label: "Testing" },
] as const;

export const DTAM_AGENT_MODELS = [
  { value: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
  { value: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
] as const;

export const DTAM_AGENT_MODES = [
  { value: "observe", label: "Observe" },
  { value: "recommend", label: "Recommend" },
  { value: "act", label: "Act (simulated)" },
] as const;

export async function readDtamRuntimePrefs(): Promise<DtamRuntimePrefs> {
  if (!isTauri()) return DEFAULT_DTAM_PREFS;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<DtamRuntimePrefs>("dtam_runtime_prefs");
}

export function getDtamScannerProfile(prefs: DtamRuntimePrefs, id = prefs.scanner_id) {
  const custom = prefs.custom_systems?.find(system => system.id === id);
  if (custom) return { id, label: custom.display_name, fieldStrengthT: custom.field_strength_t, hardware: custom.hardware ?? DEFAULT_SCANNER_HARDWARE };
  const builtin = DTAM_SCANNERS.find(scanner => scanner.value === id);
  return builtin ? { id, label: builtin.label, fieldStrengthT: builtin.field_strength_t, hardware: DEFAULT_SCANNER_HARDWARE } : null;
}

export function useDtamScannerProfile(scannerId?: string) {
  const desktop = isTauri();
  const [prefs, setPrefs] = useState<DtamRuntimePrefs | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!desktop) return;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      setPrefs(null);
      setError(null);
      void readDtamRuntimePrefs().then(next => {
        if (current === revision) setPrefs(next);
      }).catch(err => {
        if (current === revision) setError(err instanceof Error ? err.message : String(err));
      });
    };
    refresh();
    window.addEventListener("adelpha:runtime-changed", refresh);
    return () => {
      revision++;
      window.removeEventListener("adelpha:runtime-changed", refresh);
    };
  }, [desktop]);

  return {
    desktop,
    profile: prefs ? getDtamScannerProfile(prefs, scannerId) : null,
    loading: desktop && !prefs && !error,
    error,
  };
}

export function scannerHardwareMatches(expected: ScannerHardware, actual?: ScannerHardware): boolean {
  return Boolean(actual && expected.inhomogeneity_ppm === actual.inhomogeneity_ppm
    && GRADIENT_AXES.every(axis =>
      expected.gradients[axis].max_mt_m === actual.gradients?.[axis]?.max_mt_m
      && expected.gradients[axis].slew_t_m_s === actual.gradients?.[axis]?.slew_t_m_s)
    && expected.rf.tx_channels === actual.rf?.tx_channels
    && expected.rf.rx_channels === actual.rf?.rx_channels
    && expected.rf.max_b1_ut === actual.rf?.max_b1_ut);
}

export async function saveDtamRuntimePrefs(prefs: DtamRuntimePrefs): Promise<DtamRuntimePrefs> {
  if (!isTauri()) {
    throw new Error("DTAM settings are saved in the Adelpha desktop app.");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    await invoke<DtamRuntimePrefs>("set_dtam_runtime_prefs", { prefs });
    const saved = await readDtamRuntimePrefs();
    if (saved.scanner_id !== prefs.scanner_id || saved.environment !== prefs.environment
      || saved.agent_model !== prefs.agent_model || saved.agent_mode !== prefs.agent_mode) {
      throw new Error("Could not verify the saved Twin settings.");
    }
    for (const requested of prefs.custom_systems ?? []) {
      const stored = saved.custom_systems?.find(system => system.id === requested.id);
      if (!stored || stored.display_name !== requested.display_name
        || stored.architecture !== requested.architecture || stored.field_strength_t !== requested.field_strength_t
        || (requested.hardware && !scannerHardwareMatches(requested.hardware, stored.hardware))) {
        throw new Error(`Could not verify “${requested.display_name}” in dtam_runtime.json. Quit Adelpha and rebuild the desktop runtime from the updated source.`);
      }
    }
    return saved;
  } finally {
    await initDesktopRuntime();
    window.dispatchEvent(new Event("adelpha:runtime-changed"));
  }
}

export async function revealDtamConfigDir(): Promise<string> {
  if (!isTauri()) {
    throw new Error("The DTAM config folder is managed by the Adelpha desktop app.");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("reveal_dtam_config_dir");
}

export async function restartDtamRuntime(): Promise<RuntimeStatus> {
  return restartRuntime();
}
