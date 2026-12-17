import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { readFile } from "@tauri-apps/plugin-fs";
import { plane, type Volume } from "./datasetVolume";
import "./synthseg.css";

type Anatomy = Volume & { sha256: string; field: string };
type Metric = { region: string; value: number };
type Mode = "standard" | "robust";
type Result = {
  mode: Mode;
  qc: Metric[];
  volumes: Metric[];
  key: string;
  folder: string;
  pixels: Uint8ClampedArray;
  seconds: number;
  counts: number[];
};
const names = [
  "Background",
  "Cerebral WM",
  "Cortex",
  "CSF",
  "Deep GM",
  "Cerebellar WM",
  "Cerebellar GM",
  "Brainstem",
  "Hippocampus / amygdala",
  "Other",
];
const colors = [
  [0, 0, 0],
  [85, 190, 255],
  [255, 147, 81],
  [75, 212, 192],
  [221, 117, 242],
  [253, 209, 83],
  [115, 218, 97],
  [243, 94, 133],
  [141, 133, 255],
  [180, 180, 180],
];

export function overlay(
  scan: Volume,
  z: number,
  classes: Uint8ClampedArray,
  opacity: number,
) {
  const base = plane(scan, z),
    mask = plane({ meta: scan.meta, pixels: classes }, z);
  for (let i = 0; i < base.length; i += 4) {
    const code = mask[i];
    if (!code) continue;
    for (let c = 0; c < 3; c++)
      base[i + c] = base[i + c] * (1 - opacity) + opacity * colors[code][c];
  }
  return base;
}
export async function readResult(
  saved: string,
  input: Anatomy,
  expected?: string,
): Promise<Result | undefined> {
  const parent = saved.slice(0, -"subject.json".length);
  let bytes: Uint8Array;
  try {
    bytes = await readFile(
      parent + "adelpha-synthseg-" + input.sha256 + ".json",
    );
  } catch (e) {
    if (expected) throw e;
    return;
  }
  const doc = JSON.parse(new TextDecoder().decode(bytes));
  if (
    doc.version !== "synthseg-native-v1" ||
    doc.input_sha256 !== input.sha256 ||
    !/^synthseg-[0-9a-f]{32}$/.test(doc.run) ||
    (expected && doc.run !== expected) ||
    JSON.stringify(doc.dims) !== JSON.stringify(input.meta.dims) ||
    !Array.isArray(doc.counts) ||
    doc.counts.length !== 10 ||
    !Number.isFinite(doc.elapsed_s)
  )
    throw Error("Invalid segmentation record. Run SynthSeg again.");
  function metrics(rows: unknown, max: number): Metric[] {
    if (rows === undefined) return []; // Restore records from the earlier patch.
    if (!Array.isArray(rows) || !rows.length || rows.some((r) =>
      typeof r?.region !== "string" || !Number.isFinite(r.value) ||
      r.value < 0 || r.value > max))
      throw Error("Invalid regional metrics. Run SynthSeg again.");
    return rows;
  }
  const qc = metrics(doc.qc, 1);
  const volumes = metrics(doc.volumes_mm3, Infinity);
  if (doc.mode !== undefined && doc.mode !== "standard" && doc.mode !== "robust")
    throw Error("Invalid segmentation mode.");
  const folder = parent + doc.run;
  const raw: Uint8Array = await readFile(folder + "/overlay.u8");
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", raw)),
    (n) => n.toString(16).padStart(2, "0"),
  ).join("");
  if (
    raw.length !== input.pixels.length ||
    digest !== doc.sha256["overlay.u8"] ||
    raw.some((x) => x > 9)
  )
    throw Error("Invalid overlay size, checksum or class. Run SynthSeg again.");
  return {
    mode: doc.mode ?? "standard",
    qc,
    volumes,
    key: saved + input.sha256,
    folder,
    pixels: new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength),
    seconds: doc.elapsed_s,
    counts: doc.counts,
  };
}

