import { useProjectState, useProjectRun, useProjectBusy } from "./ProjectPersistence";
import { ArrowRight, ChevronDown, ChevronRight, Download, Play, RotateCcw } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { saveBlob } from "../../desktop/saveFile";
import { simulateCoil, type CoilRequest, type CoilSimulation } from "../mri/api";
import { windingStep } from "./coilStep";
import { windingStepName, windingStl, windingStlName } from "./coilStl";
import {
  formatFixed,
  Metric,
  NumericField,
  ProjectPanel,
  SegmentedControl,
  WorkspaceShell,
} from "./workspace";

const CoilLayoutView = lazy(() => import("./CoilLayout").then((module) => ({ default: module.CoilLayoutView })));

const SHAPES = [
  { id: "cylinder", name: "Cylinder" },
  { id: "planar", name: "Planar" },
  { id: "biplanar", name: "Biplanar" },
  { id: "circular", name: "Circular" },
] as const;

const AXES = [
  { id: "x", name: "X gradient", label: "X" },
  { id: "y", name: "Y gradient", label: "Y" },
  { id: "z", name: "Z gradient", label: "Z" },
] as const;

type ShapeId = (typeof SHAPES)[number]["id"];
type AxisId = (typeof AXES)[number]["id"];
type CoilView = "3d" | "contours" | "layout" | "quality";

type Draft = {
  radius_mm: number;
  length_mm: number;
  width_mm: number;
  height_mm: number;
  gap_mm: number;
  levels: number;
  gradient_mt_m: number;
};

const DEFAULT_DRAFT: Draft = {
  radius_mm: 140,
  length_mm: 280,
  width_mm: 250,
  height_mm: 250,
  gap_mm: 200,
  levels: 10,
  gradient_mt_m: 10,
};

function requestKey(shape: ShapeId, axis: AxisId, draft: Draft) {
  return JSON.stringify({ shape, axis, ...draft });
}

function dimensionNote(shape: ShapeId) {
  return shape === "biplanar"
    ? "Two plates. Gap is the distance between them."
    : "Dimensions describe the winding support.";
}

