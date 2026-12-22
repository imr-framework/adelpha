import { removeProjectState } from "./projectStorage";
import { prepareProjectDeletion, finishProjectDeletion } from "./ProjectPersistence";
import { HARDWARE_STUDIES_KEY, useHardwareStudyStore } from "./hardwareStudyStore";

export type StudioProjectKind = "sample" | "user";
export type StudioApplication = "hardware" | "acquisition" | "reconstruction";
export type StudioLastView = "assembly" | "magnet" | "fem" | "gradients" | "rf" | "shimming";
export type StudioProjectClass = "acq" | "fem" | "magnet" | "gradient" | "rf" | "shimming" | "assembly" | "recon";
export type StudioSort = "modified" | "name";
export type StudioRecencyGroup = "today" | "yesterday" | "week" | "older";

export type StudioProject = {
  id: string;
  name: string;
  updatedAt: number;
  kind: StudioProjectKind;
  discipline: string;
  parts: number;
  application: StudioApplication;
  openedAt?: number;
  lastView?: StudioLastView;
  primaryClass?: StudioProjectClass;
  catalogParts?: number;
  includedParts?: number;
  preview?: string;
  summary?: string;
};

export const PROJECT_CLASS_META: Record<
  StudioProjectClass,
  { badge: string; label: string }
> = {
  acq: { badge: "Acq", label: "Acquisition" },
  fem: { badge: "FEM", label: "FEM" },
  magnet: { badge: "Magnet", label: "Magnet" },
  gradient: { badge: "Gradient", label: "Gradient" },
  rf: { badge: "RF", label: "RF" },
  shimming: { badge: "Shimming", label: "Shimming" },
  assembly: { badge: "Assembly", label: "Assembly" },
  recon: { badge: "Recon", label: "Reconstruction" },
};

export const PROJECT_CLASS_FILTERS: readonly { id: "all" | StudioProjectClass; badge: string; label: string }[] = [
  { id: "all", badge: "All", label: "All" },
  { id: "acq", badge: "Acq", label: "Acquisition" },
  { id: "fem", badge: "FEM", label: "FEM" },
  { id: "magnet", badge: "Magnet", label: "Magnet" },
  { id: "gradient", badge: "Gradient", label: "Gradient" },
  { id: "rf", badge: "RF", label: "RF" },
  { id: "shimming", badge: "Shimming", label: "Shimming" },
  { id: "assembly", badge: "Assembly", label: "Assembly" },
];

export const RECENCY_GROUPS: readonly { id: StudioRecencyGroup; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "week", label: "Earlier this week" },
  { id: "older", label: "Older" },
];

export const APPLICATIONS: readonly {
  id: StudioApplication;
  label: string;
  summary: string;
}[] = [
  {
    id: "hardware",
    label: "Hardware",
    summary: "Magnet, RF coils, and gradient coils together.",
  },
  {
    id: "acquisition",
    label: "Data acquisition",
    summary: "Pulse sequences and the data they collect.",
  },
];

export type StudioTutorialAction =
  | {
      kind: "settings";
      label: string;
      modelTab: "general" | "components" | "files";
    }
  | { kind: "examples"; label: string }
  | { kind: "projects"; label: string };

export type StudioTutorial = {
  id: string;
  title: string;
  duration: string;
  summary: string;
  preview?: string;
  steps: readonly string[];
  action?: StudioTutorialAction;
};

export type StudioPlugin = {
  id: string;
  name: string;
  summary: string;
};

const PROJECTS_KEY = "adelpha.studio.projects";
const PLUGINS_KEY = "adelpha.studio.plugins";
const PREVIEWS_KEY = "adelpha.studio.previews";
const DAY = 86_400_000;

export const STUDIO_DOCS_URL = "https://imr-framework.github.io/adelpha/";