export function useSynthSeg(
  input: Anatomy | undefined,
  saved: string,
  dirty: boolean,
  busy: string,
  task: (name: string, action: () => Promise<void>) => Promise<void>,
  show: (ref: boolean) => void,
) {
  const [result, setResult] = useState<Result>();
  const [mode, setMode] = useState<Mode>("standard");
  const [opacity, setOpacity] = useState(0.45);
  const [problem, setProblem] = useState("");
  const [checking, setChecking] = useState(false);
  const [preflighting, setPreflighting] = useState(false);
  const [setupProblem, setSetupProblem] = useState(false);
  const [installation, setInstallation] = useState("");
  const key = input && saved ? saved + input.sha256 : "";
  const current = key && result?.key === key ? result : undefined;
  const running = busy === "Segmenting anatomy";
  useEffect(() => {
    let live = true;
    setProblem("");
    setSetupProblem(false);
    setInstallation("");
    setResult(undefined);
    setChecking(Boolean(key));
    if (input && key)
      void readResult(saved, input)
        .then((r) => {
          if (live) {
            setResult(r);
            setMode(r?.mode ?? "standard");
          }
        })
        .catch((e) => {
          if (live) setProblem(String(e));
        })
        .finally(() => {
          if (live) setChecking(false);
        });
    return () => {
      live = false;
    };
  }, [key]);
  const status = input && (!saved || dirty)
    ? "Save subject first"
    : preflighting
    ? "Checking FreeSurfer"
    : setupProblem
      ? "Setup required"
      : running
    ? "Running"
    : checking
      ? "Checking"
      : problem
        ? "Check result"
        : current
          ? "Review overlay"
          : "Pending";
  async function run() {
    if (!input || !saved || busy || dirty || checking || preflighting) return;
    setProblem("");
    setSetupProblem(false);
    setPreflighting(true);
    setInstallation("");
    show(false);
    await task("Segmenting anatomy", async () => {
      try {
        const found = await invoke<string>("check_synthseg");
        if (!found) throw Error("No FreeSurfer installation reported.");
        setInstallation(found);
      } catch (e) {
        setSetupProblem(true);
        setProblem(String(e));
        return;
      } finally {
        setPreflighting(false);
      }
      try {
        const runId = await invoke<string>("segment_anatomy", {
          subject: saved,
          sha256: input.sha256,
          mode,
        });
        if (!runId) throw Error("SynthSeg returned no run ID.");
        const next = await readResult(saved, input, runId);
        setResult(next);
        setOpacity(0.45);
        show(false);
      } catch (e) {
        setProblem(String(e));
      }
    });
  }
  const panel = input && (
    <section className="seg-box" aria-label="Anatomical segmentation">
      <div className="ds-row">
        <strong>SynthSeg · CPU</strong>
        <span role="status">{status}</span>
      </div>
      <p>Segments the anatomical input only. Requires local FreeSurfer.</p>
      {Number(input.field) < 1 && (
        <p>
          Low-field input. Inspect boundaries carefully before using these
          labels.
        </p>
      )}
      {(!saved || dirty) && (
        <p className="seg-save-required" id="synthseg-save-required">
          <strong>Save the subject before segmentation.</strong>{" "}
          {saved ? "Click Save changes" : "Click Save subject…"} at the bottom of this panel.
          The Segment anatomy button will then become available after the saved subject is checked.
        </p>
      )}
      <label>
        Segmentation mode
        <select value={mode} disabled={!!busy || checking || preflighting}
          onChange={(e) => setMode(e.target.value as Mode)}>
          <option value="standard">Standard</option>
          <option value="robust">Robust</option>
        </select>
      </label>
      <button
        type="button"
        disabled={!saved || dirty || !!busy || checking || preflighting}
        aria-describedby={!saved || dirty ? "synthseg-save-required" : undefined}
        onClick={() => void run()}
      >
        {preflighting
          ? "Checking FreeSurfer…"
          : running
          ? "Segmenting…"
          : current
            ? "Run SynthSeg again"
            : "Segment anatomy"}
      </button>
      {preflighting && <progress aria-label="Checking FreeSurfer" />}
      {running && !preflighting && <progress aria-label="Running SynthSeg" />}
      {installation && <small>FreeSurfer CLI check passed: {installation}. Model and license are verified only by inference.</small>}
      {setupProblem && (
        <div className="seg-setup">
          <strong>FreeSurfer setup required</strong>
          <p>Install FreeSurfer, configure its license, then restart Adelpha. For a custom installation, set FREESURFER_HOME and launch from that terminal.</p>
          <p>In Terminal, run <code>mri_synthseg --help</code> to check the installation, then retry.</p>
          <small>Installation guide: https://surfer.nmr.mgh.harvard.edu/fswiki/DownloadAndInstall</small>
        </div>
      )}
      {problem && (
        <p className="mr0-error" role="alert">
          {problem}
          {current && " Showing the previous successful run."}
        </p>
      )}
      {current && (
        <>
          <label>
            Overlay opacity · {Math.round(opacity * 100)}%
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(opacity * 100)}
              onChange={(e) => setOpacity(+e.target.value / 100)}
            />
          </label>
          <div className="seg-key">
            {names.map((name, i) =>
              i > 0 && current.counts[i] > 0 ? (
                <span key={name}>
                  <i
                    style={{ background: "rgb(" + colors[i].join(",") + ")" }}
                  />
                  {name}
                </span>
              ) : null,
            )}
          </div>
          <details>
            <summary>Review outputs · {current.mode} · {current.seconds.toFixed(1)} s</summary>
            <p>
              Review the input overlay and qc.csv. Tissue groups are
              provisional. No automatic QC pass.
            </p>
            {current.qc.length > 0 && <>
              <h4>Regional QC (predicted quality)</h4>
              {current.qc.some((r) => r.value < 0.65) &&
                <p className="mr0-error">Review required: regional QC below 0.65.</p>}
              <dl className="seg-metrics">
                {current.qc.map((r) => <div key={r.region}><dt>{r.region}</dt><dd>{r.value.toFixed(4)}</dd></div>)}
              </dl>
            </>}
            {current.volumes.length > 0 && <>
              <h4>Regional volumes (mL)</h4>
              <dl className="seg-metrics">
                {current.volumes.map((r) => <div key={r.region}><dt>{r.region}</dt><dd>{(r.value / 1000).toFixed(3)}</dd></div>)}
              </dl>
            </>}
            {!current.qc.length && <p>Older result. Rerun to show regional QC in the panel.</p>}
            <small>{current.folder}</small>
          </details>
        </>
      )}
    </section>
  );
  return { panel, status, running, mask: current?.pixels, opacity, runId: current?.folder.split(/[\\/]/).pop() };
}
