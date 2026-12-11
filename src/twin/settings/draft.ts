/**
 * Local settings draft.
 *
 * Console theme, scanner model, viewport background, model colors, camera
 * rotation, render mode, temperature map, part bindings, and workspace prefs all
 * persist through their own stores and apply immediately. Everything left in
 * this draft is session-local, except for the persisted operator profile.
 */
export type Draft = {
  displayName: string;
  role: string;
  lab: string;
  theme: "dark" | "system" | "light";
  density: "comfortable" | "compact";
  reduceMotion: boolean;
  notifyScanner: boolean;
  notifyAgents: boolean;
  notifyTemp: boolean;
  notifyEmail: boolean;
  defaultWorkspace: string;
  restoreLayout: boolean;
  rememberPanel: boolean;
  defaultSequence: string;
  units: string;
  plotTiming: boolean;
  telemetryHz: string;
  showCad: boolean;
  cameraTracking: boolean;
  currentModel: string;
  renderQuality: "performance" | "balanced" | "ultra";
  pbrMaterials: boolean;
  showInternal: boolean;
  environment: string;
  sensorOverlays: boolean;
  fieldViz: string;
  liveTelemetry: boolean;
  primaryModel: string;
  fastModel: string;
  autonomy: "ask" | "balanced" | "act";
  explainDecisions: boolean;
  confirmCritical: boolean;
  webSearch: boolean;
  projectMemory: boolean;
  cameraEnabled: boolean;
  adkEnabled: boolean;
  dtamEnabled: boolean;
  cameraAccess: boolean;
  crashReports: boolean;
  usageAnalytics: boolean;
  autoUpdate: boolean;
};

export type PatchDraft = <K extends keyof Draft>(key: K, value: Draft[K]) => void;

export const INITIAL_DRAFT: Draft = {
  displayName: "Name",
  role: "Role",
  lab: "Lab name",
  theme: "dark",
  density: "comfortable",
  reduceMotion: false,
  notifyScanner: true,
  notifyAgents: true,
  notifyTemp: true,
  notifyEmail: false,
  defaultWorkspace: "digital-twin",
  restoreLayout: true,
  rememberPanel: true,
  defaultSequence: "tse_3D",
  units: "si",
  plotTiming: false,
  telemetryHz: "2",
  showCad: true,
  cameraTracking: true,
  currentModel: "halbach-48",
  renderQuality: "balanced",
  pbrMaterials: true,
  showInternal: true,
  environment: "dark-studio",
  sensorOverlays: true,
  fieldViz: "none",
  liveTelemetry: true,
  primaryModel: "adelpha-auto",
  fastModel: "qwen-local",
  autonomy: "balanced",
  explainDecisions: true,
  confirmCritical: true,
  webSearch: true,
  projectMemory: true,
  cameraEnabled: true,
  adkEnabled: true,
  dtamEnabled: true,
  cameraAccess: true,
  crashReports: true,
  usageAnalytics: false,
  autoUpdate: false,
};

const OPERATOR_PROFILE_KEY = "adelpha.operator-profile";
const PROFILE_FIELDS = ["displayName", "role", "lab"] as const;
type ProfileField = typeof PROFILE_FIELDS[number];

function readOperatorProfile(): Pick<Draft, ProfileField> {
  const defaults = { displayName: INITIAL_DRAFT.displayName, role: INITIAL_DRAFT.role, lab: INITIAL_DRAFT.lab };
  try {
    const saved = JSON.parse(localStorage.getItem(OPERATOR_PROFILE_KEY) ?? "null");
    for (const key of PROFILE_FIELDS) {
      if (typeof saved?.[key] === "string") defaults[key] = saved[key];
    }
  } catch {
    // Start with the defaults when storage is unavailable or invalid.
  }
  return defaults;
}

export function loadSettingsDraft(): Draft {
  return { ...INITIAL_DRAFT, ...readOperatorProfile() };
}

export function persistOperatorSetting(key: keyof Draft, value: Draft[keyof Draft]) {
  if ((key === "displayName" || key === "role" || key === "lab") && typeof value === "string") {
    localStorage.setItem(OPERATOR_PROFILE_KEY, JSON.stringify({ ...readOperatorProfile(), [key]: value }));
  }
}