export const TUTORIALS: readonly StudioTutorial[] = [
  {
    id: "halbach-dt",
    title: "Make a Halbach digital twin",
    duration: "3 min",
    summary: "Choose a bundled Halbach magnet, or import a GLB, for the twin viewport.",
    preview: "/project_previews/make_halbach_dt.png",
    steps: [
      "Open Settings → 3D Model → General.",
      "Select 48 mT, 47 mT, or 64 mT Halbach, or import a .glb on Files.",
      "Switch to Digital Twin and confirm the viewport shows that magnet.",
    ],
    action: { kind: "settings", label: "Open 3D Model", modelTab: "general" },
  },
  {
    id: "delta-dt",
    title: "Set the Delta digital twin",
    duration: "2 min",
    summary: "Select the bundled Delta v2 assembly for the twin and console.",
    preview: "/project_previews/set_delta_dt.png",
    steps: [
      "Open Settings → 3D Model → General.",
      "Choose Delta v2.",
      "Confirm Digital Twin and Imaging Console show that assembly.",
    ],
    action: { kind: "settings", label: "Open 3D Model", modelTab: "general" },
  },
  {
    id: "tour",
    title: "Navigate the studio",
    duration: "2 min",
    summary: "Orbit, pan, and frame an assembly without losing the part you care about.",
    steps: [
      "Open an assembly, such as Examples → Delta 0.2 T.",
      "Drag to orbit, Shift-drag to pan, and scroll to zoom.",
      "Use Front, Right, Top, Iso, or Fit (F). Press E to inspect a part.",
    ],
    action: { kind: "examples", label: "Open Examples" },
  },
  {
    id: "assemble",
    title: "Place a component",
    duration: "3 min",
    summary: "Add only the parts you need to the simulation set.",
    steps: [
      "Open an assembly project.",
      "Inspect a part, or open Settings → 3D Model → Components.",
      "Choose Add to simulation. The viewport shows only included parts.",
    ],
    action: { kind: "settings", label: "Open Components", modelTab: "components" },
  },
  {
    id: "materials",
    title: "Assign materials",
    duration: "2 min",
    summary: "Assign an MRI class and grade, then read it back from the inspector.",
    steps: [
      "Inspect a part, or open Settings → 3D Model → Components.",
      "Choose a class and grade, then Assign.",
      "Confirm the inspector shows the assignment.",
    ],
    action: { kind: "settings", label: "Open Components", modelTab: "components" },
  },
  {
    id: "field",
    title: "Inspect a field study",
    duration: "4 min",
    summary: "Run a bore field study and compare the map before and after shimming.",
    steps: [
      "Create a Hardware → Passive shimming project.",
      "Load a field map, or run with the synthetic bore field.",
      "Switch 3D and Slice, then compare ppm before and after.",
    ],
    action: { kind: "projects", label: "Go to Projects" },
  },
];

export const PLUGINS: readonly StudioPlugin[] = [
  { id: "field-mapper", name: "Field Mapper", summary: "Harmonic B0 maps on the bore." },
  { id: "shim-optimizer", name: "Shim Optimizer", summary: "Passive shim trays and iron placement." },
  { id: "thermal-solver", name: "Thermal Solver", summary: "Coil, cryostat, and gradient heat." },
  { id: "rf-budget", name: "RF Budget", summary: "Transmit and receive chain margins." },
  { id: "emi-kit", name: "EMI Kit", summary: "Shielding, seams, and ingress paths." },
  { id: "material-library", name: "Material Library", summary: "Grades, coatings, and magnet wire." },
];

export const PROJECT_TYPE_PREVIEWS = {
  magnet: "/project_previews/magnet.png",
  coil: "/project_previews/gradient_coil.png",
  rf: "/project_previews/rf_coil.png",
  shim: "/project_previews/magnet.png",
  acquisition: "/project_previews/mrzero.png",
  reconstruction: "/project_previews/mrzero.png",
  cryostat: "/project_previews/magnet.png",
} as const;

export function seedProjects(now = Date.now()): StudioProject[] {
  return [
    {
      id: "sample-halbach",
      name: "Delta 0.2 T",
      updatedAt: now - DAY,
      kind: "sample",
      discipline: "Magnet",
      parts: 24,
      application: "hardware",
      lastView: "assembly",
      primaryClass: "magnet",
      catalogParts: 24,
      includedParts: 24,
      summary: "Permanent magnet assembly",
    },
    {
      id: "sample-gradient",
      name: "Gradient coil stack",
      updatedAt: now - 3 * DAY,
      kind: "sample",
      discipline: "Gradients",
      parts: 11,
      application: "hardware",
      lastView: "gradients",
      primaryClass: "gradient",
      summary: "Standalone gradient design",
    },
    {
      id: "sample-cryostat",
      name: "Magnet inspection",
      updatedAt: now - 12 * DAY,
      kind: "sample",
      discipline: "Cryostat",
      parts: 8,
      application: "hardware",
      lastView: "assembly",
      primaryClass: "assembly",
      catalogParts: 8,
      includedParts: 8,
      summary: "Vacuum vessel and cooling",
    },
    {
      id: "sample-rf",
      name: "Solenoid RF coil",
      updatedAt: now - 4 * DAY,
      kind: "sample",
      discipline: "RF",
      parts: 1,
      application: "hardware",
      lastView: "rf",
      primaryClass: "rf",
      summary: "Standalone RF coil design",
    },
  ];
}