function errorPercent(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

function errorDefinition(result: CoilSimulation) {
  if (result.error_definition) return result.error_definition;
  if (result.mean_field_error != null) return "Mean relative error, layout versus target";
  return null;
}

function targetRegionRadiusMm(result: CoilSimulation) {
  const value =
    result.target_region_radius_mm ??
    (result.shape === "cylinder"
      ? Math.min(result.radius_mm * 0.45, result.length_mm * 0.22)
      : result.shape === "circular"
        ? result.radius_mm * 0.35
        : result.shape === "biplanar"
          ? Math.min(Math.min(result.width_mm, result.height_mm) * 0.28, result.gap_mm * 0.35)
          : result.shape === "planar"
            ? Math.min(result.width_mm, result.height_mm) * 0.28
            : null);
  return value != null && Number.isFinite(value) ? value : null;
}

function diagnosticCopy(result: CoilSimulation) {
  const definition = errorDefinition(result);
  const region = targetRegionRadiusMm(result);
  if (!definition) return "Error definition unavailable for this run.";
  if (region == null || !Number.isFinite(region)) {
    return `${definition}. Evaluation region unavailable for this run.`;
  }
  return `${definition}. Evaluation region · radius ${formatFixed(region, 1)} mm.`;
}

export function GradientCoilStudio({
  projectName,
  onAssembly,
  onClose,
}: {
  projectName: string;
  onAssembly?: () => void;
  onClose?: () => void;
}) {
  const [shape, setShape] = useProjectState<ShapeId>("gradient.shape", "cylinder");
  const [axis, setAxis] = useProjectState<AxisId>("gradient.axis", "y");
  const [draft, setDraft] = useProjectState<Draft>("gradient.draft", DEFAULT_DRAFT);
  const [result, setResult] = useProjectState<CoilSimulation | null>("gradient.result", null);
  const [resultKey, setResultKey] = useProjectState("gradient.resultKey", "");
  const [view, setView] = useProjectState<CoilView>("gradient.view", "3d");
  const [showFormer, setShowFormer] = useProjectState("gradient.showFormer", true);
  const [resetNonce, setResetNonce] = useState(0);
  const [resultsOpen, setResultsOpen] = useProjectState("gradient.resultsOpen", true);
  const [locallyRunning, setRunning] = useState(false);
  const [savingCad, setSavingCad] = useState<"stl" | "step" | "">("");
  const running = useProjectBusy() || locallyRunning;
  const [error, setError] = useProjectState("gradient.error", "");

  const request: CoilRequest = {
    shape,
    axis,
    radius_mm: draft.radius_mm,
    length_mm: draft.length_mm,
    width_mm: draft.width_mm,
    height_mm: draft.height_mm,
    gap_mm: draft.gap_mm,
    levels: draft.levels,
    gradient_mt_m: draft.gradient_mt_m,
  };
  const currentKey = requestKey(shape, axis, draft);
  const legacy = Boolean(result && result.generator_version !== 6);
  const stale = legacy || Boolean(result && resultKey && resultKey !== currentKey);
  const coil = AXES.find((item) => item.id === (result?.axis ?? axis)) ?? AXES[1];
  const former = SHAPES.find((item) => item.id === (result?.shape ?? shape)) ?? SHAPES[0];
  const reportedError = result ? errorPercent(result.mean_field_error) : null;
  const exportReady = Boolean(result?.layout?.wires?.length) && !stale && !legacy && !running;

  function patch(next: Partial<Draft>) {
    setDraft((current) => ({ ...current, ...next }));
  }

  const captureRun = useProjectRun("gradient");
  async function run() {
    const archive = captureRun();
    setRunning(true);
    setError("");
    try {
      const next = await simulateCoil(request);
      setResult(next);
      archive("Gradient coil", { "gradient.result": next, "gradient.resultKey": currentKey });
      setResultKey(currentKey);
    } catch (err) {
      archive("Gradient coil · failed", { "gradient.error": err instanceof Error ? err.message : "Simulation failed", "gradient.result": null });
      setResult(null);
      setResultKey("");
      setError(err instanceof Error ? err.message : "Gradient coil simulation failed.");
    } finally {
      archive.cancel();
      setRunning(false);
    }
  }

  async function saveCad(format: "stl" | "step") {
    if (!exportReady || !result?.layout?.wires?.length) return;
    setSavingCad(format);
    setError("");
    try {
      const saved = await saveBlob(
        format === "step" ? windingStepName(result.shape, result.axis) : windingStlName(result.shape, result.axis),
        format === "step"
          ? new Blob([windingStep(result.layout)], { type: "model/step" })
          : new Blob([windingStl(result.layout)], { type: "model/stl" }),
      );
      if (saved == null) return;
    } catch (err) {
      setError(err instanceof Error ? err.message : `The winding ${format.toUpperCase()} could not be saved.`);
    } finally {
      setSavingCad("");
    }
  }


  return (
    <WorkspaceShell
      kind="gradient"
      label="Gradient coils"

    >
      <div className="ws-body">
        <main className="ws-viewer">
          <div className="ws-stage">
            {view === "quality" ? (
              <section className="ws-quality">
                <h2>Understand the result.</h2>
                {result?.metrics_png ? (
                  <figure className="ws-plot">
                    <img src={`data:image/png;base64,${result.metrics_png}`} alt={`${result.title} error metrics`} />
                  </figure>
                ) : null}
                {result ? (
                  <>
                    <p>Values reported by the connected solver for this completed run.</p>
                    <div className="ws-qrow">
                      <span>Mean error</span>
                      <strong className={reportedError != null && reportedError > 0 ? "ws-warning" : undefined}>
                        {reportedError != null ? `${reportedError}%` : "Not reported"}
                      </strong>
                    </div>
                    <div className="ws-qrow">
                      <span>Error definition</span>
                      <span className="ws-muted">{errorDefinition(result) ?? "Error definition unavailable for this run."}</span>
                    </div>
                    <div className="ws-qrow">
                      <span>Evaluation region</span>
                      <span className="ws-muted">
                        {targetRegionRadiusMm(result) != null
                          ? `Spherical target · radius ${formatFixed(targetRegionRadiusMm(result), 1)} mm`
                          : "Evaluation region unavailable for this run."}
                      </span>
                    </div>
                    <div className="ws-qrow">
                      <span>Acceptance threshold</span>
                      <span className="ws-muted">Not specified</span>
                    </div>
                    {!legacy && result.achieved_mt_m != null ? (
                      <p>
                        Efficiency {result.achieved_mt_m} mT/m/A at 1 A. Design target {result.gradient_mt_m} mT/m; required drive current depends on the winding.
                      </p>
                    ) : (
                      <p>A target-versus-achieved field comparison is unavailable for this run.</p>
                    )}
                  </>
                ) : (
                  <p>Run a design to compare the target and achieved field over the solver’s evaluation region.</p>
                )}
              </section>
            ) : view === "contours" ? (
              result?.layout_png ? (
                <figure className="ws-surface">
                  <img src={`data:image/png;base64,${result.layout_png}`} alt={`${result.title} 3D contours`} />
                </figure>
              ) : (
                <p className="ws-empty">{running ? "Simulating the winding…" : "3D contours appear after a completed run."}</p>
              )
            ) : view === "layout" ? (
              result?.surface_png ? (
                <figure className="ws-surface">
                  <img src={`data:image/png;base64,${result.surface_png}`} alt={`${result.title} surface`} />
                </figure>
              ) : (
                <p className="ws-empty">{running ? "Simulating the winding…" : "Surface layout appears after a completed run."}</p>
              )
            ) : result ? (
              <Suspense fallback={<p className="ws-empty">Drawing the winding…</p>}>
                <CoilLayoutView
                  layout={result.layout}
                  label={`${result.title} layout`}
                  showFormer={showFormer}
                  resetNonce={resetNonce}
                />
              </Suspense>
            ) : (
              <p className="ws-empty">{running ? "Simulating the winding…" : "Run a design to generate windings."}</p>
            )}
          </div>
          <nav className="ws-viewbar" aria-label="Inspect design">
            <SegmentedControl
              label="Inspect design"
              className="ws-seg-ghost"
              value={view}
              options={[
                { id: "3d", label: "3D windings" },
                { id: "contours", label: "3D contours" },
                { id: "layout", label: "Surface layout" },
                { id: "quality", label: "Field quality" },
              ]}
              onChange={setView}
            />
            {view === "3d" ? (
              <div className="ws-scene-tools">
                <span className="ws-small ws-muted">
                  {former.name} · {coil.label} gradient
                </span>
                <div className="ws-row">
                  <label className="ws-row ws-small">
                    <input type="checkbox" checked={showFormer} onChange={(event) => setShowFormer(event.target.checked)} />
                    Former
                  </label>
                  <button type="button" className="ws-quiet" onClick={() => setResetNonce((value) => value + 1)}>
                    <RotateCcw aria-hidden="true" /> Reset view
                  </button>
                </div>
              </div>
            ) : null}
          </nav>
          <div className={`ws-overlay-bottom${resultsOpen ? "" : " is-collapsed"}`}>
            {view === "3d" ? (
              <div className="ws-caption">
                <span>{result ? "Drag to rotate · continuous interconnected winding" : "Former and windings appear after a completed run"}</span>
                <span>
                  Continuous path <span style={{ color: "#6ea8ff" }}>━</span>
                  {result?.shape === "biplanar" ? (
                    <>
                      {" "}
                      · second plate <span style={{ color: "#e07070" }}>━</span>
                    </>
                  ) : null}{" "}
                  · former in translucent grey
                </span>
              </div>
            ) : null}
            {view === "contours" && result?.layout_png ? (
              <div className="ws-caption">
                <span>Stream function on the former · contour groups</span>
                <span>
                  Current groups <span style={{ color: "#6ea8ff" }}>━</span> <span style={{ color: "#e07070" }}>━</span>
                </span>
              </div>
            ) : null}
            {view === "layout" && result?.surface_png ? (
              <div className="ws-caption">
                <span>Surface coordinates · stream function and contour groups</span>
                <span>Stream-function contours · continuous winding after interconnection</span>
              </div>
            ) : null}
            {view === "quality" && result?.metrics_png ? (
              <div className="ws-caption">
                <span>Target field, stream function, layout, and relative error</span>
              </div>
            ) : null}
            <button
              type="button"
              className="ws-quiet ws-overlay-toggle"
              aria-expanded={resultsOpen}
              aria-controls="ws-run-results"
              aria-label={resultsOpen ? "Hide results" : "Show results"}
              onClick={() => setResultsOpen((open) => !open)}
            >
              {resultsOpen ? null : (
                <span className="ws-overlay-compact">
                  <span>
                    {result ? result.loop_count : "—"} {result?.loop_count === 1 ? "path" : "paths"}
                    <span className="ws-overlay-sep" aria-hidden="true">
                      ·
                    </span>
                    {!legacy && result?.achieved_mt_m != null ? `${result.achieved_mt_m} mT/m/A` : "—"}
                    <span className="ws-overlay-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className={reportedError != null ? "ws-warning" : undefined}>
                      {reportedError != null ? `${reportedError}%` : "—"}
                    </span>
                  </span>
                </span>
              )}
              <ChevronDown aria-hidden="true" />
            </button>
            {resultsOpen ? (
              <div id="ws-run-results">
                {result && reportedError != null && !stale && view !== "quality" ? (
                  <div className="ws-notice">
                    <div>
                      <strong>Review the reported {reportedError}% mean error</strong>
                      <p>{diagnosticCopy(result)}</p>
                    </div>
                    <button type="button" onClick={() => setView("quality")}>
                      Inspect quality <ArrowRight aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
                <div className="ws-metrics">
                  <Metric label="Continuous paths" value={result ? result.loop_count : "—"} />
                  <div className="ws-metric">
                    <div className="ws-metric-label">Efficiency</div>
                    <div className="ws-metric-value">{!legacy && result?.achieved_mt_m != null ? result.achieved_mt_m : "—"}</div>
                    <div className="ws-metric-label">mT/m/A</div>
                  </div>
                  <Metric
                    label="Reported mean error"
                    value={reportedError != null ? reportedError : "—"}
                    unit={reportedError != null ? "%" : undefined}
                    warning={reportedError != null}
                  />
                </div>
                <div className="ws-metric-note">
                  {result
                    ? legacy
                      ? "Legacy winding preview · rerun to generate the continuous winding"
                      : stale
                      ? "Previous result · does not evaluate the current draft"
                      : `${result.shape}, ${result.axis.toUpperCase()}, target ${result.gradient_mt_m} mT/m, ${result.levels} levels`
                    : running
                      ? "Running pyCoilGen"
                      : "No completed run yet"}
                </div>
              </div>
            ) : null}
          </div>
        </main>
        <aside className="ws-inspector" aria-label="Gradient coil setup">
          <ProjectPanel status={stale ? <span role="status">Draft · results outdated</span> : undefined} projectName={projectName} title="Gradient coil design" onAssembly={onAssembly} onClose={onClose} />
          <section className="ws-section">
            <h3>Former</h3>
            <div className="ws-former-grid">
              {SHAPES.map((item) => (
                <button key={item.id} type="button" aria-pressed={item.id === shape} onClick={() => setShape(item.id)}>
                  {item.name}
                </button>
              ))}
            </div>
          </section>
          <section className="ws-section">
            <h3>Gradient direction</h3>
            <SegmentedControl
              label="Gradient direction"
              className="ws-axis"
              value={axis}
              options={AXES.map((item) => ({ id: item.id, label: item.label, name: item.name }))}
              onChange={setAxis}
            />
            <div className="ws-muted ws-small" style={{ marginTop: 8 }}>
              Target variation along {coil.label}
            </div>
            <NumericField
              label="Target"
              unit="· mT/m"
              name="Gradient (mT/m)"
              value={draft.gradient_mt_m}
              min={1}
              max={40}
              step={1}
              onChange={(value) => patch({ gradient_mt_m: value })}
            />
          </section>
          <section className="ws-section">
            <h3>Dimensions</h3>
            {shape === "cylinder" || shape === "circular" ? (
              <NumericField
                label="Radius"
                unit="· mm"
                name="Radius (mm)"
                value={draft.radius_mm}
                min={80}
                max={300}
                step={1}
                onChange={(value) => patch({ radius_mm: value })}
              />
            ) : (
              <NumericField
                label="Width"
                unit="· mm"
                name="Width (mm)"
                value={draft.width_mm}
                min={80}
                max={500}
                step={1}
                onChange={(value) => patch({ width_mm: value })}
              />
            )}
            {shape === "cylinder" ? (
              <NumericField
                label="Length"
                unit="· mm"
                name="Length (mm)"
                value={draft.length_mm}
                min={120}
                max={600}
                step={1}
                onChange={(value) => patch({ length_mm: value })}
              />
            ) : shape !== "circular" ? (
              <NumericField
                label="Height"
                unit="· mm"
                name="Height (mm)"
                value={draft.height_mm}
                min={80}
                max={500}
                step={1}
                onChange={(value) => patch({ height_mm: value })}
              />
            ) : null}
            {shape === "biplanar" ? (
              <NumericField
                label="Plate gap"
                unit="· mm"
                name="Gap (mm)"
                value={draft.gap_mm}
                min={40}
                max={400}
                step={1}
                onChange={(value) => patch({ gap_mm: value })}
              />
            ) : null}
            <div className="ws-muted ws-small">{dimensionNote(shape)}</div>
          </section>
          <section className="ws-section">
            <NumericField
              label="Contour levels"
              name="Levels"
              value={draft.levels}
              min={4}
              max={20}
              step={1}
              onChange={(value) => patch({ levels: value })}
            />
            <details className="ws-details">
              <summary>
                <ChevronRight className="ws-chevron" aria-hidden="true" />
                Solver details
              </summary>
              <div className="ws-muted ws-small" style={{ marginTop: 8 }}>
                Engine · pyCoilGen
                <br />
                Contour levels discretize the stream function. The 3D view and CAD export use the interconnected continuous winding.
                {result?.contour_count != null ? (
                  <>
                    <br />
                    Contour loops before interconnection · {result.contour_count}
                  </>
                ) : null}
              </div>
            </details>
          </section>
          {error ? (
            <p className="ws-alert" role="alert">
              {error}
            </p>
          ) : running ? (
            <p className="ws-alert" role="status">
              Building the winding.
            </p>
          ) : null}
          <div className="ws-runbar">
            <button type="button" className="ws-primary" onClick={() => void run()} disabled={running}>
              <Play aria-hidden="true" /> {running ? "Designing…" : "Run design"}
            </button>
            {exportReady ? (
              <div className="ws-export-actions">
                <button type="button" className="ws-quiet" onClick={() => void saveCad("stl")} disabled={Boolean(savingCad)}>
                  <Download aria-hidden="true" /> {savingCad === "stl" ? "Saving…" : "Export STL"}
                </button>
                <button type="button" className="ws-quiet" onClick={() => void saveCad("step")} disabled={Boolean(savingCad)}>
                  <Download aria-hidden="true" /> {savingCad === "step" ? "Saving…" : "Export STEP"}
                </button>
              </div>
            ) : (
              <div className="ws-muted ws-small">STL and STEP export appear when the continuous winding is ready.</div>
            )}
            {stale && <div className="ws-stale" role="status">Setup changed · run to evaluate</div>}
          </div>
        </aside>
      </div>
    </WorkspaceShell>
  );
}
