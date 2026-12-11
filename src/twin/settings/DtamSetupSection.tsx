import { useEffect, useState } from "react";

import {
  DTAM_AGENT_MODELS,
  DTAM_AGENT_MODES,
  DTAM_ENVIRONMENTS,
  DTAM_SCANNERS,
  DEFAULT_DTAM_PREFS,
  DEFAULT_SCANNER_HARDWARE,
  GRADIENT_AXES,
  type ScannerHardware,
  readDtamRuntimePrefs,
  revealDtamConfigDir,
  restartDtamRuntime,
  saveDtamRuntimePrefs,
  type DtamRuntimePrefs,
} from "../../desktop/dtamRuntime";
import { getRuntime, isTauri, type RuntimeStatus } from "../../desktop/runtime";
import { fetchHealth } from "../dtamApi";
import { requestOpenSettings } from "../settingsOpen";
import { Select, SettingsRow, SettingsSection, StatusBadge, type BadgeTone } from "./controls";

function serviceTone(status: string | undefined): BadgeTone {
  if (status === "healthy") return "live";
  if (status === "starting") return "ai";
  if (status === "error" || status === "unavailable") return "fault";
  return "idle";
}

function serviceLabel(id: string, status: string | undefined): string {
  const name = id === "twin" ? "Twin" : id === "agents" ? "Agents" : id === "console" ? "Console" : id;
  if (status === "healthy") return `${name} online`;
  if (status === "starting") return `${name} starting`;
  if (status === "error") return `${name} error`;
  if (status === "stopped") return `${name} offline`;
  return `${name} unknown`;
}