function isApplication(value: unknown): value is StudioApplication {
  return value === "hardware" || value === "acquisition" || value === "reconstruction";
}

function isLastView(value: unknown): value is StudioLastView {
  return (
    value === "assembly" ||
    value === "magnet" ||
    value === "fem" ||
    value === "gradients" ||
    value === "rf" ||
    value === "shimming"
  );
}

export function isProjectClass(value: unknown): value is StudioProjectClass {
  return (
    value === "acq" ||
    value === "fem" ||
    value === "magnet" ||
    value === "gradient" ||
    value === "rf" ||
    value === "shimming" ||
    value === "assembly" ||
    value === "recon"
  );
}

function isStudioProject(value: unknown): value is StudioProject {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    typeof row.name === "string" &&
    typeof row.updatedAt === "number" &&
    typeof row.discipline === "string" &&
    typeof row.parts === "number" &&
    (row.kind === "sample" || row.kind === "user")
  );
}

function asCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeProject(row: StudioProject): StudioProject {
  const preview = typeof row.preview === "string" && row.preview.length > 0 ? row.preview : undefined;
  const summary = typeof row.summary === "string" && row.summary.trim() ? row.summary.trim() : undefined;
  return {
    ...row,
    application: isApplication(row.application) ? row.application : "hardware",
    openedAt: typeof row.openedAt === "number" ? row.openedAt : undefined,
    lastView: isLastView(row.lastView) ? row.lastView : undefined,
    primaryClass: isProjectClass(row.primaryClass) ? row.primaryClass : undefined,
    catalogParts: asCount(row.catalogParts),
    includedParts: asCount(row.includedParts),
    preview,
    summary,
  };
}

export function disciplineFor(application: StudioApplication): string {
  if (application === "acquisition") return "Acquisition";
  if (application === "reconstruction") return "Reconstruction";
  return "Hardware";
}

function writeProjects(projects: StudioProject[]) {
  try {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(projects));
  } catch {
    /* private mode / blocked storage */
  }
}

/** Saved studies only. Example starters stay in code so a first launch is not a fake history. */
export function readProjects(): StudioProject[] {
  try {
    const raw = localStorage.getItem(PROJECTS_KEY);
    if (raw == null) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isStudioProject).map(normalizeProject).sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

function nextId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `project-${Date.now().toString(36)}`;
}

export function saveNewProject(
  name: string,
  choice: {
    application: StudioApplication;
    lastView?: StudioLastView;
    primaryClass?: StudioProjectClass;
    discipline?: string;
    preview?: string;
    summary?: string;
  },
): StudioProject {
  const application = choice.application;
  const now = Date.now();
  const lastView = choice.lastView ?? defaultLastView(application);
  const discipline = choice.discipline ?? disciplineFor(application);
  const project: StudioProject = {
    id: nextId(),
    name: name.trim(),
    updatedAt: now,
    openedAt: now,
    kind: "user",
    discipline,
    parts: 0,
    application,
    lastView,
    primaryClass: choice.primaryClass ?? deriveProjectClass(application, lastView, discipline),
    preview: choice.preview,
    summary: choice.summary,
  };
  const existing = readProjects();
  writeProjects([project, ...existing.filter((item) => item.id !== project.id)]);
  return project;
}

export function createFromExample(example: StudioProject): StudioProject {
  return saveNewProject(example.name, {
    application: example.application,
    lastView: example.lastView ?? inferLastView(example),
    primaryClass: projectClass(example),
    discipline: example.discipline,
    summary: example.summary,
  });
}

export function syncProjectParts(id: string, parts: number): StudioProject | null {
  return patchProject(id, { parts, includedParts: parts }, { touchUpdated: true });
}

export function syncProjectAssembly(
  id: string,
  counts: { catalogParts: number; includedParts: number },
): StudioProject | null {
  return patchProject(
    id,
    {
      parts: counts.catalogParts,
      catalogParts: counts.catalogParts,
      includedParts: counts.includedParts,
    },
    { touchUpdated: true },
  );
}

