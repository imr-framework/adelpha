import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Atom, Check, Image as ImageIcon, LayoutGrid, List, Loader, LogOut, Maximize2, Play, PlusSquare, Square, Wrench, X, Zap } from "lucide-react";
import { pickSeqFile } from "../desktop/pickSeqFile";
import {
  applyAcquisitionHandoff,
  subscribeAcquisitionHandoff,
  takeAcquisitionHandoff,
  type AcquisitionHandoff,
} from "./acquisitionHandoff";
import {
  connectMriEvents,
  createScan,
  createScanPsd,
  deleteScan,
  duplicateScan,
  editScan,
  emptyPatient,
  endExam,
  fetchAcqConfig,
  fetchCurrentExam,
  fetchMriHealth,
  fetchScan,
  fetchScans,
  fetchSequences,
  fetchServices,
  patchScan,
  formatDevicePingStatus,
  pingDevice,
  prepareScan,
  respondEvent,
  startExam,
  stopScan,
  uploadSeqFile,
} from "./mri/api";
import type {
  ExamResponse,
  MriEvent,
  ParameterProperty,
  PatientInformation,
  SavedProtocol,
  ScanQueueEntry,
  ScanTask,
  SeqTab,
  SequenceInfo,
} from "./mri/types";
import type { AcqConfig } from "./mri/api";
import {
  AboutDialog,
  AlertDialog,
  ConfigDialog,
  DefinitionDialog,
  FlexDialog,
  LogDialog,
  Overlay,
  QueryDialog,
  RegistrationForm,
  ResultStage,
  ShimDialog,
  StatusDialog,
  StudyDialog,
  viewerSeriesLabel,
  type ViewerTarget,
} from "./ImagingDialogs";
import { ProtocolBrowser } from "./ProtocolBrowser";
import { ScientificPlot } from "./ScientificPlot";

/** Shown in the topbar hamburger while Imaging Console is active. */
export type ImagingMenuAction =
  | "register"
  | "study"
  | "protocols"
  | "flex"
  | "layout-1"
  | "layout-2"
  | "layout-3"
  | "close-exam"
  | "status"
  | "logs"
  | "config"
  | "shutdown"
  | "about"
  | "debug-refresh";

export type ImagingMenuEntry =
  | { heading: string }
  | { id: ImagingMenuAction; label: string; indent?: boolean };

export const IMAGING_MENU: { section: string; items: ImagingMenuEntry[] }[] = [
  {
    section: "Exam",
    items: [
      { id: "register", label: "Patient Registration…" },
      { heading: "Layout" },
      { id: "layout-3", label: "3 viewers", indent: true },
      { id: "layout-2", label: "2 viewers", indent: true },
      { id: "layout-1", label: "1 viewer", indent: true },
      { id: "study", label: "Study Viewer…" },
      { id: "protocols", label: "Protocol Browser…" },
      { id: "flex", label: "Flex Viewer…" },
      { id: "close-exam", label: "Close Exam…" },
    ],
  },
  {
    section: "Control",
    items: [
      { id: "status", label: "System Status…" },
      { id: "logs", label: "Log Viewer…" },
      { id: "config", label: "Configuration…" },
      { id: "shutdown", label: "Shutdown…" },
    ],
  },
  {
    section: "Help",
    items: [{ id: "about", label: "About…" }],
  },
  {
    section: "Debug",
    items: [{ id: "debug-refresh", label: "Refresh scan list" }],
  },
];

/** @deprecated use IMAGING_MENU — kept so older imports still type-check. */
export const IMAGING_CONSOLE_MENU = ["Exam", "Control", "Help", "Debug"] as const;

const TABS: { id: SeqTab; label: string }[] = [
  { id: "sequence", label: "SEQUENCE" },
  { id: "adjustments", label: "ADJUSTMENTS" },
  { id: "system", label: "SYSTEM" },
  { id: "processing", label: "PROCESSING" },
  { id: "other", label: "OTHER" },
];

function ageFromDob(yyyymmdd: string): number {
  if (yyyymmdd.length !== 8) return 0;
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  const today = new Date();
  let age = today.getFullYear() - y;
  if (today.getMonth() + 1 <= m && today.getDate() < d) age -= 1;
  return Math.max(0, age);
}

function formatElapsed(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}

function patientLine(exam: ExamResponse | null): string {
  if (!exam) return "No exam";
  const p = exam.patient;
  const name = `${p.last_name || "Patient"}, ${p.first_name}`.replace(/^, /, "");
  return `${name}  ·  MRN: ${p.mrn || "—"}`;
}

type ViewerSlot = 1 | 2 | 3;
type ViewerSlotContent = ViewerTarget | string | null;

function isViewerTarget(value: ViewerSlotContent): value is ViewerTarget {
  return Boolean(value && typeof value === "object");
}

function autoloadSlot(viewer: number | undefined): ViewerSlot | "flex" | null {
  if (viewer === 1 || viewer === 2 || viewer === 3) return viewer;
  if (viewer === 4) return "flex";
  return null;
}

function viewerTargetFromResult(
  task: ScanTask,
  folder: string,
  label: string,
  result: ScanTask["results"][number],
): ViewerTarget {
  return {
    label,
    folder,
    filePath: result.file_path,
    resultType: result.type,
    resultName: result.name,
    patientName: `${task.patient.last_name}, ${task.patient.first_name}`,
    mrn: task.patient.mrn,
    protocolName: task.protocol_name,
    scanNumber: task.scan_number,
  };
}

function viewerTargetFromTask(task: ScanTask | null, folder: string, label: string): ViewerTarget | null {
  if (!task || !folder) return null;
  const result = task.results.find((item) => item.primary) ?? task.results[0];
  if (!result) return null;
  return viewerTargetFromResult(task, folder, label, result);
}

function ConsoleViewer({
  value,
  fallback,
  fullYTicks = false,
}: {
  value: ViewerSlotContent;
  fallback?: ReactNode;
  fullYTicks?: boolean;
}) {
  if (isViewerTarget(value)) return <ResultStage target={value} fullYTicks={fullYTicks} />;
  if (typeof value === "string" && value) return <p className="ic-muted">{value}</p>;
  return fallback ? <div className="m4-view-stage is-empty">{fallback}</div> : null;
}

function ScreenPane({
  slot,
  value,
  fallback,
  fullYTicks = false,
}: {
  slot: ViewerSlot;
  value: ViewerSlotContent;
  fallback?: ReactNode;
  fullYTicks?: boolean;
}) {
  const title = isViewerTarget(value) ? viewerSeriesLabel(value) : null;
  return (
    <article className="ic-screen">
      <div className="ic-viewer-stage" aria-label={title ? `Viewer ${slot}: ${title}` : `Viewer ${slot}`}>
        <ConsoleViewer value={value} fallback={fallback} fullYTicks={fullYTicks} />
      </div>
    </article>
  );
}

function formatSummaryValue(value: unknown, unit?: string): string {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number" && Number.isFinite(value)) {
    const text = Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
    return unit ? `${text} ${unit}` : text;
  }
  if (value == null || value === "") return "—";
  const text = String(value);
  return unit ? `${text} ${unit}` : text;
}