export function DtamRuntimeStatus() {
  const desktop = isTauri();
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(desktop ? getRuntime() : null);
  const [revision, setRevision] = useState(0);
  const [health, setHealth] = useState<{ scanner_id: string; mode: string; connected: boolean } | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    void fetchHealth()
      .then((next) => {
        if (!cancelled) {
          setHealth({
            scanner_id: next.scanner_id,
            mode: next.mode,
            connected: next.connected,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setHealth(null);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime?.session, revision]);

  useEffect(() => {
    const refresh = () => { setRuntime(getRuntime()); setRevision((value) => value + 1); };
    window.addEventListener("adelpha:runtime-changed", refresh);
    return () => window.removeEventListener("adelpha:runtime-changed", refresh);
  }, []);

  const services = runtime?.services ?? {};

  return (
    <SettingsSection
      title="Runtime"
      description="DTAM runs inside Adelpha. Twin and Imaging Console start automatically. Agents start after you save a Google API key."
    >
      <div className="settings-runtime-services" aria-label="Runtime services">
        {(["twin", "agents", "console"] as const).map((id) => {
          const label = serviceLabel(id, services[id]?.status);
          const [name, ...state] = label.split(" ");
          return <StatusBadge key={id} tone={serviceTone(services[id]?.status)}>
            <span className="settings-runtime-service-name">{name}</span>
            <span className="settings-runtime-service-state">{state.join(" ")}</span>
          </StatusBadge>;
        })}
      </div>
      {health ? (
        <p className="settings-about">
          Twin scanner <code>{health.scanner_id}</code> · mode <code>{health.mode}</code>
          {health.connected ? " · connected" : " · not connected"}
        </p>
      ) : (
        <p className="settings-about">Twin health is not available yet.</p>
      )}
    </SettingsSection>
  );
}

function ScannerHardwareFields({ hardware }: { hardware: ScannerHardware }) {
  const input = (name: string, label: string, value: number, min = 0.000001, step: number | "any" = "any") => (
    <SettingsRow key={name} title={label} layout="stack">
      <input name={name} aria-label={label} className="settings-input" type="number"
        min={min} step={step} defaultValue={value} />
    </SettingsRow>
  );
  return (
    <>
      <p className="settings-about">These values configure MRZero. Leave a field blank to use a simulation default.</p>
      {input("inhomogeneity", "B₀ inhomogeneity · ppm peak to peak", hardware.inhomogeneity_ppm, 0)}
      {GRADIENT_AXES.map(axis => (
        <div key={axis}>
          {input(`${axis}_max`, `${axis.toUpperCase()} gradient amplitude · mT/m`, hardware.gradients[axis].max_mt_m)}
          {input(`${axis}_slew`, `${axis.toUpperCase()} gradient slew · T/m/s`, hardware.gradients[axis].slew_t_m_s)}
        </div>
      ))}
      {input("tx", "Transmit channels", hardware.rf.tx_channels, 1, 1)}
      {input("rx", "Receive channels", hardware.rf.rx_channels, 1, 1)}
      {input("b1", "Maximum B₁⁺ · µT", hardware.rf.max_b1_ut)}
      <p className="settings-about">MRZero uses one transmit and one receive channel. Channel counts describe the scanner.</p>
    </>
  );
}

export function DtamTwinSetupSection() {
  const desktop = isTauri();
  const [prefs, setPrefs] = useState<DtamRuntimePrefs>(DEFAULT_DTAM_PREFS);
  const [ready, setReady] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const edited = prefs.custom_systems?.find(system => system.id === editingId);
  const selected = prefs.custom_systems?.find(system => system.id === prefs.scanner_id);
  const [systemName, setSystemName] = useState("");
  const [architecture, setArchitecture] = useState("Permanent magnet");
  const [field, setField] = useState("0.048");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void readDtamRuntimePrefs()
      .then(saved => {
        if (!active) return;
        setPrefs(saved);
        setReady(true);
      })
      .catch((err: unknown) => {
        if (active) setMessage(err instanceof Error ? err.message : String(err));
      });
    return () => { active = false; };
  }, [desktop]);

  async function apply(next: DtamRuntimePrefs) {
    if (!desktop) {
      setMessage("These settings apply in the Adelpha desktop app.");
      return;
    }
    if (!ready) return;
    setBusy(true);
    setMessage(null);
    try {
      const saved = await saveDtamRuntimePrefs(next);
      setPrefs(saved);
      setCreating(false);
      setMessage("Saved. The twin is using these settings.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection
      title="Twin setup"
      description="Choose the DTAM scanner profile and environment. This is separate from the 3D model in the viewport."
    >
      {desktop ? (
        <>
          <SettingsRow
            title="Scanner profile"
            description="Select the scanner for Twin telemetry and the field strength used by MRZero."
            layout="stack"
          >
            <Select
              label="Scanner profile"
              value={prefs.scanner_id}
              disabled={busy || !ready}
              onChange={(value) => void apply({ ...prefs, scanner_id: value })}
              options={[...DTAM_SCANNERS, ...(prefs.custom_systems ?? []).map((system) => ({ value: system.id, label: system.display_name }))]}
            />
          </SettingsRow>
          <div className="settings-key-actions">
            <button className="settings-btn" disabled={busy || !ready} onClick={() => {
              setMessage(null);
              setCreating(!creating);
              setEditingId(null);
              setSystemName("");
              setArchitecture("Permanent magnet");
              setField("0.048");
            }}>
              {creating ? "Cancel" : "Define new system"}
            </button>
            {!creating && selected && <button className="settings-btn" disabled={busy || !ready} onClick={() => {
              setMessage(null);
              setEditingId(selected.id);
              setSystemName(selected.display_name);
              setArchitecture(selected.architecture);
              setField(String(selected.field_strength_t));
              setCreating(true);
            }}>Edit selected system</button>}
          </div>
          {creating && <form key={editingId ?? "new-system"} onSubmit={(event) => {
            event.preventDefault();
            const strength = Number(field);
            if (!systemName.trim() || !architecture.trim() || !Number.isFinite(strength) || strength <= 0) return;
            const values = new FormData(event.currentTarget);
            const number = (key: string, fallback: number) => {
              const value = values.get(key);
              return value ? Number(value) : fallback;
            };
            const gradient = (axis: string) => ({
              max_mt_m: number(`${axis}_max`, 15),
              slew_t_m_s: number(`${axis}_slew`, 40),
            });
            const hardware: ScannerHardware = {
              inhomogeneity_ppm: number("inhomogeneity", 20),
              gradients: { x: gradient("x"), y: gradient("y"), z: gradient("z") },
              rf: { tx_channels: number("tx", 1), rx_channels: number("rx", 1), max_b1_ut: number("b1", 120) },
            };
            const system = {
              id: editingId ?? `custom_${crypto.randomUUID().replaceAll("-", "_")}`,
              display_name: systemName.trim(), architecture: architecture.trim(), field_strength_t: strength, hardware,
            };
            const systems = prefs.custom_systems ?? [];
            const next = editingId ? systems.map(item => item.id === editingId ? system : item) : [...systems, system];
            void apply({ ...prefs, scanner_id: system.id, custom_systems: next });
          }}>
            <SettingsRow title="System name" layout="stack">
              <input aria-label="System name" className="settings-input" required maxLength={100} value={systemName} onChange={(e) => setSystemName(e.target.value)} />
            </SettingsRow>
            <SettingsRow title="Architecture" layout="stack">
              <input aria-label="Architecture" className="settings-input" required maxLength={100} value={architecture} onChange={(e) => setArchitecture(e.target.value)} />
            </SettingsRow>
            <SettingsRow title="Nominal field strength · T" layout="stack">
              <input aria-label="Nominal field strength in tesla" className="settings-input" type="number" min="0.000001" step="any" required value={field} onChange={(e) => setField(e.target.value)} />
            </SettingsRow>
            <ScannerHardwareFields hardware={edited?.hardware ?? DEFAULT_SCANNER_HARDWARE} />
            <p className="settings-about">Hardware profiles open in read-only mode. Sensor readings appear once a compatible acquisition driver is configured; creating a profile does not connect devices.</p>
            <button className="settings-btn" type="submit" disabled={busy || !ready}>Save and use system</button>
          </form>}
          <SettingsRow
            title="Environment"
            description="Loads development, production, or testing YAML on top of the base config."
            layout="stack"
          >
            <Select
              label="Environment"
              value={prefs.environment}
              disabled={busy || !ready}
              onChange={(value) => void apply({ ...prefs, environment: value })}
              options={[...DTAM_ENVIRONMENTS]}
            />
          </SettingsRow>
          <div className="settings-key-actions">
            <button
              type="button"
              className="settings-btn"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setMessage(null);
                void revealDtamConfigDir()
                  .then(() => setMessage("Opened the editable DTAM config folder."))
                  .catch((err: unknown) => setMessage(err instanceof Error ? err.message : String(err)))
                  .finally(() => setBusy(false));
              }}
            >
              Open config folder
            </button>
            <button
              type="button"
              className="settings-btn"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setMessage(null);
                void restartDtamRuntime()
                  .then(() => setMessage("Runtime restarted."))
                  .catch((err: unknown) => setMessage(err instanceof Error ? err.message : String(err)))
                  .finally(() => setBusy(false));
              }}
            >
              {busy ? "Working…" : "Restart runtime"}
            </button>
          </div>
          {message ? <p className="settings-key-feedback">{message}</p> : null}
        </>
      ) : (
        <p className="settings-about">
          Scanner and environment are saved by the Adelpha desktop app. Browser sessions use whatever
          Twin API you started locally.
        </p>
      )}
    </SettingsSection>
  );
}