export function touchProject(id: string): StudioProject | null {
  return patchProject(id, { openedAt: Date.now() }, { touchUpdated: false });
}

export function rememberProjectView(id: string, lastView: StudioLastView): StudioProject | null {
  return patchProject(id, { lastView }, { touchUpdated: false });
}

export function rememberProjectPreview(id: string, preview: string): StudioProject | null {
  writePreview(id, preview);
  return patchProject(id, { preview }, { touchUpdated: false });
}

function patchProject(
  id: string,
  patch: Partial<StudioProject>,
  options: { touchUpdated: boolean },
): StudioProject | null {
  const existing = readProjects();
  const found = existing.find((item) => item.id === id);
  if (!found) return null;
  const next = {
    ...found,
    ...patch,
    updatedAt: options.touchUpdated ? Date.now() : found.updatedAt,
  };
  const unchanged =
    next.updatedAt === found.updatedAt &&
    next.openedAt === found.openedAt &&
    next.lastView === found.lastView &&
    next.parts === found.parts &&
    next.catalogParts === found.catalogParts &&
    next.includedParts === found.includedParts &&
    next.preview === found.preview;
  if (unchanged) return found;
  writeProjects(existing.map((item) => (item.id === id ? next : item)));
  return next;
}

export function featuredProject(projects: StudioProject[]): StudioProject | null {
  const user = projects.filter((project) => project.kind === "user");
  if (user.length === 0) return null;
  return [...user].sort((a, b) => lastOpenedAt(b) - lastOpenedAt(a))[0] ?? null;
}

export function lastOpenedAt(project: StudioProject): number {
  return project.openedAt ?? project.updatedAt;
}

export function defaultLastView(application: StudioApplication): StudioLastView | undefined {
  return application === "hardware" ? "assembly" : undefined;
}

export function inferLastView(project: StudioProject): StudioLastView | undefined {
  if (isLastView(project.lastView)) return project.lastView;
  if (project.application !== "hardware") return undefined;
  if (project.discipline === "Gradients") return "gradients";
  if (project.discipline === "RF") return "rf";
  return "assembly";
}

export function deriveProjectClass(
  application: StudioApplication,
  lastView?: StudioLastView,
  discipline?: string,
): StudioProjectClass {
  if (application === "acquisition") return "acq";
  if (application === "reconstruction") return "recon";
  if (lastView === "gradients" || discipline === "Gradients") return "gradient";
  if (lastView === "rf" || discipline === "RF") return "rf";
  if (lastView === "shimming" || discipline === "Shimming") return "shimming";
  if (lastView === "fem") return "fem";
  if (lastView === "magnet") return "magnet";
  if (discipline === "Magnet") return "magnet";
  return "assembly";
}

export function projectClass(project: StudioProject): StudioProjectClass {
  if (project.application === "hardware" && inferLastView(project) === "fem") return "fem";
  if (isProjectClass(project.primaryClass)) return project.primaryClass;
  return deriveProjectClass(project.application, inferLastView(project), project.discipline);
}

export function projectClassMeta(project: StudioProject) {
  return PROJECT_CLASS_META[projectClass(project)];
}

export function matchesProjectClass(project: StudioProject, filter: "all" | StudioProjectClass): boolean {
  if (filter === "all") return true;
  return projectClass(project) === filter;
}

export function engineLabel(project: StudioProject): string | undefined {
  if (project.application === "acquisition") return "MRzero";
  if (project.application === "reconstruction") return "MRzero";
  const view = inferLastView(project);
  if (view === "gradients" || project.discipline === "Gradients") return "PyCoilGen";
  if (view === "rf" || project.discipline === "RF") return "RFcoilbuilder";
  if (view === "magnet") return "HalbachMRIDesigner";
  if (view === "fem") return "Elmer";
  return undefined;
}

export function studyTypeLabel(project: StudioProject): string {
  return projectClass(project) === "fem" ? "FEM" : engineLabel(project) ?? projectClassMeta(project).label;
}

export function isStandaloneProject(project: StudioProject): boolean {
  if (project.application !== "hardware") return true;
  const view = inferLastView(project);
  return view === "gradients" || view === "rf" || view === "shimming" || view === "magnet";
}

export function hasSetupDestination(project: StudioProject): boolean {
  if (project.application !== "hardware") return false;
  return inferLastView(project) === "fem";
}

