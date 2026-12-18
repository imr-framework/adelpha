import { rankRuns, rankableMetrics, metricDirection, type MetricRun } from "./comparisonRanking";
import { invoke } from "@tauri-apps/api/core";
import { simulateSubjectMr0, inspectSubjectMr0, type SubjectMr0Request, type SubjectSimulationLevel, type SubjectSeqInspection, type SubjectMr0Result } from "../mri/api";
import type { ScannerHardware } from "../../desktop/dtamRuntime";
import { useTissueModel } from "./TissueModel";
import { overlay, useSynthSeg } from "./SynthSeg";
import { useProjectState } from "./ProjectPersistence";
import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { open, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { acquisitionMetadata, imageGeometry, type MetadataRow } from "./datasetMetadata";
import { readFile, writeFile, readDir, mkdir } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import {
  fields,
  contrasts,
  plane,
  radiologicalPlane,
  scannerAxialPlane,
  readComparisonFloat,
  comparisonDisplayPeak,
  displayByte,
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
    const rgba = mask ? overlay(scan, slice, mask, opacity) : plane(scan, slice);
    img.data.set(orientation === "Unknown" ? rgba : radiologicalPlane(rgba, w, h));
    ctx.putImageData(img, 0, 0);
  }, [scan, slice, w, h, mask, opacity, orientation]);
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
            : "R ←   A ↑ · P ↓   → L"}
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
    [viewerTab, setViewerTab] = useState<"input" | "reference" | "simulation" | "validation">("input");
  const show = (reference: boolean) => setViewerTab(reference ? "reference" : "input");
  const [id, setId] = useState(""),
    [busy, setBusy] = useState(""),
    [error, setError] = useState(""),
    [saved, setSaved] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [failedTask,setFailedTask]=useState("");


  const [degradation, setDegradation] = useProjectState("acquisition.t2wDegradation", false);
  const [noiseDir, setNoiseDir] = useState("");
  const [targetFieldMt, setTargetFieldMt] = useState("47");
  const [assumedSnr, setAssumedSnr] = useState("");
  const [psfScale, setPsfScale] = useState("1");
  const [targetSpacing, setTargetSpacing] = useState(["1.72", "1.72", "5.00"]);
  const [degraded, setDegraded] = useState<{ key: string; scan: Scan; pair?: DegradationPair }>();
  const degradationKey = JSON.stringify([saved, input?.sha256, ref?.sha256, targetSpacing, noiseDir, targetFieldMt, assumedSnr, psfScale]);
  const dirty = Boolean(input && (!base || !saved || !matches()));
  const degradedScan = degraded?.key === degradationKey && !dirty ? degraded.scan : undefined;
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
  type DicomSeries = { uid: string; number: string; description: string; frames: number; instances: number };
  const [dicom, setDicom] = useState<{ folder: string; series: DicomSeries[] }>();
  const [dicomUid, setDicomUid] = useState("");
  async function inspectDicom() {
    const folder = await open({ directory: true, multiple: false });
    if (typeof folder !== "string") return;
    setDicom(undefined);
    setDicomUid("");
    const result = await invoke<{ series: DicomSeries[] }>("reference_validation", {
      subject: "", runs: null, dicomImport: { action: "list", folder },
    });
    setDicom({ folder, series: result.series });
  }
  async function convertDicom() {
    if (!dicom || !dicomUid) return;
    const destination = await open({ directory: true, multiple: false });
    if (typeof destination !== "string") return;
    const result = await invoke<{ path: string }>("reference_validation", {
      subject: "", runs: null,
      dicomImport: { action: "convert", folder: dicom.folder, uid: dicomUid,
        destination },
    });
    await choose(false, result.path);
    setFiles([]);
    setDegradation(true);
    setDicom(undefined);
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
          {!reference && <button type="button" disabled={!!busy}
            onClick={() => void task("Inspecting DICOM folder", inspectDicom)}>Browse DICOM folder…</button>}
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
        {!reference && dicom && <div className="ds-row">
          {dicom.series.length ? <>
            <label>MR series
              <select value={dicomUid} onChange={event => setDicomUid(event.target.value)}>
                <option value="">Select the structural T2w series…</option>
                {dicom.series.map(series => <option key={series.uid} value={series.uid}>
                  {series.number && `#${series.number} · `}{series.description || "Unnamed series"} · {series.frames} frames
                </option>)}
              </select>
            </label>
            <button type="button" disabled={!!busy || !dicomUid}
              onClick={() => guard(() => void task("Converting DICOM series", convertDicom))}>Convert selected series…</button>
          </> : <small>No MR series found. Choose a folder containing DICOM files with MR series headers.</small>}
        </div>}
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
  const validationVisible = viewerTab === "validation";
  const [registration, setRegistration] = useState<RegistrationResult>();
  const [validationProgress,setValidationProgress]=useState<ValidationProgress>("pending");
  useEffect(() => {setRegistration(undefined);setValidationProgress("pending");}, [saved, input?.sha256, ref?.sha256]);

  const [inputMode,setInputMode]=useState<"anatomy"|"maps">("anatomy");
  useEffect(()=>setInputMode("anatomy"),[input?.sha256,saved]);
  const modelVisible = !degradation && viewerTab === "input" && inputMode==="maps";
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
    {saved && <section aria-label="Acquisition output locations">
      <strong>Acquisition output locations</strong>
      <p>Subject directory (all previous acquisitions remain here): <code className="ds-output-path">{saved.slice(0,-"subject.json".length)}</code></p>
      {simulationLevels.map(level => results[level] && <p key={level}>{level} · Saved acquisition: <code className="ds-output-path">{results[level]!.output_folder}</code></p>)}
    </section>}
  </section>;
  const acquisitionAction=<>{acquisitionProblem&&<p className="mr0-error" role="alert">{acquisitionProblem}</p>}{voxels>131072&&voxels<=1048576&&<small>Large volume ({voxels.toLocaleString()} voxels): simulation may be slow or exhaust worker memory.</small>}{simulationLog&&<details open><summary>Simulation error log</summary><pre style={{whiteSpace:"pre-wrap",maxHeight:180,overflow:"auto",userSelect:"text"}}>{simulationLog}</pre><button type="button" onClick={()=>void exportSimulationLog()}>Save error log…</button></details>}<button type="button" className="mr0-run" disabled={!canAcquire||Boolean(acquisitionProblem)||(sequenceSource==="custom"&&(!customSeq||!geometryConfirmed))} onClick={()=>void runAcquisition()}>{busy==="Running MRZero simulation"?"Simulating acquisition…":runLevel==="all"?"Run all simulation levels":"Run simulation"}</button></>;
  const isT2w = (value?: string) => value === "T2w" || value === "T2w SPACE";
  const positive = (value: string) => Number.isFinite(Number(value)) && Number(value) > 0;
  const noiseEnabled = Boolean(ref || assumedSnr.trim());
  const t1Smoke = !ref && input?.contrast === "T1w";
  const degradationReady = Boolean(saved && !dirty && !busy &&
    (isT2w(input?.contrast) || t1Smoke) &&
    (ref ? isT2w(ref.contrast) : positive(targetFieldMt) && (!noiseEnabled || positive(assumedSnr))) &&
    targetSpacing.every(positive) && psfScale.trim() && Number.isFinite(Number(psfScale)) && Number(psfScale) >= 0);
  const methodSelector = <label>Simulation method
    <select value={degradation ? "degradation" : "mrzero"} disabled={!!busy} onChange={event => {
      setDegradation(event.target.value === "degradation");
      setInputMode("anatomy");
      setRegistration(undefined);
      setValidationProgress("pending");
    }}>
      <option value="mrzero">Tissue properties + MRzero</option>
      <option value="degradation">T2w degradation (LFsim)</option>
    </select>
  </label>;
  const degradationPanel = <section className="seg-box">
    <div className="ds-row">
      {targetSpacing.map((value, axis) => <label key={axis}>{"XYZ"[axis]} spacing (mm)
        <input type="number" min="0.01" step="any" value={value} disabled={!!busy}
          onChange={event => setTargetSpacing(previous => previous.map((item, index) => index === axis ? event.target.value : item))}/>
      </label>)}
    </div>
    <label>Gaussian PSF multiplier
      <input type="number" min="0" step="0.1" value={psfScale} disabled={!!busy}
        onChange={event => setPsfScale(event.target.value)}/>
    </label>
    <small>1 uses the baseline blur. 0 turns off the Gaussian before resampling.</small>
    {!ref && <div className="ds-row">
      <label>Target field (mT)<input type="number" min="0.01" step="any" value={targetFieldMt}
        disabled={!!busy} onChange={event => setTargetFieldMt(event.target.value)}/></label>
      <label>Assumed apparent SNR (optional)<input type="number" min="0.01" step="any" value={assumedSnr}
        disabled={!!busy} placeholder="Resolution only" onChange={event => setAssumedSnr(event.target.value)}/></label>
    </div>}
    {noiseEnabled && <><label>Kea noise folder (optional)
      <input value={noiseDir} disabled={!!busy} onChange={event => setNoiseDir(event.target.value)} placeholder="Complex Gaussian AWGN"/>
    </label>
    <button type="button" disabled={!!busy} onClick={() => void task("Choosing noise folder", async () => {
      const path = await open({ directory: true, multiple: false });
      if (typeof path === "string") setNoiseDir(path);
    })}>Browse noise folder…</button></>}
    <small>{ref ? "Apparent SNR is calibrated from the measured T2w reference." : "Leave assumed SNR blank for resolution-only degradation. Target field records the intended protocol."}</small>
    {t1Smoke && <small>T1w smoke test. The output retains the source contrast.</small>}
  </section>;
  const degradationAction = <button type="button" className="mr0-run" disabled={!degradationReady}
    onClick={() => void task("Running T2w degradation", async () => {
      const result = await invoke<{path: string; preview?: DegradationPreviewFiles}>("reference_validation", {
        subject: saved, runs: null, degrade: { resolution: targetSpacing.map(Number), noiseDir: noiseEnabled ? noiseDir.trim() || null : null,
          psfScale: Number(psfScale), targetFieldMt: Number(targetFieldMt), assumedSnr: assumedSnr.trim() ? Number(assumedSnr) : null },
      });
      const scan = await load(result.path);
      let pair: DegradationPair | undefined;
      if (result.preview) {
        const { input: sourcePath, simulation, shape, spacing } = result.preview;
        const [sourcePixels, simulationPixels] = await Promise.all([readFile(sourcePath), readFile(simulation)]);
        if ([sourcePixels, simulationPixels].some(bytes => bytes.length !== shape.reduce((a, b) => a * b, 1)))
          throw Error("Invalid degradation preview dimensions.");
        pair = { shape, spacing, sourcePixels, simulationPixels };
      }
      setDegraded({ key: degradationKey, scan, pair });
      setViewerTab("simulation");
    })}>{busy === "Running T2w degradation" ? "Degrading image…" : t1Smoke ? "Run T1w smoke test" : "Run T2w degradation"}</button>;
  const active = acquisitionVisible||validationVisible?undefined:showRef ? ref : modelVisible ? model.preview : input;
  // Completion is tied to real artifacts and the current acquisition configuration.
  // Viewing a different level or tab does not undo a completed stage.
  const loadTasks=["Restoring subject","Loading image","Changing subject","Finding images","Opening subject","Saving metadata","Saving copy"];
  const completedLevels=simulationLevels.filter(l=>Boolean(results[l]));
  type StepState="complete"|"running"|"pending"|"attention"|"unavailable";
  const validationTask=validationTasks.get(busy);
  const validationComplete=validationProgress==="metrics"||validationProgress==="archived";
  const steps:{name:string;state:StepState;detail:string}[]=[
    {name:"Load & inspect",state:loadTasks.includes(busy)?"running":error&&loadTasks.includes(failedTask)?"attention":input?"complete":"pending",
      detail:loadTasks.includes(busy)?busy:error&&loadTasks.includes(failedTask)?"Check dataset":input?(dirty?"Loaded · unsaved":"Loaded"):"Waiting"},
    ...(!degradation ? ([{name:"Segment anatomy",state:["Checking FreeSurfer","Checking","Running"].includes(seg.status)?"running":["Setup required","Check result"].includes(seg.status)?"attention":seg.runId?"complete":"pending",
      detail:seg.status},
    {name:"Tissue properties",state:busy==="Preparing quantitative phantom"?"running":model.problem?"attention":model.ready&&fieldMatch&&!dirty?"complete":model.ready?"attention":"pending",
      detail:busy==="Preparing quantitative phantom"?"Preparing…":model.problem?"Check phantom":model.ready?(dirty?"Save metadata":fieldMatch?"Phantom ready":"Field mismatch"):"Pending"},
    {name:"Simulate acquisition",state:busy==="Running MRZero simulation"||busy==="Inspecting Pulseq"?"running":error&&["Running MRZero simulation","Inspecting Pulseq"].includes(failedTask)?"attention":completedLevels.length&&!dirty&&fieldMatch?"complete":"pending",
      detail:busy==="Running MRZero simulation"?`Running ${activeLevel??runLevel}…${runLevel==="all"?` (${completedLevels.length}/4 done)`:""}`:busy==="Inspecting Pulseq"?"Inspecting Pulseq":error&&["Running MRZero simulation","Inspecting Pulseq"].includes(failedTask)?"Check simulation":completedLevels.length&&!dirty&&fieldMatch?`${completedLevels.join(", ")} complete`:"Pending"},
    ] as {name:string;state:StepState;detail:string}[]) : [{name:t1Smoke?"Degrade T1w (smoke test)":"Degrade T2w",
      state:(busy==="Running T2w degradation"?"running":error&&failedTask==="Running T2w degradation"?"attention":degradedScan?"complete":"pending") as StepState,
      detail:busy==="Running T2w degradation"?"Running…":degradedScan?"Acquisition saved":!saved||dirty?"Save subject":"Check input contrast and settings"}]),
    {name:"Validate reference",
      state:validationTask?"running":dirty&&ref?"attention":validationComplete?"complete":registration||validationProgress==="comparison"?"attention":"unavailable",
      detail:validationTask??(dirty&&ref?"Save metadata":validationProgress==="archived"?"Baseline archive saved":validationProgress==="metrics"?"Metrics ready":validationProgress==="comparison"?"Comparison ready · metrics pending":registration?"Review alignment":ref?"Registration pending":"No reference")},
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
    acquisitionAction: degradation ? degradationAction : acquisitionAction,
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
        {methodSelector}
        {degradation ? degradationPanel : <>{seg.panel}{model.panel}{acquisitionPanel}</>}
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
          {input && <button type="button" aria-pressed={validationVisible} disabled={!saved||dirty||!ref} onClick={()=>setViewerTab("validation")}>Validation</button>}

        </div>
        {progress}
        {!degradation&&viewerTab==="input"&&model.ready&&<label>Input display<select value={inputMode} onChange={e=>setInputMode(e.target.value as "anatomy"|"maps")}><option value="anatomy">Anatomy / segmentation</option><option value="maps">Baseline quantitative maps</option></select></label>}
        {viewerTab==="input"&&input&&<ScanMetadata scan={input} label="Input"/>}
        {showRef&&ref&&<ScanMetadata scan={ref} label="Reference"/>}
        {modelVisible && model.selector}
        {!degradation&&acquisitionVisible&&<label>Simulation result<select value={viewLevel} onChange={e=>setViewLevel(e.target.value as SubjectSimulationLevel|"all")}><option value="all">All levels · comparison</option>{simulationLevels.map(l=><option key={l} value={l}>{l} · {levelLabels[l]}{results[l]?" (complete)":" (not run)"}</option>)}<option disabled value="L4">L4 · Multi-component (pending)</option></select></label>}
        {saved&&ref&&<div style={{display:validationVisible?"contents":"none"}}><ValidationPreview key={saved+":"+input?.sha256+":"+ref.sha256+":"+degradation} degradation={degradation} inputLabel={sourceLabel(input)} subject={saved} reference={ref} busy={busy} dirty={dirty} task={task} onRegistration={setRegistration} onProgress={setValidationProgress}/></div>}
        {validationVisible ? null : acquisitionVisible && degradation ? (degradedScan ? (degraded?.pair ? <DegradationPairPreview key={degradedScan.path} pair={degraded.pair} inputLabel={sourceLabel(input)} simulationLabel={t1Smoke ? "T1w degradation smoke test" : "Simulated T2w degradation"}/> : <Preview scan={degradedScan} positions={positions.current} opacity={0}/>) : <div className="mrzero-placeholder">{busy || "Run T2w degradation to preview the result."}</div>) : acquisitionVisible ? (viewLevel==="all"?<ComparisonPreview key={acqKey} levels={simulationLevels} results={results} activeLevel={busy==="Running MRZero simulation"?activeLevel:undefined}/>:acqResult?(acqResult.image?<AcquisitionPreview key={acqResult.run} result={acqResult}/>:<div className="mrzero-placeholder">MRZero completed: {acqResult.adc_samples} complex ADC samples. No automatic reconstruction for this trajectory. Saved: {acqResult.output_folder}</div>):<div className="mrzero-placeholder">{busy||"No MRZero result for this level and acquisition configuration. Run simulation first. Previous runs remain on disk."}</div>) : active ? (
          <>
            <small>
              {filename(active.path)} · {modelVisible ? "Model grid" : "Native grid"} · No registration{" "}
              {showRef
                ? "· Reference only"
                : !degradation && !modelVisible && seg.mask && seg.opacity > 0
                  ? "· Tissue overlay"
                  : ""}
            </small>
            <Preview
              key={active.sha256}
              scan={active}
              positions={positions.current}
              mask={degradation || showRef || modelVisible ? undefined : seg.mask}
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
        {methodSelector}
        {degradation ? degradationPanel : <>{seg.panel}{model.panel}</>}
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
    im.data.set(scannerAxialPlane(values,width,height,slice,peak));
    ctx.putImageData(im,0,0);
  },[width,height,values,slice,peak]);
  return <><small>{result.level} · {result.field_mT} mT · MRZero reconstructed {width} × {height} × {depth} · scanner grid, unregistered{result.effective_te_ms!==null?` · nominal effective TE ${result.effective_te_ms} ms`:" · imported Pulseq"}</small>
    <div className="ds-stage" onWheel={e=>setSlice(s=>Math.min(depth-1,Math.max(0,s+Math.sign(e.deltaY))))}><canvas ref={canvas} width={width} height={height} style={{width:"min(100cqw, "+100*width/height+"cqh)",aspectRatio:String(width/height),maxHeight:"none"}} aria-label="MRZero reconstructed image"/></div>
    <label>Acquisition slice {slice+1} of {depth}<input aria-label="Acquisition slice" type="range" min={1} max={depth} value={slice+1} onChange={e=>setSlice(+e.target.value-1)}/></label>
    <small>R ← A ↑ · P ↓ → L · scanner grid</small>
    <small className="ds-output-path">Saved: {result.output_folder}</small></>;
}

function ComparisonTile({result,level,slice,peak,running}:{result?:SubjectMr0Result;level:SubjectSimulationLevel;slice:number;peak:number;running:boolean}){
  const canvas=useRef<HTMLCanvasElement>(null);
  const image=result?.image;
  useEffect(()=>{
    if(!image)return;
    const ctx=canvas.current?.getContext("2d");if(!ctx)return;
    const {width,height,values}=image, im=ctx.createImageData(width,height);
    im.data.set(scannerAxialPlane(values,width,height,slice,peak));
    ctx.putImageData(im,0,0);
  },[image,slice,peak]);
  return <div className="ds-comparison-tile">
    <strong>{level} · {running?"Running…":result?"Complete":"Not run"}</strong>
    <div className="ds-stage">{image?<canvas ref={canvas} width={image.width} height={image.height} style={{width:"min(100cqw, "+100*image.width/image.height+"cqh)",aspectRatio:String(image.width/image.height),maxHeight:"none"}} aria-label={level+" reconstructed image"}/>:<small>{result?`${result.adc_samples} complex ADC samples · raw only`:running?"Simulating…":"No result yet"}</small>}</div>
    {image&&<small>R ← A ↑ · P ↓ → L</small>}
    {result&&<small className="ds-output-path" title={result.output_folder}>Saved: {result.output_folder}</small>}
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
  const missingBasics=rows.slice(0,3).filter(r=>r.value==="Not available"||r.value==="Unrecognized value");
  return <details className="ds-metadata">
    <summary>{label} metadata · {rows.slice(0,3).map(r=>r.label+": "+r.value).join(" · ")} · FOV: {geometry[2].value}{missingBasics.length>0&&" · Acquisition details incomplete"}</summary>
    <p>Selected field: {scan.field||"Unknown"} T · contrast: {scan.contrast||"Unknown"}. Acquisition values from adjacent JSON if present. Image geometry is reconstructed geometry, not necessarily the prescribed acquisition matrix/FOV. Missing values are not inferred.</p>
    {missingBasics.length>0&&<p role="note"><strong>Acquisition metadata incomplete:</strong> {missingBasics.map(r=>r.label).join(", ")}. A NIfTI image alone may not contain the basic acquisition parameters. Obtain missing parameters (where applicable) from the associated published literature, dataset protocol or original acquisition records before making meaningful comparisons with measured low-field MRI. Do not assume values from the image geometry.</p>}
    <dl>{[...rows,...geometry].map(r=><div key={r.label}><dt>{r.label}</dt><dd>{r.value} <small>({r.source})</small></dd></div>)}</dl>
    {scan.headerInfo?.description&&<p>NIfTI description: {scan.headerInfo.description}</p>}
    {scan.headerInfo?.temporalUnit&&scan.headerInfo.temporalSpacing>0&&<p>NIfTI temporal spacing: {scan.headerInfo.temporalSpacing} {scan.headerInfo.temporalUnit} (not necessarily acquisition TR).</p>}
  </details>;
}


type SavedAcquisition = {shape?:number[];method?:string;run:string;level:string;folder:string;matrix:number;slices:number;field_mT:number;te_ms:number|null;tr_ms:number|null;tissue_run:string|null;affine:number[][]};
type AcquisitionHistory = {runs:SavedAcquisition[];skipped:{run:string;reason:string}[]};
type RegistrationResult = {run:string;folder:string;reference_path:string;selected_runs:string[];status:string;stages?:{spacing_mm:number;cost_before:number;cost_after:number}[]};
type ReviewRecord = {registration:RegistrationResult;folder:string;shape:[number,number,number];spacing:number[];rotation_xyz_deg:number[];center_displacement_mm:number[];reference_fov_before_percent:number;reference_fov_after_percent:number;files:Record<"fixed"|"before"|"after",string>};
type ReviewImages = {record:ReviewRecord;fixed:Uint8Array;before:Uint8Array;after:Uint8Array};
function RegistrationReview({review}:{review:ReviewImages}){
  const {shape:[w,h,d],rotation_xyz_deg,center_displacement_mm,reference_fov_before_percent,reference_fov_after_percent}=review.record;
  const [slice,setSlice]=useState(Math.floor(d/2));
  const [overlaySource,setOverlaySource]=useState<"before"|"after">("after");
  const [opacity,setOpacity]=useState(.5);
  const [layout,setLayout]=useState<"four"|"pair"|"single">("four");
  const [single,setSingle]=useState<"fixed"|"before"|"after"|"overlay">("after");
  const [pair,setPair]=useState<"fixed-after"|"before-after"|"after-overlay">("fixed-after");
  const [expanded,setExpanded]=useState(false);
  useEffect(()=>{
    if(!expanded)return;
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape")setExpanded(false);};
    window.addEventListener("keydown",escape);
    return ()=>window.removeEventListener("keydown",escape);
  },[expanded]);
  const visible=layout==="four"?["fixed","before","after","overlay"]:layout==="single"?[single]:pair.split("-");
  const ratio=(w*review.record.spacing[0])/(h*review.record.spacing[1]);
  const describe=(v:number[])=>v.map(x=>x.toFixed(2)).join(", ");
  const content=<section className={"ds ds-review"+(expanded?" ds-review-expanded":"")} aria-label="Registration image review" role={expanded?"dialog":undefined} aria-modal={expanded?true:undefined}>
    <div className="ds-review-toolbar">
      <label>Image layout<select aria-label="Review image layout" value={layout} onChange={e=>setLayout(e.target.value as typeof layout)}><option value="single">1 image</option><option value="pair">2 × 1</option><option value="four">2 × 2</option></select></label>
      {layout==="single"&&<label>Image<select aria-label="Review image" value={single} onChange={e=>setSingle(e.target.value as typeof single)}><option value="fixed">Fixed anatomy</option><option value="before">Reference before</option><option value="after">Reference after</option><option value="overlay">Anatomical overlay</option></select></label>}
      {layout==="pair"&&<label>Image pair<select aria-label="Review image pair" value={pair} onChange={e=>setPair(e.target.value as typeof pair)}><option value="fixed-after">Fixed + registered</option><option value="before-after">Before + after</option><option value="after-overlay">Registered + overlay</option></select></label>}
      <button type="button" onClick={()=>setExpanded(v=>!v)}>{expanded?"Exit expanded review":"Expand image review"}</button>
    </div>
    <small>Common acquisition grid · {w} × {h} × {d} · before = identity world transform; after = saved rigid transform. Display windows are shared across reference views.</small>
    <details className="ds-metadata"><summary>Rigid transform and coverage diagnostics</summary>
      <p>Fixed → reference rotation X/Y/Z (degrees): {describe(rotation_xyz_deg)}</p>
      <p>Fixed → reference grid-center displacement (mm): {describe(center_displacement_mm)}</p>
      <p>Reference FOV coverage of comparison grid: before {reference_fov_before_percent.toFixed(1)}% · after {reference_fov_after_percent.toFixed(1)}%. This is not brain-mask Dice.</p>
      {review.record.registration.stages?.map(stage=><p key={stage.spacing_mm}>Optimizer objective ({stage.spacing_mm} mm sampling): {stage.cost_before.toFixed(4)} → {stage.cost_after.toFixed(4)} (lower is better within stage, not independent accuracy).</p>)}
      <p>Rigid spatial transform only, not B0/B1 or a deformable field. Review anatomical boundaries; independent reference brain masks are required for Dice.</p>
    </details>
    <div className={"ds-comparison ds-review-grid ds-review-"+layout} onWheel={e=>setSlice(s=>Math.min(d-1,Math.max(0,s+Math.sign(e.deltaY))))}>
      {visible.includes("fixed")&&<ReviewTile label="Fixed anatomy" data={review.fixed} w={w} h={h} slice={slice} ratio={ratio}/>}
      {visible.includes("before")&&<ReviewTile label="Reference before registration" data={review.before} w={w} h={h} slice={slice} ratio={ratio}/>}
      {visible.includes("after")&&<ReviewTile label="Reference after registration" data={review.after} w={w} h={h} slice={slice} ratio={ratio}/>}
      {visible.includes("overlay")&&<ReviewTile label="Anatomical overlay" data={review.fixed} other={review[overlaySource]} opacity={opacity} w={w} h={h} slice={slice} ratio={ratio}/>}
    </div>
    <div className="ds-row">
      <label>Review slice {slice+1} of {d}<input aria-label="Review slice" type="range" min={1} max={d} value={slice+1} onChange={e=>setSlice(+e.target.value-1)}/></label>
      <label>Overlay reference<select value={overlaySource} onChange={e=>setOverlaySource(e.target.value as "before"|"after")}><option value="before">Before</option><option value="after">After</option></select></label>
      <label>Overlay blend<input aria-label="Overlay blend" type="range" min={0} max={1} step={.05} value={opacity} onChange={e=>setOpacity(+e.target.value)}/></label>
    </div>
    <small>Overlay: fixed anatomy red · measured reference cyan. Different tissue contrasts can produce color differences even with correct alignment.</small>
  </section>;
  return expanded?createPortal(content,document.body):content;
}
function ReviewTile({label,data,other,opacity=.5,w,h,slice,ratio,clim}:{label:string;data:Uint8Array|Float32Array;other?:Uint8Array;opacity?:number;w:number;h:number;slice:number;ratio:number;clim?:[number,number]}){
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const ctx=canvas.current?.getContext("2d");if(!ctx)return;
    const im=ctx.createImageData(w,h);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const src=slice*w*h+(h-1-y)*w+(w-1-x), dest=4*(y*w+x), a=clim?displayByte(data[src],clim[0],clim[1]):data[src], b=other?.[src]??0;
      im.data.set(other?[a*(1-opacity),b*opacity,b*opacity,255]:[a,a,a,255],dest);
    }
    ctx.putImageData(im,0,0);
  },[data,other,opacity,w,h,slice,clim]);
  return <div className="ds-comparison-tile"><strong>{label}</strong><div className="ds-stage"><canvas ref={canvas} width={w} height={h} style={{width:"min(100cqw, "+100*ratio+"cqh)",aspectRatio:String(ratio),height:"auto",maxHeight:"none",objectFit:"contain"}} aria-label={label}/></div><small>R ← A ↑ · P ↓ → L</small></div>;
}