export function DtamAgentSetupSection() {
  const desktop = isTauri();
  const [prefs, setPrefs] = useState<DtamRuntimePrefs>(DEFAULT_DTAM_PREFS);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!desktop) return;
    void readDtamRuntimePrefs()
      .then(setPrefs)
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : String(err)));
  }, [desktop]);

  async function apply(next: DtamRuntimePrefs) {
    setPrefs(next);
    if (!desktop) {
      setMessage("These settings apply in the Adelpha desktop app.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const saved = await saveDtamRuntimePrefs(next);
      setPrefs(saved);
      setMessage("Saved. Agents will use this after the runtime restart.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection
      title="Agent defaults"
      description="Passed to DTAM as DT_MODEL and DT_DEFAULT_MODE. Requires a Google API key."
    >
      <SettingsRow title="Model" description="Gemini model used by the supervisor and specialists." layout="stack">
        <Select
          label="Model"
          value={prefs.agent_model}
          disabled={busy}
          onChange={(value) => void apply({ ...prefs, agent_model: value })}
          options={[...DTAM_AGENT_MODELS]}
        />
      </SettingsRow>
      <SettingsRow
        title="Default mode"
        description="Observe reports only. Recommend suggests actions. Act stays simulated in this build."
        layout="stack"
      >
        <Select
          label="Default mode"
          value={prefs.agent_mode}
          disabled={busy}
          onChange={(value) => void apply({ ...prefs, agent_mode: value })}
          options={[...DTAM_AGENT_MODES]}
        />
      </SettingsRow>
      {message ? <p className="settings-key-feedback">{message}</p> : null}
    </SettingsSection>
  );
}

export function DtamIntegrationsSection() {
  return (
    <>
      <DtamRuntimeStatus />
      <SettingsSection
        title="Setup"
        description="Twin, agents, and console are built into Adelpha. Configure them here rather than editing sidecar/dtam/.env."
      >
        <div className="settings-key-actions">
          <button
            type="button"
            className="settings-btn settings-btn-accent"
            onClick={() => requestOpenSettings({ section: "digital-twin" })}
          >
            Open twin setup
          </button>
          <button
            type="button"
            className="settings-btn"
            onClick={() => requestOpenSettings({ section: "ai-agents" })}
          >
            Open agent setup
          </button>
        </div>
      </SettingsSection>
    </>
  );
}