export function setupViewFor(): StudioLastView {
  return "fem";
}

export function projectDetail(project: StudioProject): string {
  const engine = engineLabel(project);
  const withEngine = (detail: string) => (engine && !detail.includes(engine) ? `${detail} · ${engine}` : detail);
  if (project.application === "acquisition") return withEngine("Acquisition simulation");
  if (project.application === "reconstruction") return withEngine("Reconstruction study");
  const view = inferLastView(project);
  if (view === "gradients") return withEngine(project.summary ?? "Standalone design");
  if (view === "rf") return withEngine(project.summary ?? "Standalone design");
  if (view === "magnet") return withEngine(project.summary ?? "Halbach array");
  if (view === "shimming") return withEngine(project.summary ?? "Optimization study");
  const catalog = project.catalogParts ?? (project.includedParts == null ? undefined : project.parts);
  const included = project.includedParts ?? (project.catalogParts == null ? project.parts : undefined);
  if (catalog != null && included != null && (catalog > 0 || included > 0)) {
    return withEngine(`${formatParts(catalog)} · ${included} included`);
  }
  if (included != null && included > 0) return withEngine(`${included} included`);
  if (catalog != null && catalog > 0) return withEngine(formatParts(catalog));
  if (project.parts > 0) return withEngine(formatParts(project.parts));
  return withEngine(project.summary ?? (projectClass(project) === "fem" ? "FEM study" : projectClass(project) === "magnet" ? "Halbach array" : "Assembly study"));
}