type DegradationPreviewFiles = { input: string; simulation: string; shape: [number, number, number]; spacing: number[] };
type DegradationPair = Pick<DegradationPreviewFiles, "shape" | "spacing"> & {
  sourcePixels: Uint8Array; simulationPixels: Uint8Array;
};

function sourceLabel(scan?: Scan) {
  return [scan?.field && scan.field + " T", "Input", scan?.contrast].filter(Boolean).join(" ");
}

function DegradationPairPreview({pair,inputLabel,simulationLabel}:{
  pair: DegradationPair; inputLabel: string; simulationLabel: string;
}) {
  const [w,h,d] = pair.shape;
  const ratio = w * pair.spacing[0] / (h * pair.spacing[1]);
  const [slice,setSlice] = useState(Math.floor(d/2));
  const [expanded,setExpanded] = useState(false);
  const content = <section className={"ds ds-review" + (expanded ? " ds-review-expanded" : "")}
    role={expanded ? "dialog" : undefined} aria-label="Input and simulation" aria-modal={expanded || undefined}>
    <div className="ds-review-toolbar">
      <small>Matched slices on the simulation grid · independent display windows</small>
      <button type="button" onClick={() => setExpanded(value => !value)}>{expanded ? "Exit expanded comparison" : "Expand comparison"}</button>
    </div>
    <div className="ds-comparison ds-review-grid ds-review-pair">
      <ReviewTile label={inputLabel} data={pair.sourcePixels} w={w} h={h} slice={slice} ratio={ratio}/>
      <ReviewTile label={simulationLabel} data={pair.simulationPixels} w={w} h={h} slice={slice} ratio={ratio}/>
    </div>
    <label>Comparison slice {slice+1} of {d}<input type="range" min={1} max={d} value={slice+1} onChange={event=>setSlice(Number(event.target.value)-1)}/></label>
  </section>;
  return expanded ? createPortal(content, document.body) : content;
}