function clockLabel(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  return new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function elapsedLabel(start: string, end: string): string {
  const a = Date.parse(start);
  const b = Date.parse(end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return "";
  const sec = (b - a) / 1000;
  if (sec < 1) return `${Math.round(sec * 1000)} ms`;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s ? `${m} min ${s} s` : `${m} min`;
}

const GAMMA_1H_HZ_PER_T = 42.576e6;

function formatMtPerM(hzPerM: number): string {
  if (!Number.isFinite(hzPerM)) return "—";
  const mtPerM = (1000 * hzPerM) / GAMMA_1H_HZ_PER_T;
  const abs = Math.abs(mtPerM);
  const text = abs >= 100 ? mtPerM.toFixed(1) : abs >= 10 ? mtPerM.toFixed(2) : mtPerM.toFixed(3);
  return `${Number.parseFloat(text)} mT/m`;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hardwareRows(
  task: ScanTask | null,
  acq: AcqConfig | null,
  simulation: boolean,
): { label: string; text: string }[] {
  const adj = task?.adjustment;
  const other = task?.other ?? {};
  const larmor = adj?.rf.larmor_frequency || acq?.rf_parameters.larmor_frequency_MHz || 0;
  const rfMax = adj?.rf.rf_max_amplitude || acq?.rf_parameters.rf_maximum_amplitude_Hze || 0;
  const pi2 = adj?.rf.rf_pi2_fraction || acq?.rf_parameters.rf_pi2_fraction || 0;
  const gx = adj?.gradients.gx_max || acq?.gradients_parameters.gx_maximum || 0;
  const gy = adj?.gradients.gy_max || acq?.gradients_parameters.gy_maximum || 0;
  const gz = adj?.gradients.gz_max || acq?.gradients_parameters.gz_maximum || 0;
  const shimX = adj?.shim.shim_x ?? acq?.shim_parameters.shim_x ?? 0;
  const shimY = adj?.shim.shim_y ?? acq?.shim_parameters.shim_y ?? 0;
  const shimZ = adj?.shim.shim_z ?? acq?.shim_parameters.shim_z ?? 0;
  const sim = other.hardware_simulation === true || other.hardware_simulation === "True" || simulation;
  const board = asString(other.gradient_board) || acq?.marcos_parameters.gradient_board_type || "";
  const ip = asString(other.scanner_ip);
  const clock = asNumber(other.fpga_clock_MHz) ?? acq?.marcos_parameters.fpga_clock_frequency_MHz ?? 0;
  const rows: { label: string; text: string }[] = [];
  if (task?.system.model && task.system.model !== "unknown") {
    rows.push({ label: "Scanner", text: task.system.model });
  }
  rows.push({ label: "Mode", text: sim ? "Simulation" : "Hardware" });
  if (task?.exam.patient_position) {
    rows.push({ label: "Position", text: task.exam.patient_position });
  }
  if (!sim && ip) rows.push({ label: "Scanner IP", text: ip });
  if (larmor) rows.push({ label: "Larmor", text: `${formatSummaryValue(larmor)} MHz` });
  if (rfMax) rows.push({ label: "RF max", text: formatSummaryValue(rfMax) });
  if (pi2) rows.push({ label: "π/2 fraction", text: formatSummaryValue(pi2) });
  if (gx) rows.push({ label: "Gx", text: formatMtPerM(gx) });
  if (gy) rows.push({ label: "Gy", text: formatMtPerM(gy) });
  if (gz) rows.push({ label: "Gz", text: formatMtPerM(gz) });
  rows.push({ label: "Shim X", text: formatSummaryValue(shimX) });
  rows.push({ label: "Shim Y", text: formatSummaryValue(shimY) });
  rows.push({ label: "Shim Z", text: formatSummaryValue(shimZ) });
  if (board) rows.push({ label: "Gradient board", text: board });
  if (clock) rows.push({ label: "FPGA clock", text: `${formatSummaryValue(clock)} MHz` });
  return rows;
}

function SummaryTable({
  caption,
  rows,
}: {
  caption?: string;
  rows: { key: string; label: string; value: string }[];
}) {
  if (!rows.length) return null;
  return (
    <table className="ic-acq-table">
      {caption ? <caption>{caption}</caption> : null}
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            <th scope="row">{row.label}</th>
            <td>{row.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AcquisitionSummary({
  entry,
  task,
  schema,
  acq,
  simulation,
}: {
  entry: ScanQueueEntry;
  task: ScanTask | null;
  schema: SequenceInfo["parameter_schema"] | undefined;
  acq: AcqConfig | null;
  simulation: boolean;
}) {
  const finished = entry.state === "complete" || entry.state === "failure";
  if (!finished) return null;

  const journal = task?.journal;
  const params = task?.parameters ?? {};
  const props = schema?.properties ?? {};
  const paramKeys = [
    ...Object.keys(props).filter((key) => Object.prototype.hasOwnProperty.call(params, key)),
    ...Object.keys(params).filter((key) => !Object.prototype.hasOwnProperty.call(props, key)),
  ];
  const paramRows = paramKeys.flatMap((key) => {
    const value = params[key];
    if (value && typeof value === "object") return [];
    const prop = props[key];
    const tab = prop?.tab || "sequence";
    if (tab === "adjustments" || tab === "system") return [];
    return [
      {
        key,
        label: prop?.title || key,
        text: formatSummaryValue(value, prop?.unit),
      },
    ];
  });
  const hwRows = hardwareRows(task, acq, simulation);
  const acqFor = elapsedLabel(journal?.acquisition_start ?? "", journal?.acquisition_end ?? "");
  const reconFor = elapsedLabel(journal?.reconstruction_start ?? "", journal?.reconstruction_end ?? "");
  const totalFor = elapsedLabel(journal?.acquisition_start ?? "", journal?.reconstruction_end || journal?.acquisition_end || "");
  const acquired = clockLabel(journal?.acquisition_start ?? "");
  const failedAt = clockLabel(journal?.failed_at ?? "");
  const timingRows = [
    acquired ? { key: "acquired", label: "Acquired", value: acquired } : null,
    acqFor ? { key: "acquisition", label: "Acquisition", value: acqFor } : null,
    reconFor ? { key: "reconstruction", label: "Reconstruction", value: reconFor } : null,
    totalFor && totalFor !== acqFor ? { key: "total", label: "Total", value: totalFor } : null,
    failedAt ? { key: "failed-at", label: "Failed", value: failedAt } : null,
  ].filter((row): row is { key: string; label: string; value: string } => row !== null);
  const failed = entry.state === "failure";

  return (
    <aside className="ic-acq-summary" aria-label="Acquisition summary">
      <p className="ic-acq-summary-kicker">Summary</p>
      <h3 className="ic-acq-summary-title">{entry.protocol_name}</h3>
      <SummaryTable rows={timingRows} />
      <SummaryTable
        caption="Parameters"
        rows={paramRows.map((row) => ({ key: row.key, label: row.label, value: row.text }))}
      />
      <SummaryTable
        caption="Hardware"
        rows={hwRows.map((row) => ({ key: row.label, label: row.label, value: row.text }))}
      />
      <SummaryTable
        caption="Results"
        rows={(task?.results ?? []).map((result, i) => ({
          key: `${result.file_path}-${i}`,
          label: result.name || result.file_path,
          value: result.type,
        }))}
      />
      <p className={`ic-acq-summary-state${failed ? " is-bad" : " is-ok"}`}>
        {failed ? (journal?.fail_stage && journal.fail_stage !== "none" ? `Failed · ${journal.fail_stage}` : "Failed") : "Complete"}
      </p>
    </aside>
  );
}

function SeqFileField({
  name,
  prop,
  value,
  disabled,
  onChange,
}: {
  name: string;
  prop: ParameterProperty;
  value: unknown;
  disabled?: boolean;
  onChange: (key: string, value: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = String(value ?? "").trim();
  const empty = !selected;
  const label = selected && selected.toLowerCase() !== "latest" ? selected : empty ? "No file selected" : "latest";

  const onBrowse = async () => {
    if (disabled || busy) return;
    setError("");
    try {
      const file = await pickSeqFile();
      if (!file) return;
      setBusy(true);
      const uploaded = await uploadSeqFile(file);
      onChange(name, uploaded.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the sequence file");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ic-field-file">
      <div className="ic-field" title={prop.description || undefined}>
        <span>{prop.title || name}</span>
        <span className="ic-field-control">
          <span className={`ic-file-name${empty ? " is-empty" : ""}`}>{busy ? "Checking…" : label}</span>
          <button type="button" className="ic-file-browse" disabled={disabled || busy} onClick={() => void onBrowse()}>
            {busy ? "Loading…" : "Browse…"}
          </button>
        </span>
      </div>
      {error ? <p className="ic-file-error">{error}</p> : null}
    </div>
  );
}

function ParamField({
  name,
  prop,
  value,
  disabled,
  onChange,
}: {
  name: string;
  prop: ParameterProperty;
  value: unknown;
  disabled?: boolean;
  onChange: (key: string, value: unknown) => void;
}) {
  const label = prop.title || name;
  if (prop.widget === "file") {
    return <SeqFileField name={name} prop={prop} value={value} disabled={disabled} onChange={onChange} />;
  }
  if (prop.type === "boolean") {
    return (
      <label className="ic-check" title={prop.description || undefined}>
        <input
          type="checkbox"
          checked={Boolean(value)}
          disabled={disabled}
          onChange={(e) => onChange(name, e.target.checked)}
        />
        {label}
      </label>
    );
  }
  if (prop.enum?.length) {
    return (
      <label className="ic-field" title={prop.description || undefined}>
        <span>{label}</span>
        <span className="ic-field-control">
          <select
            value={String(value ?? "")}
            disabled={disabled}
            onChange={(e) => onChange(name, e.target.value)}
          >
            {prop.enum.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </span>
      </label>
    );
  }
  const numeric = prop.type === "integer" || prop.type === "number";
  return (
    <label className="ic-field" title={prop.description || undefined}>
      <span>{label}</span>
      <span className="ic-field-control">
        <input
          type={numeric ? "number" : "text"}
          value={value == null ? "" : String(value)}
          min={prop.minimum}
          max={prop.maximum}
          step={prop.step ?? (prop.type === "integer" ? 1 : undefined)}
          disabled={disabled}
          readOnly={disabled}
          onChange={(e) => {
            if (disabled) return;
            if (numeric) {
              const n = e.target.value === "" ? "" : Number(e.target.value);
              onChange(name, n);
            } else {
              onChange(name, e.target.value);
            }
          }}
        />
        {prop.unit ? <em>{prop.unit}</em> : null}
      </span>
    </label>
  );
}

export function ImagingConsole() {
  const [apiOk, setApiOk] = useState<boolean | null>(null);
  const [simulation, setSimulation] = useState(false);
  const [exam, setExam] = useState<ExamResponse | null>(null);
  const examId = exam?.exam.id;
  const examIdRef = useRef(examId);
  examIdRef.current = examId;
  const [registerOpen, setRegisterOpen] = useState(false);
  const [protocolsOpen, setProtocolsOpen] = useState(false);
  const [dialog, setDialog] = useState<
    "about" | "logs" | "config" | "status" | "study" | "shim" | "definition" | "flex" | null
  >(null);
  const [definitionJson, setDefinitionJson] = useState("");
  const [viewerCount, setViewerCount] = useState<1 | 2 | 3>(3);
  const [position, setPosition] = useState("HFS");
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; id: string; kind: "queue" | "results" } | null>(null);
  const ctxRef = useRef<HTMLDivElement | null>(null);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [ipc, setIpc] = useState<
    | { kind: "query"; id: string; source: "acq" | "recon"; request: string; inputType: "text" | "int" | "float"; min: number; max: number }
    | { kind: "alert"; id: string; source: "acq" | "recon"; message: string; alertType: "information" | "warning" | "critical" }
    | { kind: "plot"; id: string; source: "acq" | "recon" }
    | { kind: "dicom"; id: string; source: "acq" | "recon"; files: string[] }
    | null
  >(null);
  const [flexOpen, setFlexOpen] = useState(false);
  const [flexTarget, setFlexTarget] = useState<ViewerTarget | null>(null);
  const [viewerSlots, setViewerSlots] = useState<{ 1: ViewerSlotContent; 2: ViewerSlotContent; 3: ViewerSlotContent }>({
    1: null,
    2: null,
    3: null,
  });
  const autoloadedScans = useRef(new Set<string>());
  const [acqClock, setAcqClock] = useState<{ start: number; expected: number; disable: boolean } | null>(null);
  const [clockSec, setClockSec] = useState(0);
  const shimValues = useRef({ x: 0, y: 0, z: 0 });
  const [patient, setPatient] = useState<PatientInformation>(emptyPatient());
  const [acc, setAcc] = useState("");
  const [sequences, setSequences] = useState<SequenceInfo[]>([]);
  const [queue, setQueue] = useState<ScanQueueEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const scanRequest = useRef(0);
  const prevScanStates = useRef<Record<string, ScanQueueEntry["state"]>>({});
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [selectedTask, setSelectedTask] = useState<ScanTask | null>(null);
  const [acqConfig, setAcqConfig] = useState<AcqConfig | null>(null);
  const [tab, setTab] = useState<SeqTab>("sequence");
  const [status, setStatus] = useState("Connecting to MRI4ALL API…");
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [plotSeries, setPlotSeries] = useState<number[] | null>(null);
  const [imageHint, setImageHint] = useState("");

  const selected = queue.find((s) => s.id === selectedId) ?? null;
  const draftReady = selected !== null && selectedTask?.id === selected.id;
  const seqInfo = sequences.find((s) => s.id === selected?.sequence);
  const experimentActive = queue.some((s) => s.state === "acq" || s.state === "recon" || s.state === "scheduled_recon");
  const paramsLocked = Boolean(
    selected && selected.state !== "created" && selected.state !== "scheduled_acq",
  );
  const canStop =
    selected?.state === "acq" ||
    selected?.state === "scheduled_acq" ||
    selected?.state === "recon";

  const loadIntoViewer = useCallback((slot: ViewerSlot | "flex", payload: string | ViewerTarget) => {
    if (slot === "flex") {
      setFlexTarget(typeof payload === "string" ? null : payload);
      setFlexOpen(true);
    } else {
      setViewerSlots((prev) => ({ ...prev, [slot]: payload }));
    }
    setStatus(slot === "flex" ? "Loaded into Flex Viewer" : `Loaded into Viewer ${slot}`);
  }, []);

  const autoloadEntry = useCallback(
    async (entry: ScanQueueEntry) => {
      try {
        const detail = await fetchScan(entry.id);
        const task = detail.task;
        if (!task?.results.length || !detail.folder) return;
        const label = `${entry.scan_counter}:  ${entry.protocol_name}`;
        let loaded = false;
        for (const result of task.results) {
          const slot = autoloadSlot(result.autoload_viewer);
          if (!slot) continue;
          loadIntoViewer(slot, viewerTargetFromResult(task, detail.folder, label, result));
          loaded = true;
        }
        if (!loaded) {
          const target = viewerTargetFromTask(task, detail.folder, label);
          if (target) loadIntoViewer(1, target);
        }
      } catch {
        /* keep the last successful view */
      }
    },
    [loadIntoViewer],
  );

  const refreshQueue = useCallback(async () => {
    try {
      const next = await fetchScans();
      setQueue(next);
      const sid = selectedIdRef.current;
      const selectedScan = sid ? next.find((s) => s.id === sid) : undefined;
      if (selectedScan?.state === "failure" && prevScanStates.current[selectedScan.id] !== "failure") {
        setAcqClock(null);
        const svc = await fetchServices().catch(() => null);
        setStatus(svc?.last_error || "Acquisition failed");
      }
      const prev = prevScanStates.current;
      for (const entry of next) {
        if (entry.state !== "complete" || !entry.has_results) continue;
        if (autoloadedScans.current.has(entry.id)) continue;
        if (prev[entry.id] && prev[entry.id] !== "complete") {
          autoloadedScans.current.add(entry.id);
          void autoloadEntry(entry);
        }
      }
      const map: Record<string, ScanQueueEntry["state"]> = {};
      for (const entry of next) map[entry.id] = entry.state;
      prevScanStates.current = map;
    } catch {
      /* idle */
    }
  }, [autoloadEntry]);

  const applyStudioHandoff = useCallback(async (handoff: AcquisitionHandoff) => {
    setBusy(true);
    setProblems([]);
    setRegisterOpen(false);
    try {
      const applied = await applyAcquisitionHandoff(handoff);
      setExam(applied.exam);
      setPatient(applied.exam.patient);
      setAcc(applied.exam.exam.acc);
      setPosition(applied.exam.exam.patient_position || "HFS");
      await refreshQueue();
      setSelectedId(applied.entry.id);
      setDraft(applied.parameters);
      const detail = await fetchScan(applied.entry.id);
      setSelectedTask(detail.task);
      if (detail.entry.state === "created" || detail.entry.state === "scheduled_acq") {
        await editScan(applied.entry.id);
        await refreshQueue();
      }
      setStatus(`Loaded ${handoff.protocol_name} from Acquisition`);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not load simulation parameters";
      setProblems([message]);
      setStatus(message);
    } finally {
      setBusy(false);
    }
  }, [refreshQueue]);

  const loadExam = useCallback(async () => {
    try {
      const health = await fetchMriHealth();
      setApiOk(true);
      setSimulation(health.hardware_simulation);
      const current = await fetchCurrentExam();
      setExam(current);
      const seqs = await fetchSequences(true);
      setSequences(seqs);
      const extras: string[] = [];
      if (health.sequence_registry === false) extras.push("using fallback sequence catalog");
      if (health.pipeline === false) extras.push("acquisition pipeline is not running");
      const suffix = extras.length ? ` · ${extras.join("; ")}` : "";
      if (current) {
        await refreshQueue();
        setPatient(current.patient);
        setAcc(current.exam.acc);
        setPosition(current.exam.patient_position || "HFS");
        setStatus(
          (health.hardware_simulation ? "Scanner ready (simulation)" : "Scanner ready") + suffix,
        );
        setRegisterOpen(false);
      } else {
        setQueue([]);
        setStatus(
          extras.length
            ? `Register a patient to start an exam · ${extras.join("; ")}`
            : "Register a patient to start an exam",
        );
        setRegisterOpen(true);
      }
    } catch (err) {
      setApiOk(false);
      setStatus(err instanceof Error ? err.message : "MRI4ALL API unreachable on :8002");
    }
  }, [refreshQueue]);

  useEffect(() => {
    let cancel = false;
    void loadExam().then(() => {
      if (cancel) return;
      const pending = takeAcquisitionHandoff();
      if (pending) void applyStudioHandoff(pending);
    });
    const off = subscribeAcquisitionHandoff((handoff) => {
      takeAcquisitionHandoff();
      void applyStudioHandoff(handoff);
    });
    return () => {
      cancel = true;
      off();
    };
  }, [loadExam, applyStudioHandoff]);

  useEffect(() => {
    if (!exam) return;
    const t = window.setInterval(() => void refreshQueue(), 1500);
    return () => window.clearInterval(t);
  }, [exam, refreshQueue]);

  useEffect(() => {
    if (!examId) {
      setViewerSlots({ 1: null, 2: null, 3: null });
      setFlexTarget(null);
      autoloadedScans.current.clear();
      return;
    }
    let cancelled = false;
    void fetchScans().then((scans) => {
      const latest = scans.filter((s) => s.state === "complete" && s.has_results).at(-1);
      if (!latest || cancelled) return;
      autoloadedScans.current.add(latest.id);
      void autoloadEntry(latest);
    });
    return () => {
      cancelled = true;
    };
  }, [examId, autoloadEntry]);

  useEffect(() => {
    return connectMriEvents((ev: MriEvent) => {
      const kind = ev.value?.type;
      const source: "acq" | "recon" = ev.source === "recon" ? "recon" : "acq";
      const eventId = ev.id ?? "";
      if (kind === "set_status" && ev.value?.message) setStatus(ev.value.message);
      if (kind === "user_alert" && ev.value?.message) {
        setIpc({
          kind: "alert",
          id: eventId,
          source,
          message: ev.value.message,
          alertType: ev.value.alert_type ?? "information",
        });
      }
      if (kind === "user_query") {
        setIpc({
          kind: "query",
          id: eventId,
          source,
          request: ev.value?.request || "Value",
          inputType: ev.value?.input_type ?? "text",
          min: ev.value?.in_min ?? 0,
          max: ev.value?.in_max ?? 1000,
        });
      }
      if (kind === "shim") {
        const msg = ev.value?.message;
        if (msg === "start") {
          setDialog("shim");
          if (eventId) void respondEvent(eventId, null, source);
        } else if (msg === "get") {
          if (eventId) {
            void respondEvent(
              eventId,
              { values: { ...shimValues.current }, complete: true },
              source,
            );
          }
        }
      }
      if (kind === "show_plot") {
        const plot = ev.value?.plot as { data?: number[] | number[][] } | undefined;
        const data = plot?.data;
        if (Array.isArray(data) && data.length && typeof data[0] === "number") {
          setPlotSeries(data as number[]);
        } else if (Array.isArray(data) && Array.isArray(data[0])) {
          setPlotSeries(data[0] as number[]);
        }
        setIpc({ kind: "plot", id: eventId, source });
      }
      if (kind === "show_dicom" && ev.value?.dicom_files?.length) {
        const files = ev.value.dicom_files;
        setImageHint(`${files.length} DICOM series ready`);
        setIpc({ kind: "dicom", id: eventId, source, files });
      }
      if (kind === "acq_data") {
        const start = ev.value?.start_time ? Date.parse(ev.value.start_time) : Date.now();
        setAcqClock({
          start: Number.isFinite(start) ? start : Date.now(),
          expected: ev.value?.expected_duration_sec ?? 0,
          disable: Boolean(ev.value?.disable_statustimer),
        });
      }
      void refreshQueue();
    });
  }, [refreshQueue]);

  useEffect(() => {
    if (!acqClock || acqClock.disable) {
      setClockSec(0);
      return;
    }
    const tick = () => {
      const sec = Math.max(0, (Date.now() - acqClock.start) / 1000);
      setClockSec(sec);
      if (acqClock.expected <= 0) {
        setStatus(`Running scan...  (${formatElapsed(Math.floor(sec))})`);
      } else {
        const remain = Math.max(0, acqClock.expected - Math.floor(sec));
        setStatus(`Running scan...  remaining ${formatElapsed(remain)}`);
      }
    };
    tick();
    const t = window.setInterval(tick, 200);
    return () => window.clearInterval(t);
  }, [acqClock]);

  useEffect(() => {
    if (!experimentActive) setAcqClock(null);
  }, [experimentActive]);

  useEffect(() => {
    if (!selectedId || (selected?.state !== "complete" && selected?.state !== "failure")) return;
    let cancelled = false;
    void fetchScan(selectedId)
      .then((detail) => {
        if (!cancelled) setSelectedTask(detail.task);
      })
      .catch(() => undefined);
    void fetchAcqConfig()
      .then((cfg) => {
        if (!cancelled) setAcqConfig(cfg);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selectedId, selected?.state]);

  const onEndExam = useCallback(async () => {
    if (!exam) return;
    if (!window.confirm("End the active exam?")) return;
    try {
      await endExam();
      setExam(null);
      setQueue([]);
      setSelectedId(null);
      setSelectedTask(null);
      setViewerSlots({ 1: null, 2: null, 3: null });
      setFlexOpen(false);
      setFlexTarget(null);
      setAddMenuOpen(false);
      setRegisterOpen(true);
      setStatus("Exam closed");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Failed to close exam");
    }
  }, [exam]);

  useEffect(() => {
    const onMenu = (e: Event) => {
      const item = (e as CustomEvent<ImagingMenuAction>).detail;
      if (item === "register") {
        if (exam) {
          setPatient(exam.patient);
          setAcc(exam.exam.acc);
          setPosition(exam.exam.patient_position || "HFS");
        }
        setRegisterOpen(true);
      }
      if (item === "protocols") setProtocolsOpen(true);
      if (item === "study") setDialog("study");
      if (item === "flex") setFlexOpen(true);
      if (item === "about") setDialog("about");
      if (item === "logs") setDialog("logs");
      if (item === "config") setDialog("config");
      if (item === "status") setDialog("status");
      if (item === "layout-1") setViewerCount(1);
      if (item === "layout-2") setViewerCount(2);
      if (item === "layout-3") setViewerCount(3);
      if (item === "debug-refresh") void refreshQueue();
      if (item === "close-exam") void onEndExam();
      if (item === "shutdown") {
        if (!window.confirm("Shut down Adelpha?")) return;
        if (window.adelphaApp?.quit) window.adelphaApp.quit();
        else window.close();
      }
    };
    window.addEventListener("adelpha:imaging-menu", onMenu);
    return () => window.removeEventListener("adelpha:imaging-menu", onMenu);
  }, [exam, onEndExam, refreshQueue]);

  useEffect(() => {
    if (!addMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (addMenuRef.current?.contains(e.target as Node)) return;
      setAddMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAddMenuOpen(false);
    };
    const timer = window.setTimeout(() => {
      document.addEventListener("pointerdown", onPointerDown, true);
      document.addEventListener("keydown", onKey);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [addMenuOpen]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (ctxRef.current?.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    const timer = window.setTimeout(() => {
      document.addEventListener("pointerdown", onPointerDown, true);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [ctxMenu]);

  useLayoutEffect(() => {
    if (!ctxMenu) return;
    const el = ctxRef.current;
    if (!el) return;
    const pad = 8;
    const root = el.closest(".imaging-console");
    const bounds = root?.getBoundingClientRect() ?? {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
    };
    const maxX = Math.max(bounds.left + pad, bounds.right - el.offsetWidth - pad);
    const maxY = Math.max(bounds.top + pad, bounds.bottom - el.offsetHeight - pad);
    const x = Math.min(Math.max(bounds.left + pad, ctxMenu.x), maxX);
    const y = Math.min(Math.max(bounds.top + pad, ctxMenu.y), maxY);
    if (x === ctxMenu.x && y === ctxMenu.y) return;
    setCtxMenu({ ...ctxMenu, x, y });
  }, [ctxMenu]);

  const openScan = async (id: string, markEditing = true) => {
    const request = ++scanRequest.current;
    selectedIdRef.current = id;
    setSelectedId(id);
    setSelectedTask(null);
    setDraft({});
    setProblems([]);
    try {
      const detail = await fetchScan(id);
      if (scanRequest.current !== request || selectedIdRef.current !== id) return;
      if (!detail.task) throw new Error("Scan parameters could not be loaded. Select the scan to retry.");
      if (markEditing && (detail.entry.state === "created" || detail.entry.state === "scheduled_acq")) {
        await editScan(id);
        await refreshQueue();
      }
      if (scanRequest.current !== request || selectedIdRef.current !== id) return;
      setDraft({ ...detail.task.parameters });
      setSelectedTask(detail.task);
    } catch (err) {
      if (scanRequest.current === request && selectedIdRef.current === id) {
        setStatus(err instanceof Error ? err.message : "Failed to open scan");
      }
    }
  };

  const onRegister = async () => {
    if (!patient.last_name || !patient.first_name || !patient.mrn) {
      setProblems(["Name and MRN are required"]);
      return;
    }
    if (exam && !window.confirm("Start a new exam? The current exam queue will be cleared.")) return;
    setBusy(true);
    setProblems([]);
    try {
      const started = await startExam({
        patient: { ...patient, age: ageFromDob(patient.birth_date) },
        acc,
        patient_position: position,
      });
      setExam(started);
      setRegisterOpen(false);
      setQueue([]);
      setSelectedId(null);
      setSelectedTask(null);
      setViewerSlots({ 1: null, 2: null, 3: null });
      setFlexOpen(false);
      setFlexTarget(null);
      setStatus("Scanner ready");
    } catch (err) {
      setProblems([err instanceof Error ? err.message : "Failed to start exam"]);
    } finally {
      setBusy(false);
    }
  };

  const onAddSequence = async (seqId: string, fromBrowser = false) => {
    setBusy(true);
    try {
      const entry = await createScan(seqId);
      setProtocolsOpen(false);
      setAddMenuOpen(false);
      await refreshQueue();
      await openScan(entry.id);
    } catch (err) {
      if (fromBrowser) throw err;
      setStatus(err instanceof Error ? err.message : "Failed to insert sequence");
    } finally {
      setBusy(false);
    }
  };

  const onInsertProtocol = async (entries: ScanQueueEntry[], protocol: SavedProtocol) => {
    if (examIdRef.current !== examId) return;
    setProtocolsOpen(false);
    setBusy(true);
    try {
      setStatus(`Inserted ${protocol.name} into the exam queue`);
      await refreshQueue();
      const first = entries[0];
      if (first && examIdRef.current === examId) await openScan(first.id, false);
    } finally {
      setBusy(false);
    }
  };

  const onPlay = async () => {
    if (!selectedId || !draftReady || paramsLocked) return;
    setBusy(true);
    setProblems([]);
    try {
      await patchScan(selectedId, { parameters: draft });
      await prepareScan(selectedId);
      await refreshQueue();
      setStatus("Sequence started");
    } catch (err) {
      setProblems([err instanceof Error ? err.message : "Could not start sequence"]);
    } finally {
      setBusy(false);
    }
  };

  const onStop = async () => {
    if (!selectedId) return;
    if (!selectedId || !canStop) return;
    try {
      await stopScan(selectedId);
      await refreshQueue();
      setStatus("Sequence stopped");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Stop failed");
    }
  };

  const fillPhantom = () => {
    const n = String(Math.floor(Math.random() * 9999));
    const uid = crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
    setPatient({
      first_name: n,
      last_name: "Phantom",
      mrn: uid,
      birth_date: "20231016",
      gender: "O",
      weight_kg: 20,
      height_cm: 100,
      age: 2,
    });
    setAcc(crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase());
    setPosition("HFS");
    setProblems([]);
  };

  const replyIpc = (response: unknown, error = false) => {
    if (!ipc) return;
    if (ipc.id) void respondEvent(ipc.id, response, ipc.source, error);
    setIpc(null);
  };

  const showQueueInViewer = (slot: ViewerSlot | "flex", id: string) => {
    setCtxMenu(null);
    const entry = queue.find((q) => q.id === id);
    if (!entry) return;
    const label = `${entry.scan_counter}. ${entry.protocol_name}`;
    void fetchScan(entry.id)
      .then((detail) => {
        const target = viewerTargetFromTask(detail.task, detail.folder, `${entry.scan_counter}:  ${entry.protocol_name}`);
        loadIntoViewer(slot, target ?? label);
      })
      .catch(() => loadIntoViewer(slot, label));
  };

  const onDuplicate = async (id: string) => {
    try {
      const entry = await duplicateScan(id);
      await refreshQueue();
      await openScan(entry.id);
      setStatus(`Duplicated as ${entry.scan_counter}. ${entry.protocol_name}`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Duplicate failed");
    }
  };

  const submitRename = async () => {
    if (!renameTarget) return;
    const name = renameTarget.name.trim();
    if (!name) return;
    try {
      await patchScan(renameTarget.id, { protocol_name: name });
      await refreshQueue();
      setStatus(`Renamed to ${name}`);
      setRenameTarget(null);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Rename failed");
    }
  };

  const submitDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteScan(deleteTarget.id);
      if (selectedId === deleteTarget.id) {
        setSelectedId(null);
        setDraft({});
        setSelectedTask(null);
      }
      await refreshQueue();
      setStatus("Scan deleted");
      setDeleteTarget(null);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Delete failed");
    }
  };

  const onShowDefinition = async (id: string) => {
    try {
      const detail = await fetchScan(id);
      setDefinitionJson(JSON.stringify(detail.task ?? detail.entry, null, 2));
      setDialog("definition");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Unable to load definition");
    }
  };

  const onShowPsd = async (id: string) => {
    const entry = queue.find((q) => q.id === id);
    if (!entry) return;
    setBusy(true);
    setStatus("Building pulse sequence diagram…");
    try {
      const psd = await createScanPsd(id, id === selectedId ? draft : undefined);
      const detail = await fetchScan(id);
      const task = detail.task;
      loadIntoViewer("flex", {
        label: `${entry.scan_counter}. ${entry.protocol_name}`,
        folder: psd.folder,
        filePath: psd.file_path,
        resultType: psd.result_type,
        resultName: psd.result_name,
        patientName: task ? `${task.patient.last_name}, ${task.patient.first_name}` : "",
        mrn: task?.patient.mrn ?? "",
        protocolName: entry.protocol_name,
        scanNumber: entry.scan_counter,
      });
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Unable to show PSD");
    } finally {
      setBusy(false);
    }
  };

  const schemaFields = useMemo(() => {
    const props = seqInfo?.parameter_schema?.properties ?? {};
    const entries = Object.entries(props);
    const forTab = entries.filter(([, p]) => (p.tab || "sequence") === tab);
    return forTab.length ? forTab : tab === "sequence" ? entries : [];
  }, [seqInfo, tab]);

  const acquiring = queue.some((s) => s.state === "acq");
  const reconstructing = queue.some((s) => s.state === "recon" || s.state === "scheduled_recon");
  const progressMode: "idle" | "determinate" | "indeterminate" =
    acquiring && acqClock && acqClock.expected > 0 && !acqClock.disable
      ? "determinate"
      : acquiring || reconstructing
        ? "indeterminate"
        : "idle";
  const progressPct =
    progressMode === "determinate" && acqClock
      ? Math.min(100, (clockSec / Math.max(acqClock.expected, 1e-6)) * 100)
      : 0;

  return (
    <section className="imaging-console" aria-label="Imaging Console">
      {registerOpen ? (
        <div className="ic-register" role="dialog" aria-labelledby="ic-register-title">
          <div className="ic-register-card">
            <header>
              <h2 id="ic-register-title">Patient Registration</h2>
              <button type="button" aria-label="Close" onClick={() => setRegisterOpen(false)}>
                <X size={16} />
              </button>
            </header>
            <RegistrationForm
              apiOk={apiOk}
              busy={busy}
              patient={patient}
              acc={acc}
              position={position}
              problems={problems}
              onPatient={setPatient}
              onAcc={setAcc}
              onPosition={setPosition}
              onPhantom={fillPhantom}
              onSubmit={() => void onRegister()}
              onCancel={() => setRegisterOpen(false)}
            />
          </div>
        </div>
      ) : null}

      {protocolsOpen ? (
        <ProtocolBrowser
          sequences={sequences}
          examId={examId}
          scan={selected && (paramsLocked || draftReady)
            ? { id: selected.id, name: selected.protocol_name, parameters: paramsLocked ? undefined : draft }
            : null}
          busy={busy}
          onClose={() => setProtocolsOpen(false)}
          onAddSequence={(id) => onAddSequence(id, true)}
          onInsert={onInsertProtocol}
        />
      ) : null}

      {dialog === "about" ? <AboutDialog onClose={() => setDialog(null)} /> : null}
      {dialog === "logs" ? <LogDialog onClose={() => setDialog(null)} /> : null}
      {dialog === "config" ? <ConfigDialog onClose={() => setDialog(null)} /> : null}
      {dialog === "status" ? <StatusDialog onClose={() => setDialog(null)} /> : null}
      {dialog === "study" ? (
        <StudyDialog
          onClose={() => setDialog(null)}
          onLoad={(target, slot) => {
            loadIntoViewer(slot, target);
          }}
        />
      ) : null}
      {dialog === "definition" ? <DefinitionDialog json={definitionJson} onClose={() => setDialog(null)} /> : null}
      {dialog === "shim" ? (
        <ShimDialog
          onClose={() => setDialog(null)}
          onChange={(values) => {
            shimValues.current = values;
          }}
          onApply={(values) => {
            shimValues.current = values;
            setDialog(null);
          }}
        />
      ) : null}
      {flexOpen ? <FlexDialog onClose={() => setFlexOpen(false)} target={flexTarget} /> : null}

      {ipc?.kind === "query" ? (
        <QueryDialog
          request={ipc.request}
          inputType={ipc.inputType}
          min={ipc.min}
          max={ipc.max}
          onSubmit={(value) => replyIpc(value)}
          onClose={() => replyIpc(null, true)}
        />
      ) : null}
      {ipc?.kind === "alert" ? (
        <AlertDialog
          title={ipc.alertType}
          message={ipc.message}
          onAck={() => replyIpc(true)}
        />
      ) : null}
      {ipc?.kind === "plot" ? (
        <Overlay title="Plot" onClose={() => replyIpc(1)} wide>
          <div className="ic-viewer-stage" style={{ minHeight: 280 }}>
            {plotSeries ? <Sparkline data={plotSeries} /> : <p className="ic-muted">No plot data</p>}
          </div>
          <div className="ic-register-actions">
            <button type="button" className="settings-btn settings-btn-accent" onClick={() => replyIpc(1)}>
              Continue
            </button>
          </div>
        </Overlay>
      ) : null}
      {ipc?.kind === "dicom" ? (
        <Overlay title="DICOM" onClose={() => replyIpc(1)} wide>
          <p className="ic-register-sub">{ipc.files.length} file(s)</p>
          <pre className="ic-log">{ipc.files.join("\n")}</pre>
          <div className="ic-register-actions">
            <button type="button" className="settings-btn settings-btn-accent" onClick={() => replyIpc(1)}>
              Continue
            </button>
          </div>
        </Overlay>
      ) : null}

      {ctxMenu ? (
        <div
          ref={ctxRef}
          className="ic-ctx"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          role="menu"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {ctxMenu.kind === "results" ? (
            <>
              <button type="button" onClick={() => showQueueInViewer(1, ctxMenu.id)}>
                Show in Viewer 1
              </button>
              <button type="button" onClick={() => showQueueInViewer(2, ctxMenu.id)}>
                Show in Viewer 2
              </button>
              <button type="button" onClick={() => showQueueInViewer(3, ctxMenu.id)}>
                Show in Viewer 3
              </button>
              <button type="button" onClick={() => showQueueInViewer("flex", ctxMenu.id)}>
                Show in Flex Viewer
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  const id = ctxMenu.id;
                  setCtxMenu(null);
                  void onDuplicate(id);
                }}
              >
                Duplicate
              </button>
              <button
                type="button"
                onClick={() => {
                  const entry = queue.find((q) => q.id === ctxMenu.id);
                  setCtxMenu(null);
                  if (!entry) return;
                  if (entry.state !== "created" && entry.state !== "scheduled_acq") {
                    setStatus("Can only rename scans that have not started");
                    return;
                  }
                  setRenameTarget({ id: entry.id, name: entry.protocol_name });
                }}
              >
                Rename…
              </button>
              <button
                type="button"
                onClick={() => {
                  const entry = queue.find((q) => q.id === ctxMenu.id);
                  setCtxMenu(null);
                  if (!entry) return;
                  if (entry.state !== "created" && entry.state !== "scheduled_acq") {
                    setStatus("Only unacquired scans can be deleted");
                    return;
                  }
                  setDeleteTarget({ id: entry.id, name: `${entry.scan_counter}. ${entry.protocol_name}` });
                }}
              >
                Delete
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = ctxMenu.id;
                  setCtxMenu(null);
                  void onShowDefinition(id);
                }}
              >
                Show definition…
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = ctxMenu.id;
                  setCtxMenu(null);
                  void onShowPsd(id);
                }}
              >
                PSD (Pulse Sequence Diagram)
              </button>
            </>
          )}
        </div>
      ) : null}

      {renameTarget ? (
        <Overlay title="Protocol Name" onClose={() => setRenameTarget(null)}>
          <label className="ic-field">
            <span>Enter protocol name</span>
            <input
              value={renameTarget.name}
              autoFocus
              onChange={(e) => setRenameTarget({ ...renameTarget, name: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submitRename();
              }}
            />
          </label>
          <div className="ic-register-actions">
            <button type="button" className="settings-btn" onClick={() => setRenameTarget(null)}>
              Cancel
            </button>
            <button type="button" className="settings-btn settings-btn-accent" onClick={() => void submitRename()} disabled={!renameTarget.name.trim()}>
              Rename
            </button>
          </div>
        </Overlay>
      ) : null}

      {deleteTarget ? (
        <Overlay title="Delete scan" onClose={() => setDeleteTarget(null)}>
          <p className="ic-register-sub">Delete {deleteTarget.name} from the queue? This cannot be undone.</p>
          <div className="ic-register-actions">
            <button type="button" className="settings-btn" onClick={() => setDeleteTarget(null)}>
              Cancel
            </button>
            <button type="button" className="settings-btn settings-btn-accent" onClick={() => void submitDelete()}>
              Delete
            </button>
          </div>
        </Overlay>
      ) : null}

      <div className={`ic-screens is-${viewerCount}`}>
        <ScreenPane
          slot={1}
          value={viewerSlots[1]}
          fallback={imageHint ? <p className="ic-muted">{imageHint}</p> : null}
          fullYTicks={viewerCount === 1}
        />
        <ScreenPane
          slot={2}
          value={viewerSlots[2]}
          fallback={plotSeries ? <Sparkline data={plotSeries} /> : null}
          fullYTicks={viewerCount === 1}
        />
        <ScreenPane slot={3} value={viewerSlots[3]} fullYTicks={viewerCount === 1} />
      </div>

      <div className="ic-lower">
        <aside className="ic-seq-list" aria-label="Sequence list">
          <ul>
            {queue.map((s) => {
              const isSelected = s.id === selectedId;
              return (
                <li key={s.id}>
                  <div
                    className={`ic-seq-item is-${s.state}${isSelected ? " is-selected" : ""}`}
                    title={s.description ? `${s.description}\nClass = ${s.sequence}` : `Class = ${s.sequence}`}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setCtxMenu({ x: e.clientX, y: e.clientY, id: s.id, kind: "queue" });
                    }}
                  >
                    <button type="button" className="ic-seq-main" onClick={() => void openScan(s.id)}>
                      <span className="ic-seq-name">
                        {s.scan_counter}. {s.protocol_name}
                      </span>
                    </button>
                    <span className="ic-seq-icons">
                      {s.has_results ? (
                        <button
                          type="button"
                          className="ic-seq-icon-btn"
                          title="Show in viewer"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCtxMenu({ x: e.clientX, y: e.clientY, id: s.id, kind: "results" });
                          }}
                        >
                          <ImageIcon size={14} strokeWidth={1.75} aria-hidden />
                        </button>
                      ) : null}
                      {s.state === "created" || isSelected ? <Wrench size={14} strokeWidth={1.75} aria-hidden /> : null}
                      {s.state === "acq" || s.state === "recon" ? <Loader size={14} strokeWidth={1.75} className="ic-spin" aria-hidden /> : null}
                      {s.state === "complete" ? <Check size={14} strokeWidth={2} aria-hidden /> : null}
                      {s.state === "failure" ? <Zap size={14} strokeWidth={1.75} aria-hidden /> : null}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="ic-seq-add" ref={addMenuRef}>
            {addMenuOpen ? (
              <div className="ic-seq-add-menu" role="menu" aria-label="Insert sequence">
                {[...sequences]
                  .filter((s) => !s.adjustment)
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((s) => (
                    <button key={s.id} type="button" role="menuitem" disabled={busy} onClick={() => void onAddSequence(s.id)}>
                      {s.name}
                    </button>
                  ))}
                {sequences.some((s) => s.adjustment) ? (
                  <>
                    <div className="ic-seq-add-sep">Adjustments</div>
                    {[...sequences]
                      .filter((s) => s.adjustment)
                      .sort((a, b) => a.name.localeCompare(b.name))
                      .map((s) => (
                        <button key={s.id} type="button" role="menuitem" disabled={busy} onClick={() => void onAddSequence(s.id)}>
                          {s.name}
                        </button>
                      ))}
                  </>
                ) : null}
                {!sequences.length ? <p className="ic-muted">No sequences loaded</p> : null}
              </div>
            ) : null}
            <div className="ic-seq-footer">
              <button
                type="button"
                className={`ic-seq-tool${addMenuOpen ? " is-active" : ""}`}
                aria-label="Insert sequence"
                title={exam ? "Insert new sequence" : "Start an exam to insert a sequence"}
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                disabled={!exam || busy}
                onClick={() => setAddMenuOpen((open) => !open)}
              >
                <PlusSquare size={18} strokeWidth={1.6} />
              </button>
              <div className="ic-seq-footer-edit">
                <button
                  type="button"
                  className="ic-seq-tool"
                  aria-label="Run sequence"
                  title={paramsLocked ? "This scan cannot be started" : "Run sequence"}
                  onClick={() => void onPlay()}
                  disabled={!draftReady || busy || paramsLocked}
                >
                  <Play size={15} strokeWidth={0} fill="currentColor" />
                </button>
                <button
                  type="button"
                  className="ic-seq-tool"
                  aria-label="Stop sequence"
                  title={canStop ? "Stop sequence" : "No running sequence"}
                  onClick={() => void onStop()}
                  disabled={!selectedId || busy || !canStop}
                >
                  <Square size={12} strokeWidth={0} fill="currentColor" />
                </button>
              </div>
            </div>
          </div>
        </aside>

        <div className="ic-config">
          <div className="ic-config-meta">
            <span>{patientLine(exam)}</span>
            <span className="ic-config-meta-center">
              {selected ? `${selected.state.replace(/_/g, " ")}` : "—"}
              {simulation ? "  ·  simulation" : ""}
            </span>
            <span className="ic-config-meta-right">
              {selected ? `${selected.scan_counter}. ${selected.protocol_name}` : "No sequence selected"}
            </span>
          </div>

          <div className="ic-tabs" role="tablist" aria-label="Sequence parameters">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={`ic-tab${tab === t.id ? " is-active" : ""}`}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className={`ic-config-body${selected && (selected.state === "complete" || selected.state === "failure") ? " has-summary" : ""}`}>
            <div className={`ic-tab-panel${paramsLocked ? " is-readonly" : ""}`} role="tabpanel">
              {selected && schemaFields.length ? (
                <>
                  <div className="ic-form-grid">
                    <div className="ic-form-col">
                      {schemaFields
                        .filter((_, i) => i % 2 === 0)
                        .map(([key, prop]) => (
                          <ParamField
                            key={key}
                            name={key}
                            prop={prop}
                            value={draft[key] ?? prop.default}
                            disabled={paramsLocked || !draftReady}
                            onChange={(k, v) => setDraft((prev) => ({ ...prev, [k]: v }))}
                          />
                        ))}
                    </div>
                    <div className="ic-form-col">
                      {schemaFields
                        .filter((_, i) => i % 2 === 1)
                        .map(([key, prop]) => (
                          <ParamField
                            key={key}
                            name={key}
                            prop={prop}
                            value={draft[key] ?? prop.default}
                            disabled={paramsLocked || !draftReady}
                            onChange={(k, v) => setDraft((prev) => ({ ...prev, [k]: v }))}
                          />
                        ))}
                    </div>
                  </div>
                  {problems.length ? <p className="ic-tab-placeholder">{problems.join(" ")}</p> : null}
                </>
              ) : exam ? null : (
                <p className="ic-tab-placeholder">Start an exam to build a sequence queue.</p>
              )}
            </div>
            {selected && (selected.state === "complete" || selected.state === "failure") ? (
              <AcquisitionSummary
                entry={selected}
                task={selectedTask?.id === selected.id ? selectedTask : null}
                schema={seqInfo?.parameter_schema}
                acq={acqConfig}
                simulation={simulation}
              />
            ) : null}
          </div>
        </div>

        <aside className="ic-rail" aria-label="Console tools">
          <button type="button" title="Scanner" aria-label="Scanner" onClick={() => void pingDevice().then((p) => setStatus(formatDevicePingStatus(p)))}>
            <Atom size={22} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            title="Study Viewer"
            aria-label="Study Viewer"
            className={dialog === "study" ? "is-active" : undefined}
            onClick={() => setDialog((d) => (d === "study" ? null : "study"))}
          >
            <ImageIcon size={20} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            title="Protocols"
            aria-label="Protocols"
            className={protocolsOpen ? "is-active" : undefined}
            onClick={() => setProtocolsOpen((v) => !v)}
          >
            <List size={20} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            title="Flex Viewer"
            aria-label="Flex Viewer"
            className={flexOpen ? "is-active" : undefined}
            onClick={() => setFlexOpen((v) => !v)}
          >
            <Maximize2 size={20} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            title={`Layout: ${viewerCount} viewer${viewerCount === 1 ? "" : "s"}`}
            aria-label="Layout"
            onClick={() => setViewerCount((n) => (n === 3 ? 2 : n === 2 ? 1 : 3))}
          >
            <LayoutGrid size={20} strokeWidth={1.5} />
          </button>
          <div className="ic-rail-spacer" />
          <button type="button" title="End exam" aria-label="End exam" onClick={() => void onEndExam()}>
            <LogOut size={20} strokeWidth={1.5} />
          </button>
        </aside>
      </div>

      <footer className={`ic-status${progressMode === "idle" ? "" : " is-working"}`}>
        <span className="ic-status-msg">{status}</span>
        {progressMode !== "idle" ? <ScanProgressBar mode={progressMode} percent={progressPct} /> : null}
        {progressMode !== "idle" ? <span className="ic-status-end" /> : null}
      </footer>
    </section>
  );
}

function ScanProgressBar({
  mode,
  percent,
}: {
  mode: "determinate" | "indeterminate";
  percent: number;
}) {
  const pct = Math.max(0, Math.min(100, percent));
  const label = mode === "determinate" ? `${Math.round(pct)}%` : "";
  return (
    <div
      className={`ic-scan-progress is-${mode}`}
      role="progressbar"
      aria-label="Scan progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={mode === "determinate" ? Math.round(pct) : undefined}
      aria-valuetext={mode === "indeterminate" ? "In progress" : `${Math.round(pct)} percent`}
    >
      <div className="ic-scan-progress-track">
        <div
          className="ic-scan-progress-fill"
          style={mode === "determinate" ? { width: `${pct}%` } : undefined}
        />
      </div>
      <span className="ic-scan-progress-label">{label || "\u00a0"}</span>
    </div>
  );
}

function Sparkline({ data }: { data: number[] }) {
  const axes = useMemo(() => {
    if (!data.length) return [];
    let min = data[0];
    let max = data[0];
    for (const value of data) {
      if (value < min) min = value;
      if (value > max) max = value;
    }
    const pad = (max - min) * 0.08 || 1;
    return [
      {
        title: "",
        xlabel: "",
        ylabel: "",
        xmin: 0,
        xmax: Math.max(data.length - 1, 1),
        ymin: min - pad,
        ymax: max + pad,
        series: [{ name: "", x: data.map((_, i) => i), y: data }],
      },
    ];
  }, [data]);
  if (!axes.length) return null;
  return (
    <div className="ic-sparkline-wrap">
      <ScientificPlot axes={axes} compact />
    </div>
  );
}
