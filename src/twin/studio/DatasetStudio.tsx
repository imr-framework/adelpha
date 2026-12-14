import { simulateSubjectMr0, inspectSubjectMr0, type SubjectMr0Request, type SubjectSimulationLevel, type SubjectSeqInspection, type SubjectMr0Result } from "../mri/api";
import type { ScannerHardware } from "../../desktop/dtamRuntime";
import { useTissueModel } from "./TissueModel";
import { overlay, useSynthSeg } from "./SynthSeg";
import { useProjectState } from "./ProjectPersistence";
import { useState, useRef, useEffect } from "react";
import { open, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { acquisitionMetadata, imageGeometry, type MetadataRow } from "./datasetMetadata";
import { readFile, writeFile, readDir, mkdir } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import {
  fields,
  contrasts,
  plane,
  suggest,
  type Volume,
} from "./datasetVolume";
import "./dataset.css";

type Scan = Volume & {
  sha256: string;
  path: string;
  field: string;
  contrast: string;
  acquisitionMetadata?: MetadataRow[];
};
const filename = (path: string) => path.split(/[\\/]/).pop();
const nii = /\.nii(\.gz)?$/i;
async function load(path: string): Promise<Scan> {
  if (!nii.test(path)) throw Error("Select .nii or .nii.gz");
  const bytes = await readFile(path);
  let bids:Record<string,unknown> = {};
  try {
    bids =
      JSON.parse(
        new TextDecoder().decode(await readFile(path.replace(nii, ".json"))),
      ) ?? {};
    if(typeof bids!=="object"||Array.isArray(bids))bids={};
  } catch {
    /* Optional companion file. Confirm inferred values in the inspector. */
  }
  const worker = new Worker(new URL("./dataset.worker.ts", import.meta.url), {
    type: "module",
  });
  try {
    return await new Promise<Scan>((resolve, reject) => {
      worker.onerror = (e) => reject(Error(e.message || "Image worker failed"));
      worker.onmessage = ({ data }) =>
        data.error
          ? reject(Error(data.error))
          : resolve({ ...data, path, ...suggest(path, bids), acquisitionMetadata:acquisitionMetadata(bids) });
      worker.postMessage(bytes, [bytes.buffer]);
    });
  } finally {
    worker.terminate();
  }
}
function Preview({
  scan,
  positions,
  mask,
  opacity,
}: {
  mask?: Uint8ClampedArray;
  opacity: number;
  scan: Scan;
  positions: Map<string, number>;
}) {
  const {
    shape: [w, h, d],
    pitch,
    orientation,
  } = scan.meta;
  const [slice, setSlice] = useState(
    positions.get(scan.sha256) ?? Math.floor((d - 1) / 2),
  );
  useEffect(() => {
    positions.set(scan.sha256, slice);
  }, [positions, scan.sha256, slice]);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const img = ctx.createImageData(w, h);
    img.data.set(
      mask ? overlay(scan, slice, mask, opacity) : plane(scan, slice),
    );
    ctx.putImageData(img, 0, 0);
  }, [scan, slice, w, h, mask, opacity]);
  return (
    <>
      <div
        className="ds-stage"
        onWheel={(e) =>
          setSlice((s) => Math.min(d - 1, Math.max(0, s + Math.sign(e.deltaY))))
        }
      >
        <canvas
          ref={canvas}
          width={w}
          height={h}
          style={{
            width:
              "min(100cqw, " + (100 * w * pitch[0]) / (h * pitch[1]) + "cqh)",
            aspectRatio: String((w * pitch[0]) / (h * pitch[1])),
          }}
          aria-label="Anatomical slice"
        />
      </div>
      <div className="ds-row">
        <span>
          Slice {slice + 1} of {d}
        </span>
        <input
          aria-label="Native volume slice"
          type="range"
          min={1}
          max={d}
          value={slice + 1}
          onChange={(e) => setSlice(+e.target.value - 1)}
        />
        <span>
          {orientation === "Unknown"
            ? "Native order · orientation unknown"
            : "L ←   A up   → R"}
        </span>
      </div>
    </>
  );
}
export function manifest(scan: Scan) {
  return {
    path: scan.path,
    sha256: scan.sha256,
    field_strength_t: Number(scan.field),
    contrast: scan.contrast,
    geometry: scan.meta,
  };
}