type PreparedImage = {id:string;label:string;wm_median:number;preview:string;normalized:string};
type PreparedComparison = {registration?:string;method?: string;folder:string;run:string;shape:[number,number,number];spacing:number[];valid_grid_percent:number;brain_voxels:number;wm_voxels:number;display_peak:number;contrast_confirmed_by_user:string;images:PreparedImage[]};
type ComparisonData = {record:PreparedComparison;pixels:Record<string,Float32Array>;peaks:Record<string,number>};
type MetricReport={folder:string;comparison_folder?:string;residual_display_peak:number;results:MetricRun[]};
function ResidualTile({data,w,h,slice,ratio,peak,signed}:{data:Float32Array;w:number;h:number;slice:number;ratio:number;peak:number;signed:boolean}){
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const ctx=canvas.current?.getContext("2d");if(!ctx)return;
    const im=ctx.createImageData(w,h);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const v=data[slice*w*h+(h-1-y)*w+(w-1-x)], a=Math.min(255,Math.round(255*Math.abs(v)/peak));
      im.data.set(signed?(v>=0?[a,0,0,255]:[0,a,a,255]):[a,a,a,255],4*(y*w+x));
    }
    ctx.putImageData(im,0,0);
  },[data,w,h,slice,peak,signed]);
  const title=signed?"Signed residual (simulation − reference)":"Absolute residual";
  return <div className="ds-comparison-tile"><strong>{title}</strong><div className="ds-stage"><canvas ref={canvas} width={w} height={h} style={{width:"min(100cqw, "+100*ratio+"cqh)",aspectRatio:String(ratio),maxHeight:"none"}} aria-label={title}/></div><small>{signed?"Cyan: negative · Red: positive":"Black: zero · White: larger error"} · limit {peak.toPrecision(3)} normalized signal</small></div>;
}
type ValidationProgress="pending"|"comparison"|"metrics"|"archived";
const validationTasks=new Map([
  ["Registering reference","Registering…"],
  ["Reviewing saved registration","Opening registration…"],
  ["Preparing comparison","Preparing comparison…"],
  ["Opening saved comparison","Opening comparison…"],
  ["Computing comparison metrics","Computing metrics…"],
  ["Opening saved metrics","Opening metrics…"],
  ["Exporting baseline archive","Exporting archive…"],
]);