export function matchesQuery(project: StudioProject, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const cls = projectClassMeta(project);
  const haystack = [
    project.name,
    project.discipline,
    cls.badge,
    cls.label,
    engineLabel(project) ?? "",
    projectDetail(project),
    project.summary ?? "",
    project.application,
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

export function sortProjects(projects: StudioProject[], sort: StudioSort): StudioProject[] {
  const next = [...projects];
  if (sort === "name") {
    next.sort((a, b) => a.name.localeCompare(b.name) || b.updatedAt - a.updatedAt);
    return next;
  }
  next.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
  return next;
}

export function visibleProjects(
  projects: StudioProject[],
  query: string,
  filter: "all" | StudioProjectClass,
  sort: StudioSort,
): StudioProject[] {
  return sortProjects(
    projects.filter((project) => project.kind === "user" && matchesQuery(project, query) && matchesProjectClass(project, filter)),
    sort,
  );
}

export function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function localeWeekStartsOn(): number {
  try {
    const tag = typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";
    const locale = new Intl.Locale(tag);
    const info =
      "getWeekInfo" in locale && typeof locale.getWeekInfo === "function"
        ? locale.getWeekInfo()
        : "weekInfo" in locale
          ? (locale as Intl.Locale & { weekInfo?: { firstDay: number } }).weekInfo
          : undefined;
    if (info?.firstDay == null) return 0;
    return info.firstDay === 7 ? 0 : info.firstDay;
  } catch {
    return 0;
  }
}

export function startOfLocalWeek(ms: number, weekStartsOn = localeWeekStartsOn()): number {
  const date = new Date(startOfLocalDay(ms));
  const day = date.getDay();
  date.setDate(date.getDate() - ((day - weekStartsOn + 7) % 7));
  return date.getTime();
}

export function recencyGroup(
  updatedAt: number,
  now = Date.now(),
  weekStartsOn = localeWeekStartsOn(),
): StudioRecencyGroup {
  const day = startOfLocalDay(updatedAt);
  const today = startOfLocalDay(now);
  if (day >= today) return "today";
  if (day >= today - DAY) return "yesterday";
  if (day >= startOfLocalWeek(now, weekStartsOn)) return "week";
  return "older";
}

export function groupProjects(
  projects: StudioProject[],
  now = Date.now(),
  weekStartsOn = localeWeekStartsOn(),
): { id: StudioRecencyGroup; label: string; projects: StudioProject[] }[] {
  const buckets: Record<StudioRecencyGroup, StudioProject[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  };
  for (const project of projects) {
    buckets[recencyGroup(project.updatedAt, now, weekStartsOn)].push(project);
  }
  return RECENCY_GROUPS.filter((group) => buckets[group.id].length > 0).map((group) => ({
    ...group,
    projects: buckets[group.id],
  }));
}

export function formatModifiedDate(updatedAt: number, now = Date.now()): string {
  const group = recencyGroup(updatedAt, now);
  const date = new Date(updatedAt);
  if (group === "today") return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (group === "yesterday" || group === "week") return date.toLocaleDateString(undefined, { weekday: "short" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function readPreviewMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PREVIEWS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value.length > 0) out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writePreview(id: string, preview: string) {
  try {
    localStorage.setItem(PREVIEWS_KEY, JSON.stringify({ ...readPreviewMap(), [id]: preview }));
  } catch {
    /* quota / private mode */
  }
}

export function readProjectPreview(id: string): string | undefined {
  return readPreviewMap()[id];
}

export function projectPreviewSrc(project: StudioProject): string {
  return PROJECT_TYPE_PREVIEWS[previewKind(project)];
}

export function tutorialPreviewSrc(tutorial: StudioTutorial): string {
  if (tutorial.preview) return tutorial.preview;
  if (tutorial.id === "assemble") return PROJECT_TYPE_PREVIEWS.rf;
  return PROJECT_TYPE_PREVIEWS.magnet;
}

export function previewKind(
  project: StudioProject,
): keyof typeof PROJECT_TYPE_PREVIEWS {
  const cls = projectClass(project);
  if (cls === "acq") return "acquisition";
  if (cls === "recon") return "reconstruction";
  if (cls === "rf") return "rf";
  if (cls === "gradient") return "coil";
  if (cls === "shimming") return "shim";
  if (project.discipline === "Cryostat") return "cryostat";
  return "magnet";
}

export function readInstalledPluginIds(): string[] {
  try {
    const raw = localStorage.getItem(PLUGINS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

export function setPluginInstalled(id: string, installed: boolean): string[] {
  const current = new Set(readInstalledPluginIds());
  if (installed) current.add(id);
  else current.delete(id);
  const next = [...current];
  try {
    localStorage.setItem(PLUGINS_KEY, JSON.stringify(next));
  } catch {
    /* private mode / blocked storage */
  }
  return next;
}

export function formatRelative(updatedAt: number, now = Date.now()): string {
  const days = Math.floor(Math.max(0, now - updatedAt) / DAY);
  if (days < 1) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 14) return `${days} days ago`;
  const weeks = Math.floor(days / 7);
  return weeks === 1 ? "1 week ago" : `${weeks} weeks ago`;
}

export function formatEdited(updatedAt: number, now = Date.now()): string {
  const relative = formatRelative(updatedAt, now).toLowerCase();
  if (relative === "today" || relative === "yesterday") return `Edited ${relative}`;
  return `Edited ${relative}`;
}

export function formatOpened(openedAt: number, now = Date.now()): string {
  return `Last opened ${formatRelative(openedAt, now).toLowerCase()}`;
}

export function formatParts(parts: number): string {
  return parts === 1 ? "1 part" : `${parts} parts`;
}

export function shortcutLabel(): string {
  if (typeof navigator === "undefined") return "Ctrl+K";
  return /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent) ? "⌘K" : "Ctrl+K";
}

/** Remove only this saved project, its preview, and its project-specific study history. */
export async function deleteProject(id: string): Promise<void> {
  const projects = readProjects();
  if (!projects.some((project) => project.id === id && project.kind === "user")) return;
  await prepareProjectDeletion(id);
  const previous: [string, string | null][] = [];
  let studies;
  try {
    const previews = { ...readPreviewMap() };
    delete previews[id];
    studies = { ...useHardwareStudyStore.getState().projects };
    delete studies[id];
    const updates = [
      [PROJECTS_KEY, JSON.stringify(projects.filter(project => project.id !== id))],
      [PREVIEWS_KEY, JSON.stringify(previews)],
      [HARDWARE_STUDIES_KEY, JSON.stringify(studies)],
    ];
    for (const [key] of updates) previous.push([key, localStorage.getItem(key)]);
    for (const [key, value] of updates) localStorage.setItem(key, value);
    // Commit durable deletion last: a failed metadata write must never erase history.
    await removeProjectState(id);
  } catch (error) {
    for (const [key, value] of previous) {
      try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* Preserve original error. */ }
    }
    finishProjectDeletion(id, false);
    throw error;
  }
  for (const key of [`adelpha-fem-step-${id}`, `fem-drawer-${id}`]) {
    try { sessionStorage.removeItem(key); } catch { /* Legacy session cache only. */ }
  }
  finishProjectDeletion(id, true);
  useHardwareStudyStore.setState({ projects: studies });
}