async function readSubject(path: string) {
  if (!/(^|[\\/])subject\.json$/i.test(path))
    throw Error("Choose an Adelpha subject.json file.");
  return new TextDecoder().decode(await readFile(path));
}
async function restoreScan(entry: ReturnType<typeof manifest>) {
  if (
    !entry ||
    typeof entry.path !== "string" ||
    !fields.includes(String(entry.field_strength_t)) ||
    !contrasts.includes(entry.contrast) ||
    !entry.sha256
  )
    throw Error("Invalid saved scan details.");
  const scan = await load(entry.path);
  if (scan.sha256 !== entry.sha256)
    throw Error(
      "Checksum mismatch. Inspect the changed image before creating a new subject.",
    );
  return {
    ...scan,
    field: String(entry.field_strength_t),
    contrast: entry.contrast,
  };
}
function describe(scan: Scan) {
  const t = Number(scan.field);
  return (
    (t >= 1 ? t + " T" : Math.round(t * 1000) + " mT") + " · " + scan.contrast
  );
}
export function useDataset(scanner?: {label: string; fieldT: number; hardware:ScannerHardware}) {
  const [linked, link] = useProjectState("acquisition.subjectPath", "");
  const [custom, setCustom] = useState(Boolean(linked));
  const [editing, edit] = useState(!linked);
  const [base, setBase] = useState("");
  const positions = useRef(new Map<string, number>());
  const [pending, prompt] = useState<(() => void) | null>(null);
  const [initial] = useState(linked);
  const once = useRef(false);
  useEffect(() => {
    if (initial && !once.current) {
      once.current = true;
      void task("Restoring subject", async () => {
        try {
          await reopen(initial);
        } catch (e) {
          edit(true);
          throw Error(
            "Could not restore subject. Check the original files or open another subject. " +
              String(e),
          );
        }
      });
    }
  }, [initial]);

  const [input, setInput] = useState<Scan>(),
    [ref, setRef] = useState<Scan>(),
    [viewerTab, setViewerTab] = useState<"input" | "reference" | "simulation">("input");
  const show = (reference: boolean) => setViewerTab(reference ? "reference" : "input");
  const [id, setId] = useState(""),
    [busy, setBusy] = useState(""),
    [error, setError] = useState(""),
    [saved, setSaved] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [failedTask,setFailedTask]=useState("");


  const dirty = Boolean(input && (!base || !saved || !matches()));
  function matches() {
    const previous = JSON.parse(base);
    return (
      previous.subject_id === id.trim() &&
      JSON.stringify(previous.input) === JSON.stringify(manifest(input!)) &&
      JSON.stringify(previous.reference) ===
        JSON.stringify(ref ? manifest(ref) : null)
    );
  }
  function guard(action: () => void) {
    if (busy || pending) return;
    if (dirty) prompt(() => action);
    else action();
  }
  function detach() {
    setBase("");
    setSaved("");
    setError("");
    setFiles([]);
    setInput(undefined);
    setRef(undefined);
    show(false);
    setId("");
    positions.current.clear();
    link("");
    edit(true);
  }
  async function reopen(path: string) {
    const raw = await readSubject(path);
    const doc = JSON.parse(raw);
    if (
      doc?.schema_version !== "1.0" ||
      doc.stage !== "inspected" ||
      typeof doc.subject_id !== "string" ||
      !doc.subject_id.trim()
    )
      throw Error("Unsupported subject format.");
    const first = await restoreScan(doc.input);
    const second = doc.reference ? await restoreScan(doc.reference) : undefined;
    if (second?.sha256 === first.sha256)
      throw Error("Duplicate reference image.");
    setInput(first);
    setRef(second);
    show(false);
    setId(doc.subject_id);
    setFiles([]);
    setBase(raw);
    setSaved(path);
    link(path);
  }
  function reset() {
    setError("");
  }
  async function task(label: string, action: () => Promise<void>) {
    setBusy(label);
    setError("");
    setFailedTask("");
    try {
      await action();
    } catch (e) {
      setError(String(e));
      setFailedTask(label);
    } finally {
      setBusy("");
    }
  }
  async function choose(reference: boolean, path?: string) {
    const p =
      path ||
      (await open({
        multiple: false,
        filters: [{ name: "NIfTI", extensions: ["nii", "gz"] }],
      }));
    if (!p) return;
    if (reference && input?.path === p)
      throw Error("Choose a distinct reference scan.");
    const scan = await load(p);
    if (reference && input?.sha256 === scan.sha256)
      throw Error("Reference matches the input file.");
    if (reference) setRef(scan);
    else {
      setBase("");
      setSaved("");
      if (!path) setFiles([]);
      link("");
      setInput(scan);
      setRef(undefined);
      setId(suggest(p).id);
    }
    show(reference);
    reset();
  }
  async function folder() {
    const root = await open({ directory: true, recursive: true });
    if (!root) return;
    const paths: string[] = [];
    for (const f of await readDir(root)) {
      if (f.isFile && nii.test(f.name)) paths.push(await join(root, f.name));
      if (
        f.isDirectory &&
        !f.isSymlink &&
        /^(3t|1\.5t|0\.2t|200mt|64mt|48mt|input|reference|anat)$/i.test(f.name)
      ) {
        const dir = await join(root, f.name);
        for (const child of await readDir(dir))
          if (child.isFile && nii.test(child.name))
            paths.push(await join(dir, child.name));
      }
    }
    if (!paths.length)
      throw Error("No NIfTI images found. Browse for a single file instead.");
    detach();
    setFiles(paths.sort());
    setInput(undefined);
    setRef(undefined);
    show(false);
    reset();
  }

  async function save(copy = false) {
    if (!input) return;
    const update = Boolean(saved && !copy);
    let path = saved;
    if (!update) {
      const root = await open({ directory: true });
      if (!root) return;
      const dir = await join(
        root,
        id.trim().replace(/[^a-zA-Z0-9_-]/g, "_") +
          "-" +
          crypto.randomUUID().slice(0, 8),
      );
      path = await join(dir, "subject.json");
      await mkdir(dir);
    }
    const previous = update ? JSON.parse(base) : {};
    const now = new Date().toISOString();
    const raw = JSON.stringify(
      {
        ...previous,
        schema_version: "1.0",
        created_utc: previous.created_utc ?? now,
        updated_utc: now,
        subject_id: id.trim(),
        input: manifest(input),
        reference: ref ? manifest(ref) : null,
        registered: false,
        stage: "inspected",
      },
      null,
      2,
    );
    const encode = (text: string) => new TextEncoder().encode(text);
    if (update) {
      if ((await readSubject(path)) !== base)
        throw Error("The subject changed on disk. Reopen it or use Save as.");
      // Keep a recoverable copy before replacing metadata. Image files are read-only.
      await writeFile(path + "." + crypto.randomUUID() + ".bak", encode(base), {
        createNew: true,
      });
    }
    await writeFile(
      path,
      encode(raw),
      update ? { create: false } : { createNew: true },
    );
    if ((await readSubject(path)) !== raw)
      throw Error("Could not verify saved metadata. Use Save as.");
    setBase(raw);
    setSaved(path);
    link(path);
  }
  function selectImage(reference: boolean, path?: string) {
    const action = () =>
      void task("Loading image", () => choose(reference, path));
    if (reference) action();
    else guard(action);
  }
  function picker(reference: boolean) {
    const scan = reference ? ref : input,
      label = reference ? "Reference (optional)" : "Anatomical input";
    const update = (values: Partial<Scan>) => {
      if (scan) {
        (reference ? setRef : setInput)({ ...scan, ...values });
        reset();
      }
    };
    return (
      <div className="ds-card">
        <div className="ds-row">
          <strong>{label}</strong>
          <button type="button" onClick={() => selectImage(reference)}>
            Browse…
          </button>
          {scan && reference && (
            <button
              type="button"
              onClick={() => {
                setRef(undefined);
                show(false);
                reset();
              }}
            >
              Remove
            </button>
          )}
        </div>
        {files.length > 0 && (
          <select
            aria-label={label + " file"}
            value={scan && files.includes(scan.path) ? scan.path : ""}
            onChange={(e) => {
              const p = e.target.value;
              if (p) selectImage(reference, p);
            }}
          >
            <option value="">Choose from folder…</option>
            {files.map((p) => (
              <option key={p} value={p}>
                {p.split(/[\\/]/).slice(-2).join("/")}
              </option>
            ))}
          </select>
        )}
        {scan && (
          <>
            <div title={scan.path}>{filename(scan.path)}</div>
            <div className="ds-row">
              <label>
                Field strength
                <select
                  value={scan.field}
                  onChange={(e) => update({ field: e.target.value })}
                >
                  <option value="">Select…</option>
                  {fields.map((f) => (
                    <option key={f} value={f}>
                      {+f < 1 ? +f * 1000 + " mT" : f + " T"}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Contrast
                <select
                  value={scan.contrast}
                  onChange={(e) => update({ contrast: e.target.value })}
                >
                  <option value="">Select…</option>
                  {contrasts.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            </div>
            <details>
              <summary>
                {scan.meta.dims.join(" × ")} · {scan.meta.orientation}
              </summary>
              {scan.meta.spacing.map((v) => +v.toFixed(4)).join(" × ")}{" "}
              {scan.meta.units}
              <pre>
                {scan.meta.affine
                  ?.map((row) => row.map((v) => v.toFixed(3)).join(" "))
                  .join("\n") ?? "No coded transform"}
              </pre>
            </details>
          </>
        )}
      </div>
    );
  }
  const ready =
    input &&
    id.trim() &&
    input.field &&
    input.contrast &&
    (!ref || (ref.field && ref.contrast));
  const seg = useSynthSeg(input, saved, dirty, busy, task, show);
  const showRef = viewerTab === "reference";
  const [inputMode,setInputMode]=useState<"anatomy"|"maps">("anatomy");
  useEffect(()=>setInputMode("anatomy"),[input?.sha256,saved]);
  const modelVisible = viewerTab === "input" && inputMode==="maps";
  const model = useTissueModel(input, saved, seg.runId, dirty, busy, task, modelVisible, () => {setInputMode("anatomy");setViewerTab("input");}, scanner);
  const [sequenceSource,setSequenceSource]=useState<"builtin"|"custom">("builtin");
  const [customSeq,setCustomSeq]=useState<{name:string;encoded:string;id:string}>();
  const [inspection,setInspection]=useState<SubjectSeqInspection>();
  const [geometryConfirmed,setGeometryConfirmed]=useState(false);
  const scannerSignature=JSON.stringify(scanner??null);
  useEffect(()=>setInspection(undefined),[scannerSignature]);
  const [acqSettings,setAcqSettings]=useState({te:20,tr:2000,fov:220,matrix:32,bw:8000,slab:160,slices:8,etl:8,centerEcho:4});
  const [runLevel,setRunLevel]=useState<SubjectSimulationLevel|"all">("L0");
  const [viewLevel,setViewLevel]=useState<SubjectSimulationLevel|"all">("L0");
  const [acq,setAcq]=useState<{key:string;results:Partial<Record<SubjectSimulationLevel,SubjectMr0Result>>}>();
  const acqKey=JSON.stringify([saved,input?.sha256,model.record?.run,scannerSignature,sequenceSource,acqSettings,sequenceSource==="custom"?customSeq?.id:null]);
  const results=acq?.key===acqKey?acq.results:{};
  const acqResult=viewLevel==="all"?undefined:results[viewLevel];
  const [activeLevel,setActiveLevel]=useState<SubjectSimulationLevel>();
  const acquisitionVisible=viewerTab==="simulation";
  const simulationLevels:SubjectSimulationLevel[]=["L0","L1","L2","L3"];
  const levelLabels={L0:"Fixed tissue",L1:"Independent variation",L2:"Spatial correlation",L3:"Partial volume"};
  const fieldMatch=Boolean(scanner && model.record && Math.abs(scanner.fieldT*1000-model.record.field_mT)<1e-8);
  const canAcquire=Boolean(input && saved && seg.runId && model.record && fieldMatch && !dirty && !busy && scanner);
  const voxels=acqSettings.matrix**2*acqSettings.slices;
  const acquisitionProblem=(()=>{
    const {te,tr,fov,matrix,bw,slab,slices,etl,centerEcho}=acqSettings;
    if(![fov,slab].every(x=>Number.isFinite(x)&&x>0))return "FOV and slab FOV must be positive.";
    if(!Number.isInteger(matrix)||matrix<8)return "Matrix must be an integer ≥8.";
    if(!Number.isInteger(slices)||slices<2)return "Partitions must be an integer ≥2.";
    if(voxels>1048576)return `Volume has ${voxels.toLocaleString()} voxels; current resource guard is 1,048,576. Reduce matrix or partitions.`;
    if(sequenceSource==="custom")return "";
    if(![te,tr,bw].every(x=>Number.isFinite(x)&&x>0))return "Echo spacing, TR and bandwidth must be positive.";
    if(!Number.isInteger(etl)||etl<2||etl>256)return "ETL must be an integer from 2 to 256.";
    if(!Number.isInteger(centerEcho)||centerEcho<1||centerEcho>Math.min(etl,matrix*slices))return "Center echo must fit in the echo train.";
    if(tr<=te*Math.min(etl,matrix*slices))return "TR must exceed the longest echo train duration.";
    return "";
  })();
  const [simulationLog,setSimulationLog]=useState("");
  async function exportSimulationLog(){
    try{
      const path=await saveDialog({defaultPath:"adelpha-simulation-error.txt"});
      if(path)await writeFile(path,new TextEncoder().encode(simulationLog));
    }catch(e){setError("Could not save log: "+String(e));}
  }
  async function chooseCustomSeq(){
    await task("Loading Pulseq file",async()=>{
      const path=await open({multiple:false,filters:[{name:"Pulseq",extensions:["seq"]}]});
      if(!path||typeof path!=="string")return;
      const bytes=await readFile(path);
      if(!bytes.length||bytes.length>8_000_000)throw Error("Choose a Pulseq file no larger than 8 MB.");
      let binary="";for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
      setCustomSeq({name:filename(path)??"sequence.seq",encoded:btoa(binary),id:Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),v=>v.toString(16).padStart(2,"0")).join("")});setInspection(undefined);setGeometryConfirmed(false);
    });
  }
  async function runAcquisition(inspect=false){
    if(!canAcquire||!input||!seg.runId||!model.record||!scanner)return;
    const {te,tr,fov,matrix,bw,slab,slices,etl,centerEcho}=acqSettings;
    const customSequence=sequenceSource==="custom";
    if(customSequence&&(!customSeq||(!inspect&&!geometryConfirmed)))return;
    if(acquisitionProblem){setError(acquisitionProblem);return;}
    setSimulationLog("");
    await task(inspect?"Inspecting Pulseq":"Running MRZero simulation",async()=>{
      const request:SubjectMr0Request={
        sequence:"tse_3D",b0_t:scanner.fieldT,scanner_hardware:scanner.hardware,
        gmax_mt_m:scanner.hardware.gradients.x.max_mt_m,inhomogeneity_ppm:scanner.hardware.inhomogeneity_ppm,
        te_ms:customSequence?20:te,tr_ms:customSequence?2000:tr,flip_deg:90,averages:1,matrix,fov_mm:fov,total_bandwidth_hz:customSequence?8000:bw,etl:customSequence?8:etl,slices,slab_fov_mm:slab,center_echo:customSequence?4:centerEcho,
        orientation:"Axial",trajectory:"Cartesian",
        subject_model:{subject:saved,sha256:input.sha256,seg_run:seg.runId!,tissue_run:model.record!.run,level:runLevel==="all"?"L0":runLevel},
        ...(customSequence?{custom_seq_b64:customSeq!.encoded}:{})
      };
      if(inspect){
        try{setInspection(await inspectSubjectMr0(request));}
        catch(e){setSimulationLog(`${new Date().toISOString()} · Pulseq inspection\n${JSON.stringify({...request,custom_seq_b64:"[file bytes omitted]"},null,2)}\n\n${String(e)}`);throw e;}
        return;
      }
      const requested=runLevel==="all"?simulationLevels:[runLevel];
      // Remove the selected results before rerunning; never mix old and new batch results.
      setAcq(prev=>{
        const next={...(prev?.key===acqKey?prev.results:{})};
        for(const level of requested)delete next[level];
        return {key:acqKey,results:next};
      });
      setViewLevel(runLevel);setViewerTab("simulation");
      try{
        for(const level of requested){
          setActiveLevel(level);
          try{
            const result=await simulateSubjectMr0({...request,subject_model:{...request.subject_model,level}});
            if(!result.ok||result.level!==level||result.field_mT!==model.record!.field_mT||result.matrix!==matrix||result.slices!==slices||(result.image?(result.image.depth!==slices||result.image.width!==matrix||result.image.height!==matrix||result.image.values.length!==matrix*matrix*slices):!customSequence||result.trajectory!=="raw"))throw Error("Unexpected subject acquisition result.");
            setAcq(prev=>({key:acqKey,results:{...(prev?.key===acqKey?prev.results:{}),[level]:result}}));
          }catch(e){
            const log=`${new Date().toISOString()} · ${level} · MRZero simulation\n${JSON.stringify({...request,custom_seq_b64:request.custom_seq_b64?"[file bytes omitted]":undefined,subject_model:{...request.subject_model,level}},null,2)}\n\n${String(e)}`;
            setSimulationLog(log);
            throw Error(`${level}: ${String(e).split("\n")[0]}. Remaining batch levels not run; completed outputs retained.`);
          }
        }
      }finally{setActiveLevel(undefined);}
    });
  }
  const acquisitionPanel=<section className="seg-box">
    <strong>MRZero simulation</strong>
    <label>Simulation level<select value={runLevel} disabled={Boolean(busy)} onChange={e=>setRunLevel(e.target.value as SubjectSimulationLevel|"all")}><option value="all">All available levels (L0–L3)</option>{simulationLevels.map(l=><option key={l} value={l}>{l} · {levelLabels[l]}</option>)}<option disabled value="L4">L4 · Multi-component (pending)</option></select></label>
    <label>Sequence source<select value={sequenceSource} disabled={Boolean(busy)} onChange={e=>{setSequenceSource(e.target.value as "builtin"|"custom");setInspection(undefined);setGeometryConfirmed(false);}}><option value="builtin">Built-in 3D Turbo Spin-Echo</option><option value="custom">Custom Pulseq (.seq)</option></select></label>
    <p>{sequenceSource==="builtin"?"Axial 3D Cartesian TSE · 90° excitation / 180° refocusing · 1 average.":"File controls RF, timing and ADC. Confirm the axial phantom geometry; only complete compatible 3D Cartesian trajectories are reconstructed."} Ideal B0/B1, single coil; no receiver noise or registration.</p>
    {sequenceSource==="custom"&&<><button type="button" disabled={Boolean(busy)} onClick={()=>void chooseCustomSeq()}>Browse .seq…</button><p>{customSeq?.name??"No Pulseq file selected"}</p><button type="button" disabled={!canAcquire||!customSeq||Boolean(acquisitionProblem)} onClick={()=>void runAcquisition(true)}>Inspect Pulseq</button>{inspection&&<p>Timing and scanner waveform limits passed · {inspection.adc_samples} ADC samples · {inspection.duration_s.toFixed(2)} s · {inspection.trajectory==="raw"?"Raw signal only":"Complete 3D Cartesian grid"} · peak B1 {inspection.peak_b1_ut.toFixed(2)} µT{inspection.declared_fov_mm&&` · declared FOV ${inspection.declared_fov_mm.join(" × ")} mm`}{inspection.geometry_warning&&` · ${inspection.geometry_warning}`}</p>}</>}
    {!model.record?<p>Generate tissue maps first.</p>:!fieldMatch?<p>Regenerate tissue maps at the active scanner field before acquisition.</p>:<p>Field: {model.record.field_mT} mT · quantitative phantom ready</p>}
    <fieldset disabled={Boolean(busy)}>
      {([["te","Echo spacing (ms)"],["tr","Acquisition TR (ms)"],["fov","Acquisition FOV (mm)"],["matrix","Acquisition matrix"],["bw","Acquisition bandwidth (Hz)"],["slab","Slab FOV (mm)"],["slices","Partitions"],["etl","Echo train length"],["centerEcho","Center echo index"]] as const).filter(([key])=>sequenceSource==="builtin"||["fov","matrix","slab","slices"].includes(key)).map(([key,label])=>
        <label key={key}>{sequenceSource==="custom"&&key==="matrix"?"Phantom / candidate reconstruction matrix":label}<input type="number" value={String(acqSettings[key])} onChange={e=>{setAcqSettings(v=>({...v,[key]:e.target.valueAsNumber}));setInspection(undefined);setGeometryConfirmed(false);}}/></label>)}
    </fieldset>
    <p>{sequenceSource==="builtin"?`Nominal effective TE: ${acqSettings.te*acqSettings.centerEcho} ms · `:"Confirmed phantom grid · "}voxel: {(acqSettings.fov/acqSettings.matrix).toFixed(2)} × {(acqSettings.fov/acqSettings.matrix).toFixed(2)} × {(acqSettings.slab/acqSettings.slices).toFixed(2)} mm</p>
    {sequenceSource==="custom"&&<label><input type="checkbox" checked={geometryConfirmed} disabled={Boolean(busy)} onChange={e=>setGeometryConfirmed(e.target.checked)}/> I confirm the axial phantom FOV and matrix match the intended simulation geometry.</label>}
    {scanner&&<details><summary>Scanner hardware limits (read-only)</summary>
      <p>{scanner.label} · {scanner.fieldT*1000} mT</p>
      {(["x","y","z"] as const).map(axis=><p key={axis}>{axis.toUpperCase()}: {scanner.hardware.gradients[axis].max_mt_m} mT/m · {scanner.hardware.gradients[axis].slew_t_m_s} T/m/s</p>)}
      <p>Max B₁⁺: {scanner.hardware.rf.max_b1_ut} µT · {scanner.hardware.rf.tx_channels} TX / {scanner.hardware.rf.rx_channels} RX (simulation uses one coil)</p>
    </details>}
    {acqResult&&<p>Saved acquisition: <code style={{overflowWrap:"anywhere"}}>{acqResult.output_folder}</code></p>}
  </section>;
  const acquisitionAction=<>{acquisitionProblem&&<p className="mr0-error" role="alert">{acquisitionProblem}</p>}{voxels>131072&&voxels<=1048576&&<small>Large volume ({voxels.toLocaleString()} voxels): simulation may be slow or exhaust worker memory.</small>}{simulationLog&&<details open><summary>Simulation error log</summary><pre style={{whiteSpace:"pre-wrap",maxHeight:180,overflow:"auto",userSelect:"text"}}>{simulationLog}</pre><button type="button" onClick={()=>void exportSimulationLog()}>Save error log…</button></details>}<button type="button" className="mr0-run" disabled={!canAcquire||Boolean(acquisitionProblem)||(sequenceSource==="custom"&&(!customSeq||!geometryConfirmed))} onClick={()=>void runAcquisition()}>{busy==="Running MRZero simulation"?"Simulating acquisition…":runLevel==="all"?"Run all simulation levels":"Run simulation"}</button></>;
  const active = acquisitionVisible?undefined:showRef ? ref : modelVisible ? model.preview : input;
  // Completion is tied to real artifacts and the current acquisition configuration.
  // Viewing a different level or tab does not undo a completed stage.
  const loadTasks=["Restoring subject","Loading image","Changing subject","Finding images","Opening subject","Saving metadata","Saving copy"];
  const completedLevels=simulationLevels.filter(l=>Boolean(results[l]));
  type StepState="complete"|"running"|"pending"|"attention"|"unavailable";
  const steps:{name:string;state:StepState;detail:string}[]=[
    {name:"Load & inspect",state:loadTasks.includes(busy)?"running":error&&loadTasks.includes(failedTask)?"attention":input?"complete":"pending",
      detail:loadTasks.includes(busy)?busy:error&&loadTasks.includes(failedTask)?"Check dataset":input?(dirty?"Loaded · unsaved":"Loaded"):"Waiting"},
    {name:"Segment anatomy",state:["Checking FreeSurfer","Checking","Running"].includes(seg.status)?"running":["Setup required","Check result"].includes(seg.status)?"attention":seg.runId?"complete":"pending",
      detail:seg.status},
    {name:"Tissue properties",state:busy==="Preparing quantitative phantom"?"running":model.problem?"attention":model.ready&&fieldMatch&&!dirty?"complete":model.ready?"attention":"pending",
      detail:busy==="Preparing quantitative phantom"?"Preparing…":model.problem?"Check phantom":model.ready?(dirty?"Save metadata":fieldMatch?"Phantom ready":"Field mismatch"):"Pending"},
    {name:"Simulate acquisition",state:busy==="Running MRZero simulation"||busy==="Inspecting Pulseq"?"running":error&&["Running MRZero simulation","Inspecting Pulseq"].includes(failedTask)?"attention":completedLevels.length&&!dirty&&fieldMatch?"complete":"pending",
      detail:busy==="Running MRZero simulation"?`Running ${activeLevel??runLevel}…${runLevel==="all"?` (${completedLevels.length}/4 done)`:""}`:busy==="Inspecting Pulseq"?"Inspecting Pulseq":error&&["Running MRZero simulation","Inspecting Pulseq"].includes(failedTask)?"Check simulation":completedLevels.length&&!dirty&&fieldMatch?`${completedLevels.join(", ")} complete`:"Pending"},
    {name:"Validate reference",state:"unavailable",detail:ref?"Registration pending":"No reference"},
  ];
  const progress = (
    <ol className="ds-workflow" aria-label="Processing progress" aria-live="polite">
      {steps.map(({name,state,detail},i)=>(
        <li key={name} data-state={state} aria-current={state==="running"?"step":undefined}>
          <span className="ds-step-marker" aria-hidden="true">{state==="complete"?"✓":state==="attention"?"!":state==="unavailable"?"–":i+1}</span>
          <span className="ds-step-copy">
            <strong>{name}</strong>
            <small>{detail}</small>
          </span>
        </li>
      ))}
    </ol>
  );
  return {
    custom,
    acquisitionAction,
    editing,
    busy,
    guard,
    switchMode: (next: boolean) =>
      guard(() => {
        if (!next) detach();
        setCustom(next);
        edit(true);
      }),
    confirmation: pending && (
      <div
        className="ds ds-confirm"
        role="alertdialog"
        aria-label="Unsaved subject changes"
      >
        <strong>Discard unsaved subject changes?</strong>
        <div className="ds-row">
          <button type="button" onClick={() => prompt(null)}>
            Keep editing
          </button>
          <button
            type="button"
            onClick={() => {
              prompt(null);
              pending();
            }}
          >
            Discard and continue
          </button>
        </div>
      </div>
    ),
    summary: (
      <div className="ds ds-card">
        {error && <p role="alert">{error}</p>}
        <strong>{id}</strong>
        {input && <div>Input · {describe(input)}</div>}
        <div>Reference · {ref ? describe(ref) : "None"}</div>
        {seg.panel}
        {model.panel}
        {acquisitionPanel}
        <div className="ds-row">
          <button type="button" disabled={!!busy} onClick={() => edit(true)}>
            Manage dataset
          </button>
          <button
            type="button"
            disabled={!!busy}
            onClick={() =>
              guard(
                () =>
                  void task("Changing subject", async () => {
                    const p = await open({
                      multiple: false,
                      filters: [
                        {
                          name: "Subject or NIfTI",
                          extensions: ["json", "nii", "gz"],
                        },
                      ],
                    });
                    if (!p) return;
                    if (nii.test(p)) {
                      await choose(false, p);
                      setFiles([]);
                      edit(true);
                    } else await reopen(p);
                  }),
              )
            }
          >
            Change dataset
          </button>
        </div>
      </div>
    ),
    status:
      busy ||
      (error
        ? "Check dataset"
        : dirty
          ? "Unsaved changes"
          : saved
            ? "Metadata saved"
            : input
              ? "Preview ready"
              : "Select an image"),
    viewer: (
      <div className="mrzero-image-panel ds">
        <div className="ds-row">
          <h2>Dataset preview</h2>
          {input && (
            <button
              type="button"
              aria-pressed={viewerTab === "input"}
              onClick={() => {setInputMode("anatomy");show(false);}}
            >
              Input
            </button>
          )}
          {input && (
            <button
              type="button"
              disabled={!ref}
              aria-pressed={showRef}
              onClick={() => show(true)}
            >
              Reference
            </button>
          )}
          {input && <button type="button" aria-pressed={acquisitionVisible} onClick={()=>setViewerTab("simulation")}>Simulation</button>}
        </div>
        {progress}
        {viewerTab==="input"&&model.ready&&<label>Input display<select value={inputMode} onChange={e=>setInputMode(e.target.value as "anatomy"|"maps")}><option value="anatomy">Anatomy / segmentation</option><option value="maps">Baseline quantitative maps</option></select></label>}
        {viewerTab==="input"&&input&&<ScanMetadata scan={input} label="Input"/>}
        {showRef&&ref&&<ScanMetadata scan={ref} label="Reference"/>}
        {modelVisible && model.selector}
        {acquisitionVisible&&<label>Simulation result<select value={viewLevel} onChange={e=>setViewLevel(e.target.value as SubjectSimulationLevel|"all")}><option value="all">All levels · comparison</option>{simulationLevels.map(l=><option key={l} value={l}>{l} · {levelLabels[l]}{results[l]?" (complete)":" (not run)"}</option>)}<option disabled value="L4">L4 · Multi-component (pending)</option></select></label>}
        {acquisitionVisible ? (viewLevel==="all"?<ComparisonPreview key={acqKey} levels={simulationLevels} results={results} activeLevel={busy==="Running MRZero simulation"?activeLevel:undefined}/>:acqResult?(acqResult.image?<AcquisitionPreview key={acqResult.run} result={acqResult}/>:<div className="mrzero-placeholder">MRZero completed: {acqResult.adc_samples} complex ADC samples. No automatic reconstruction for this trajectory. Saved: {acqResult.output_folder}</div>):<div className="mrzero-placeholder">{busy||"No MRZero result for this level and acquisition configuration. Run simulation first. Previous runs remain on disk."}</div>) : active ? (
          <>
            <small>
              {filename(active.path)} · {modelVisible ? "Model grid" : "Native grid"} · No registration{" "}
              {showRef
                ? "· Reference only"
                : !modelVisible && seg.mask && seg.opacity > 0
                  ? "· Tissue overlay"
                  : ""}
            </small>
            <Preview
              key={active.sha256}
              scan={active}
              positions={positions.current}
              mask={showRef || modelVisible ? undefined : seg.mask}
              opacity={seg.opacity}
            />
          </>
        ) : (
          <div className="mrzero-placeholder">
            {busy || (modelVisible ? model.problem || (model.ready ? "Loading model output…" : "Prepare quantitative phantom first.") : "Select a NIfTI file or subject folder to inspect the anatomy.")}
          </div>
        )}
      </div>
    ),
    panel: (
      <div className="ds">
        <p>
          Choose one 3D .nii or .nii.gz image. Optionally add the same subject’s
          low-field scan. Confirm the suggested fields and contrasts.
        </p>
        <fieldset disabled={!!busy || !!pending}>
          <button
            type="button"
            onClick={() => guard(() => void task("Finding images", folder))}
          >
            Browse subject folder…
          </button>
          <button
            type="button"
            onClick={() =>
              guard(
                () =>
                  void task("Opening subject", async () => {
                    const path = await open({
                      multiple: false,
                      filters: [
                        { name: "Adelpha subject", extensions: ["json"] },
                      ],
                    });
                    if (path) await reopen(path);
                  }),
              )
            }
          >
            Open subject.json…
          </button>
          {picker(false)}
          {input && (
            <>
              <label>
                Subject ID
                <input
                  value={id}
                  onChange={(e) => {
                    setId(e.target.value);
                    reset();
                  }}
                />
              </label>
              {picker(true)}
            </>
          )}
        </fieldset>
        {seg.panel}
        {model.panel}
      </div>
    ),
    actions: (
      <div className="ds">
        {error && (
          <p role="alert" className="mr0-error">
            {error}
          </p>
        )}
        {saved && (
          <p role="status">
            {dirty ? "Editing" : "Saved"} {saved}
          </p>
        )}
        <small>
          {saved
            ? "Save changes updates this file and keeps a .bak copy. Save as creates a separate subject."
            : "Choose an output folder outside Git. The new subject.json contains local paths and checksums."}
        </small>
        <button
          type="button"
          className="mr0-run"
          disabled={!ready || !!busy || !dirty}
          onClick={() => void task("Saving metadata", () => save())}
        >
          {saved ? (dirty ? "Save changes" : "✓ Saved") : "Save subject…"}
        </button>
        <div className="ds-row">
          {saved && (
            <button
              type="button"
              disabled={!ready || !!busy}
              onClick={() => void task("Saving copy", () => save(true))}
            >
              Save as…
            </button>
          )}
          <button
            type="button"
            disabled={!!busy || dirty}
            onClick={() => {
              if (input && saved) edit(false);
              else {
                detach();
                setCustom(false);
              }
            }}
          >
            Return to acquisition
          </button>
        </div>
      </div>
    ),
  };
}

function AcquisitionPreview({result}:{result:SubjectMr0Result}){
  const canvas=useRef<HTMLCanvasElement>(null);
  const {width,height,values}=result.image!;
  const depth=result.slices;
  const [slice,setSlice]=useState(Math.floor(depth/2));
  const peak=values.reduce((m,v)=>Math.max(m,v),0)||1;
  useEffect(()=>{
    const ctx=canvas.current?.getContext("2d");if(!ctx)return;
    const im=ctx.createImageData(width,height);
    for(let i=0;i<width*height;i++){const v=Math.round(255*values[slice*width*height+i]/peak);im.data.set([v,v,v,255],4*i);}
    ctx.putImageData(im,0,0);
  },[width,height,values,slice,peak]);
  return <><small>{result.level} · {result.field_mT} mT · MRZero reconstructed {width} × {height} × {depth} · scanner grid, unregistered{result.effective_te_ms!==null?` · nominal effective TE ${result.effective_te_ms} ms`:" · imported Pulseq"}</small>
    <div className="ds-stage" onWheel={e=>setSlice(s=>Math.min(depth-1,Math.max(0,s+Math.sign(e.deltaY))))}><canvas ref={canvas} width={width} height={height} aria-label="MRZero reconstructed image"/></div>
    <label>Acquisition slice {slice+1} of {depth}<input aria-label="Acquisition slice" type="range" min={1} max={depth} value={slice+1} onChange={e=>setSlice(+e.target.value-1)}/></label>
    <small>Saved: {result.output_folder}</small></>;
}

function ComparisonTile({result,level,slice,peak,running}:{result?:SubjectMr0Result;level:SubjectSimulationLevel;slice:number;peak:number;running:boolean}){
  const canvas=useRef<HTMLCanvasElement>(null);
  const image=result?.image;
  useEffect(()=>{
    if(!image)return;
    const ctx=canvas.current?.getContext("2d");if(!ctx)return;
    const {width,height,values}=image, im=ctx.createImageData(width,height);
    for(let i=0;i<width*height;i++){const v=Math.round(255*values[slice*width*height+i]/peak);im.data.set([v,v,v,255],4*i);}
    ctx.putImageData(im,0,0);
  },[image,slice,peak]);
  return <div className="ds-comparison-tile">
    <strong>{level} · {running?"Running…":result?"Complete":"Not run"}</strong>
    <div className="ds-stage">{image?<canvas ref={canvas} width={image.width} height={image.height} aria-label={level+" reconstructed image"}/>:<small>{result?`${result.adc_samples} complex ADC samples · raw only`:running?"Simulating…":"No result yet"}</small>}</div>
    {result&&<small title={result.output_folder}>Saved: {result.run}</small>}
  </div>;
}
function ComparisonPreview({levels,results,activeLevel}:{levels:SubjectSimulationLevel[];results:Partial<Record<SubjectSimulationLevel,SubjectMr0Result>>;activeLevel?:SubjectSimulationLevel}){
  const depth=levels.map(l=>results[l]?.slices).find(n=>n!==undefined)??1;
  const [slice,setSlice]=useState(0);
  useEffect(()=>setSlice(Math.floor(depth/2)),[depth]);
  const current=Math.min(depth-1,slice);
  const peak=levels.reduce((max,l)=>results[l]?.image?.values.reduce((m,v)=>Math.max(m,v),max)??max,0)||1;
  return <><small>Comparison · shared intensity window 0–{peak.toPrecision(4)} · unregistered scanner grid</small>
    <div className="ds-comparison" onWheel={e=>setSlice(s=>Math.min(depth-1,Math.max(0,s+Math.sign(e.deltaY))))}>
      {levels.map(l=><ComparisonTile key={l} result={results[l]} level={l} slice={current} peak={peak} running={activeLevel===l}/>)}
    </div>
    <label>Shared slice {current+1} of {depth}<input aria-label="Comparison slice" type="range" min={1} max={depth} value={current+1} disabled={depth===1} onChange={e=>setSlice(+e.target.value-1)}/></label>
  </>;
}

function ScanMetadata({scan,label}:{scan:Scan;label:string}){
  const rows=scan.acquisitionMetadata??acquisitionMetadata({});
  const geometry=imageGeometry(scan.meta);
  return <details className="ds-metadata">
    <summary>{label} metadata · {rows.slice(0,3).map(r=>r.label+": "+r.value).join(" · ")} · FOV: {geometry[2].value}</summary>
    <p>Selected field: {scan.field||"Unknown"} T · contrast: {scan.contrast||"Unknown"}. Acquisition values from adjacent JSON if present. Image geometry is reconstructed geometry, not necessarily the prescribed acquisition matrix/FOV. Missing values are not inferred.</p>
    <dl>{[...rows,...geometry].map(r=><div key={r.label}><dt>{r.label}</dt><dd>{r.value} <small>({r.source})</small></dd></div>)}</dl>
    {scan.headerInfo?.description&&<p>NIfTI description: {scan.headerInfo.description}</p>}
    {scan.headerInfo?.temporalUnit&&scan.headerInfo.temporalSpacing>0&&<p>NIfTI temporal spacing: {scan.headerInfo.temporalSpacing} {scan.headerInfo.temporalUnit} (not necessarily acquisition TR).</p>}
  </details>;
}