function PreparedComparisonPreview({comparison,subject,busy,task,onProgress,inputLabel}:{inputLabel:string;comparison:ComparisonData;subject:string;busy:string;task:(label:string,action:()=>Promise<void>)=>Promise<void>;onProgress:(progress:ValidationProgress)=>void}){
  const {record,pixels}=comparison;
  const [w,h,d]=record.shape;
  const ratio=w*record.spacing[0]/(h*record.spacing[1]);
  const [slice,setSlice]=useState(Math.floor(d/2));
  const [selected,setSelected]=useState(record.images[1].id);
  const [layout,setLayout]=useState<"pair"|"triple"|"single"|"batch">("pair");
  const [sourcePixels, setSourcePixels] = useState<Uint8Array>();
  const [sourceError, setSourceError] = useState("");
  async function changeLayout(next: typeof layout) {
    if (next !== "triple" || sourcePixels) { setLayout(next); return; }
    await task("Loading input comparison", async () => {
      setSourceError("");
      try {
        const review = await invoke<ReviewRecord>("reference_validation", {subject, runs:null, review:record.registration});
        const pixels = await readFile(review.files.fixed);
        if (review.shape.some((size, axis) => size !== record.shape[axis]) || pixels.length !== w*h*d)
          throw Error("Input preview dimensions differ from the comparison.");
        setSourcePixels(pixels);
        setLayout(next);
      } catch (error) { setSourceError(String(error)); }
    });
  }
  const [solo,setSolo]=useState<"simulation"|"reference">("simulation");
  const [expanded,setExpanded]=useState(false);
  useEffect(()=>{
    if(!expanded)return;
    const escape=(event:KeyboardEvent)=>{if(event.key==="Escape")setExpanded(false);};
    window.addEventListener("keydown",escape);
    return ()=>window.removeEventListener("keydown",escape);
  },[expanded]);
  const run=record.images.find(image=>image.id===selected)!;
  const [metrics,setMetrics]=useState<MetricReport>();
  const [residuals,setResiduals]=useState<Record<string,{signed:Float32Array;absolute:Float32Array}>>({});
  const [residualMode,setResidualMode]=useState<"images"|"signed"|"absolute">("images");
  const [metricError,setMetricError]=useState("");
  const [batchPage,setBatchPage]=useState(0);
  const [reportVisible,setReportVisible]=useState(false);
  const [rankingMetric,setRankingMetric]=useState("NRMSE");
  const [exportPath,setExportPath]=useState("");
  async function installReport(report:MetricReport){
    if(report.comparison_folder&&report.comparison_folder!==record.folder)throw Error("Open metrics from the currently prepared comparison.");
    if(report.results.map(item=>item.id).join("|")!==record.images.slice(1).map(item=>item.id).join("|"))throw Error("Metrics acquisition selection differs.");
    const entries=await Promise.all(report.results.map(async item=>{
      const signed=await readComparisonFloat(await readFile(await join(report.folder,item.signed)),record.shape);
      const absolute=await readComparisonFloat(await readFile(await join(report.folder,item.absolute)),record.shape);
      return [item.id,{signed,absolute}] as const;
    }));
    setResiduals(Object.fromEntries(entries));setMetrics(report);setExportPath("");
    setRankingMetric(rankableMetrics(report.results)[0]??"");
    onProgress("metrics");
  }
  const openMetrics=()=>void task("Opening saved metrics",async()=>{
    setMetricError("");
    try{
      const path=await open({multiple:false,filters:[{name:"Metrics JSON",extensions:["json"]}]});
      if(typeof path!=="string")return;
      await installReport(await invoke<MetricReport>("reference_validation",{subject,runs:null,savedMetrics:path}));
    }catch(error){setMetricError(String(error));throw error;}
  });
  const evaluate=()=>void task("Computing comparison metrics",async()=>{
    setMetricError("");
    try{
      const report=await invoke<MetricReport>("reference_validation",{subject,runs:null,metrics:await join(record.folder,"comparison.json")});
      await installReport(report);
    }catch(error){setMetricError(String(error));throw error;}
  });
  const exportBaseline=()=>{
    if(!metrics||!rankingMetric)return;
    void task("Exporting baseline archive",async()=>{
      setMetricError("");
      try{
        const destination=await saveDialog({defaultPath:"adelpha-baseline.zip",filters:[{name:"ZIP archive",extensions:["zip"]}]});
        if(!destination)return;
        const result=await invoke<{path:string}>("reference_validation",{
          subject,
          exportReport:{metricsPath:await join(metrics.folder,"metrics.json"),destination,metric:rankingMetric,direction:metricDirection(rankingMetric),slice},
        });
        setExportPath(result.path);
        onProgress("archived");
      }catch(error){setMetricError(String(error));throw error;}
    });
  };
  const currentMetrics=metrics?.results.find(item=>item.id===run.id);
  const fmt=(v:number|null|undefined)=>v==null?"—":v.toPrecision(5);
  const [windowMode,setWindowMode]=useState<"pair"|"reference"|"independent"|"manual">("pair");
  const pairPeak=layout==="batch"?Math.max(...Object.values(comparison.peaks)):Math.max(comparison.peaks.reference,comparison.peaks[run.id]);
  const [manualLow,setManualLow]=useState("0");
  const [manualHigh,setManualHigh]=useState(String(pairPeak));
  const low=Number(manualLow),high=Number(manualHigh);
  const validManual=manualLow.trim()!==""&&manualHigh.trim()!==""&&Number.isFinite(low)&&Number.isFinite(high)&&high>low;
  const shared:[number,number]=windowMode==="manual"&&validManual?[low,high]:[0,windowMode==="reference"?record.display_peak:pairPeak];
  const simClim:[number,number]=windowMode==="independent"?[0,comparison.peaks[run.id]]:shared;
  const refClim:[number,number]=windowMode==="independent"?[0,comparison.peaks.reference]:shared;
  const content=<section aria-label="Prepared comparison" role={expanded?"dialog":undefined} aria-modal={expanded?true:undefined} className={"ds ds-review"+(expanded?" ds-review-expanded":"")}>
    <small>Comparison prepared · Reference contrast confirmed by user: {record.contrast_confirmed_by_user} · {w} × {h} × {d} · {record.spacing.map(v=>v.toFixed(2)).join(" × ")} mm · common grid coverage {record.valid_grid_percent.toFixed(1)}%</small>
    <div className="ds-review-toolbar">
      <label>Simulation acquisition<select aria-label="Comparison acquisition" value={selected} onChange={e=>setSelected(e.target.value)}>{record.images.slice(1).map(image=><option key={image.id} value={image.id}>{image.label} · {image.id}</option>)}</select></label>
      <label>Comparison layout<select value={layout} disabled={!!busy} onChange={e=>void changeLayout(e.target.value as typeof layout)}><option value="pair">2 × 1</option>{record.registration&&<option value="triple">3 × 1 · Include input</option>}<option value="single">1 image</option><option value="batch">Batch grid</option></select></label>
      {layout==="single"&&<label>Image<select value={solo} onChange={e=>setSolo(e.target.value as typeof solo)}><option value="simulation">Simulation</option><option value="reference">Reference</option></select></label>}
      <button type="button" onClick={()=>setExpanded(v=>!v)}>{expanded?"Exit expanded comparison":"Expand comparison"}</button>
    </div>
    <div className="ds-review-toolbar">
      <button type="button" disabled={!!busy} onClick={evaluate}>{busy==="Computing comparison metrics"?"Computing metrics…":"Compute quantitative metrics"}</button>
      <button type="button" disabled={!!busy} onClick={openMetrics}>Open saved metrics…</button>
      {metrics&&<button type="button" aria-pressed={reportVisible} onClick={()=>setReportVisible(v=>!v)}>{reportVisible?"Return to images":"Batch metrics and ranking"}</button>}
      {metrics&&<button type="button" disabled={!!busy||!rankingMetric} onClick={exportBaseline}>{busy==="Exporting baseline archive"?"Exporting archive…":"Export baseline archive…"}</button>}
      {metrics&&<label>Comparison view<select aria-label="Comparison view" value={residualMode} onChange={e=>setResidualMode(e.target.value as typeof residualMode)}><option value="images">Images</option><option value="signed">Signed residual</option><option value="absolute">Absolute residual</option></select></label>}
    </div>
    {metricError&&<p role="alert">{metricError}</p>}
    {sourceError&&<p role="alert">{sourceError}</p>}
    {exportPath&&<p role="status">Baseline archive saved to {exportPath}</p>}
    {reportVisible&&metrics?<div className="ds-batch-report" role="region" aria-label="Batch metrics ranking">
      <div className="ds-review-toolbar"><label>Rank by<select aria-label="Rank by metric" value={rankingMetric} onChange={e=>setRankingMetric(e.target.value)}>{rankableMetrics(metrics.results).map(name=><option key={name}>{name}</option>)}</select></label>
      <small>{metricDirection(rankingMetric)==="higher"?"Higher is better":metricDirection(rankingMetric)==="absolute-delta"?"Smallest absolute difference from measured reference":metricDirection(rankingMetric)==="absolute-paired"?"Smallest absolute paired value":"Lower is better"} · no composite score</small></div>
      <div style={{overflowX:"auto"}}><table className="ds-metric-table"><thead><tr><th>Rank</th><th>Acquisition</th><th>Reference</th><th>Simulation</th><th>Delta</th><th>Paired</th><th>Ranking value</th></tr></thead><tbody>{rankRuns(metrics.results,rankingMetric).map(entry=><tr key={entry.run.id}><td>{entry.rank??"—"}</td><td><button type="button" onClick={()=>{setSelected(entry.run.id);setLayout("pair");setReportVisible(false);}}>{entry.run.label} · {entry.run.id}</button></td><td>{fmt(entry.row?.reference)}</td><td>{fmt(entry.row?.simulation)}</td><td>{fmt(entry.row?.delta)}</td><td>{fmt(entry.row?.paired)}</td><td>{fmt(entry.score)} {entry.row?.unit}</td></tr>)}</tbody></table></div>
      <h3>Comparable results across acquisitions</h3>
      <div style={{overflowX:"auto"}}><table className="ds-metric-table"><thead><tr><th>Metric</th><th>Unit</th><th>Reference</th>{metrics.results.map(item=><th key={item.id}>{item.label}<small>{item.id}</small></th>)}</tr></thead><tbody>{rankableMetrics(metrics.results).map(name=>{
        const first=metrics.results[0].rows.find(m=>m.metric===name);
        return <tr key={name}><td>{name}</td><td>{first?.unit}</td><td>{fmt(first?.reference)}</td>{metrics.results.map(item=>{const row=item.rows.find(m=>m.metric===name);return <td key={item.id}>{fmt(row?.simulation??row?.paired)}</td>;})}</tr>;
      })}</tbody></table></div>
      <small className="ds-output-path">Saved metrics: {metrics.folder}</small>
    </div>:<>
    {currentMetrics&&<details className="ds-metadata ds-individual-metrics"><summary>Quantitative metrics · {currentMetrics.label}</summary>
      <p>Computed from saved float volumes within the common brain mask. Delta = simulation − reference. Dashes mean not available or not applicable.</p>
      <div style={{overflowX:"auto"}}><table className="ds-metric-table"><thead><tr><th>Metric</th><th>Unit</th><th>Reference</th><th>Simulation</th><th>Delta</th><th>Paired</th></tr></thead><tbody>{currentMetrics.rows.map(metric=><tr key={metric.metric} title={metric.note}><td>{metric.metric}{metric.note&&<small>{metric.note}</small>}</td><td>{metric.unit}</td><td>{fmt(metric.reference)}</td><td>{fmt(metric.simulation)}</td><td>{fmt(metric.delta)}</td><td>{fmt(metric.paired)}</td></tr>)}</tbody></table></div>
      <small className="ds-output-path">Saved metrics: {metrics?.folder}</small>
    </details>}
    <div className="ds-review-toolbar">
      <label>Display window<select aria-label="Comparison display window" value={windowMode} onChange={e=>setWindowMode(e.target.value as typeof windowMode)}>
        <option value="pair">Shared auto (both images)</option><option value="reference">Reference-derived shared</option><option value="independent">Independent auto (inspection only)</option><option value="manual">Manual shared CLim</option></select></label>
      {windowMode==="manual"&&<><label>CLim minimum<input aria-label="CLim minimum" type="number" step="any" value={manualLow} onChange={e=>setManualLow(e.target.value)}/></label><label>CLim maximum<input aria-label="CLim maximum" type="number" step="any" value={manualHigh} onChange={e=>setManualHigh(e.target.value)}/></label></>}
      <small>{windowMode==="independent"?"Independent display scales; do not compare brightness quantitatively.":windowMode==="manual"&&!validManual?"Invalid CLim; showing shared auto.":("Shared CLim "+shared[0].toPrecision(3)+" – "+shared[1].toPrecision(3))} · display only</small>
    </div>
    <details className="ds-metadata"><summary>Normalization and evaluation region</summary>
      {record.method === "t2w-degradation" ? <p>Common source foreground: {record.brain_voxels} voxels. Each image is divided by its own foreground median. Tissue metrics are unavailable.</p> : <p>Same eroded cerebral WM ROI for every volume: {record.wm_voxels} voxels. Brain evaluation mask: {record.brain_voxels} voxels. Each volume is divided by its own positive WM median; no histogram matching or resolution matching.</p>}
      <p>Simulation CLim: {simClim.map(x=>x.toPrecision(4)).join(" – ")}; reference CLim: {refClim.map(x=>x.toPrecision(4)).join(" – ")}. Metrics use saved floating-point volumes and masks, not display settings.</p>
      {record.images.map(image=><p key={image.id}>{image.label} · {image.id}: raw {record.method === "t2w-degradation" ? "foreground" : "WM"} median {image.wm_median.toPrecision(5)}</p>)}
    </details>
    {layout==="batch"&&<div className="ds-row"><small>Batch page {batchPage+1} of {Math.ceil((record.images.length-1)/4)} · reference repeats on every page</small><button type="button" disabled={batchPage===0} onClick={()=>setBatchPage(p=>p-1)}>Previous runs</button><button type="button" disabled={(batchPage+1)*4>=record.images.length-1} onClick={()=>setBatchPage(p=>p+1)}>Next runs</button></div>}
    <div className={"ds-comparison ds-review-grid ds-review-"+layout} onWheel={e=>setSlice(s=>Math.min(d-1,Math.max(0,s+Math.sign(e.deltaY))))}>
      {layout==="triple"&&sourcePixels&&<ReviewTile label={inputLabel + " · independent window"} data={sourcePixels} w={w} h={h} slice={slice} ratio={ratio}/>}
      {layout==="batch"&&<><ReviewTile label="Measured reference · normalized" data={pixels.reference} clim={windowMode==="independent"?[0,comparison.peaks.reference]:shared} w={w} h={h} slice={slice} ratio={ratio}/>{record.images.slice(1+batchPage*4,5+batchPage*4).map(image=><div className="ds-batch-tile" key={image.id}>{residualMode!=="images"&&metrics&&residuals[image.id]?<ResidualTile data={residuals[image.id][residualMode]} signed={residualMode==="signed"} peak={metrics.residual_display_peak} w={w} h={h} slice={slice} ratio={ratio}/>:<ReviewTile label={"Simulated "+image.label} data={pixels[image.id]} clim={windowMode==="independent"?[0,comparison.peaks[image.id]]:shared} w={w} h={h} slice={slice} ratio={ratio}/>}<small title={image.id}>{image.id}</small></div>)}</>}
      {layout!=="batch"&&(layout!=="single"||solo==="simulation")&&(residualMode!=="images"&&metrics&&residuals[run.id]?<ResidualTile data={residuals[run.id][residualMode]} signed={residualMode==="signed"} peak={metrics.residual_display_peak} w={w} h={h} slice={slice} ratio={ratio}/>:<ReviewTile label={"Simulated "+run.label} data={pixels[run.id]} clim={simClim} w={w} h={h} slice={slice} ratio={ratio}/>)}
      {layout!=="batch"&&(layout!=="single"||solo==="reference")&&<ReviewTile label="Measured reference · normalized" data={pixels.reference} clim={refClim} w={w} h={h} slice={slice} ratio={ratio}/>}
    </div>
    <label>Comparison slice {slice+1} of {d}<input aria-label="Prepared comparison slice" type="range" min={1} max={d} value={slice+1} onChange={e=>setSlice(+e.target.value-1)}/></label>
    <small className="ds-output-path">Saved comparison: {record.folder}</small>
    </>}
  </section>;
  return expanded?createPortal(content,document.body):content;
}

function ValidationPreview({subject,reference,busy,dirty,task,onRegistration,onProgress,degradation,inputLabel}:{
  inputLabel:string;
  degradation:boolean;
  subject:string;reference?:Scan;busy:string;dirty:boolean;
  task:(label:string,action:()=>Promise<void>)=>Promise<void>;
  onRegistration:(result:RegistrationResult|undefined)=>void;
  onProgress:(progress:ValidationProgress)=>void;
}) {
  const [history,setHistory]=useState<AcquisitionHistory>();
  const [selected,setSelected]=useState<string[]>([]);
  const [registration,setRegistration]=useState<RegistrationResult>();
  const [registered,setRegistered]=useState<Scan>();
  const [review,setReview]=useState<ReviewImages>();
  const [comparison,setComparison]=useState<ComparisonData>();
  const [confirmed,setConfirmed]=useState(false);
  const [showComparison,setShowComparison]=useState(false);
  const positions=useRef(new Map<string,number>());
  const disabled=Boolean(!subject||busy||dirty||!reference);
  const clear=()=>{setRegistration(undefined);setRegistered(undefined);setReview(undefined);setComparison(undefined);setConfirmed(false);setShowComparison(false);onRegistration(undefined);onProgress("pending");};
  const refresh=()=>void task("Finding saved acquisitions",async()=>{
    const result=await invoke<AcquisitionHistory>("reference_validation",{subject,runs:null});
    setHistory({ ...result, runs: result.runs.filter(run => (run.method === "t2w-degradation") === degradation) });setSelected([]);clear();
  });
  async function loadReview(path:string){
    const record=await invoke<ReviewRecord>("reference_validation",{subject,runs:null,review:path});
    const [fixed,before,after]=await Promise.all([readFile(record.files.fixed),readFile(record.files.before),readFile(record.files.after)]);
    const n=record.shape.reduce((a,b)=>a*b,1);
    if([fixed,before,after].some(bytes=>bytes.length!==n))throw Error("Invalid review preview dimensions.");
    setReview({record,fixed,before,after});setRegistration(record.registration);setSelected(record.registration.selected_runs);onRegistration(record.registration);
  }
  const reopenReview=()=>void task("Reviewing saved registration",async()=>{
    const path=await open({multiple:false,filters:[{name:"Registration JSON",extensions:["json"]}]});
    if(typeof path!=="string")return;
    clear();await loadReview(path);
  });
  async function loadComparison(record:PreparedComparison){
    const images=await Promise.all(record.images.map(async image=>{
      const data=await readComparisonFloat(await readFile(await join(record.folder,image.normalized)),record.shape);
      return [image.id,data] as const;
    }));
    setComparison({record,pixels:Object.fromEntries(images),peaks:Object.fromEntries(images.map(([id,data])=>[id,comparisonDisplayPeak(data)]))});setShowComparison(true);onProgress("comparison");
  }
  const prepareComparison=()=>void task("Preparing comparison",async()=>{
    if(!registration||!reference||!confirmed)return;
    await loadComparison(await invoke<PreparedComparison>("reference_validation",{subject,runs:null,prepare:await join(registration.folder,"registration.json"),contrast:reference.contrast}));
  });
  const openComparison=()=>void task("Opening saved comparison",async()=>{
    const path=await open({multiple:false,filters:[{name:"Comparison JSON",extensions:["json"]}]});
    if(typeof path!=="string")return;
    clear();await loadComparison(await invoke<PreparedComparison>("reference_validation",{subject,runs:null,comparison:path}));
  });
  const register=()=>void task("Registering reference",async()=>{
    clear();
    const result=await invoke<RegistrationResult>("reference_validation",{subject,runs:selected});
    const scan=await load(result.reference_path);
    setRegistered(scan);setRegistration(result);onRegistration(result);
    await loadReview(await join(result.folder,"registration.json"));
  });
  return <>
    <small>Saved acquisitions are discovered in the subject directory. Select one or more runs on the same physical grid. Registration uses the original anatomical input, not a simulation level.</small>
    <div className="ds-row">
      <button type="button" disabled={disabled} onClick={refresh}>Find saved acquisitions</button>
      <button type="button" disabled={disabled||!selected.length} onClick={register}>Register reference</button>
      <button type="button" disabled={disabled} onClick={reopenReview}>Open saved registration…</button>
      <button type="button" disabled={disabled} onClick={openComparison}>Open saved comparison…</button>
    </div>
    {history&&<details open={!review}><summary>Saved acquisitions · {selected.length} selected</summary><div className="ds-validation-runs">
      {history.runs.length===0&&<p>No saved acquisitions for the selected simulation method.</p>}
      {history.runs.map(run=><label key={run.run}>
        <input type="checkbox" checked={selected.includes(run.run)} disabled={disabled} onChange={e=>{setSelected(prev=>e.target.checked?[...prev,run.run]:prev.filter(id=>id!==run.run));clear();}}/>
        {run.level} · {run.field_mT} mT · {(run.shape ?? [run.matrix, run.matrix, run.slices]).join(" × ")}{!run.method && ` · TR ${run.tr_ms??"?"} ms · TE ${run.te_ms??"?"} ms`}
        <small className="ds-output-path">{run.folder}</small>
      </label>)}
      {history.skipped.length>0&&<details><summary>{history.skipped.length} skipped acquisitions</summary>{history.skipped.map(run=><p key={run.run}>{run.run}: {run.reason}</p>)}</details>}
    </div></details>}
    {registration&&<div className="ds-row">
      <label><input type="checkbox" checked={confirmed} disabled={disabled} onChange={e=>setConfirmed(e.target.checked)}/> I confirm alignment was reviewed and selected acquisitions match reference contrast ({reference?.contrast}).</label>
      <button type="button" disabled={disabled||!confirmed} onClick={prepareComparison}>Prepare quantitative comparison</button>
    </div>}
    {comparison&&review&&<div className="ds-row"><button type="button" aria-pressed={!showComparison} onClick={()=>setShowComparison(false)}>Registration review</button><button type="button" aria-pressed={showComparison} onClick={()=>setShowComparison(true)}>Prepared comparison</button></div>}
    {comparison&&<div style={{display:showComparison?"contents":"none"}}><PreparedComparisonPreview key={comparison.record.run} comparison={comparison} inputLabel={inputLabel} subject={subject} busy={busy} task={task} onProgress={onProgress}/></div>}
    {comparison&&showComparison?null:review?<><small>Registered reference · {review.record.registration.selected_runs.length} selected runs · Review alignment before validation metrics</small>
      <RegistrationReview key={review.record.folder} review={review}/>
      <small className="ds-output-path">Saved review: {review.record.folder}</small>
    </>:registration&&registered?<><small>Registered reference · {registration.selected_runs.length} selected runs · Review alignment before validation metrics</small>
      <Preview key={registration.run} scan={registered} positions={positions.current} opacity={0}/>
      <small className="ds-output-path">Saved registration: {registration.folder}</small>
    </>:<div className="mrzero-placeholder">{busy==="Registering reference"?"Registering measured reference…":"Select saved acquisitions and register the reference. No MRZero rerun required."}</div>}
  </>;
}
