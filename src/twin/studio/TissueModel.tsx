import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { readFile } from "@tauri-apps/plugin-fs";
import type { Volume } from "./datasetVolume";

type Scan = Volume & { sha256: string; path: string; field: string; contrast: string };
export const levels = ["L0", "L1", "L2", "L3", "L4"] as const;
export const views = ["signal", "noisy", "T1", "T2", "PD", "ADC"] as const;
type Level = typeof levels[number];
type View = typeof views[number];
const viewNames = ["Ideal spin echo", "Ideal spin echo + noise", "T1 (ms)", "T2 (ms)", "PD (relative)", "ADC (mm²/s)"];
const supportedFields = [47,48,50,64,200,300,500,550,1500,3000];
const settingsDefault = {field:64, voxel_mm:2.5, slice_mm:5, tr:2000, te:80, seed:2026, cv:.05, smooth_mm:3, noise:0, allow_proxies:false};
type Settings = typeof settingsDefault;
type RecordData = {
  schema: string; run: string; seg_run: string; input_sha256: string;
  dims: number[]; spacing: number[]; affine: number[][]; field_mT: number;
  windows: Record<View, number>; units: Record<View, string>; sha256: Record<string,string>;
  settings: {tr_ms:number;te_ms:number;seed:number};
};
const decode=(raw:Uint8Array)=>JSON.parse(new TextDecoder().decode(raw));
export async function readModel(saved:string, input:Scan, segRun:string, expected?:string):Promise<RecordData|undefined>{
  const root=saved.slice(0,-"subject.json".length);
  let raw:Uint8Array;
  try { raw=await readFile(root+"adelpha-tissue-"+segRun+".json"); }
  catch(e){if(expected) throw e;return;}
  const r=decode(raw) as RecordData;
  if(r.schema!=="adelpha-tissue-b1-v1" || r.seg_run!==segRun || r.input_sha256!==input.sha256 ||
     !/^tissue-[0-9a-f]{32}$/.test(r.run) || (expected && r.run!==expected) ||
     r.dims.length!==3 || r.dims.some(n=>!Number.isInteger(n)||n<1) ||
     r.dims.reduce((a,b)=>a*b,1)>2_000_000 ||
     r.spacing.length!==3 || r.spacing.some(n=>!Number.isFinite(n)||n<=0) ||
     r.affine.length!==4 || r.affine.some(row=>row.length!==4||row.some(n=>!Number.isFinite(n))) ||
     views.some(p=>!Number.isFinite(r.windows[p])||r.windows[p]<=0))
    throw Error("Invalid tissue model manifest.");
  return r;
}
export async function readPreview(saved:string,input:Scan,r:RecordData,level:Level,view:View):Promise<Scan>{
  const name=level+"_"+view+".u8";
  const path=saved.slice(0,-"subject.json".length)+r.run+"/"+name;
  const raw=await readFile(path);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",raw)),n=>n.toString(16).padStart(2,"0")).join("");
  if(raw.length!==r.dims.reduce((a,b)=>a*b,1)||hash!==r.sha256[name])throw Error("Model preview checksum or size mismatch.");
  // Target grid retains the source orientation and physical extent.
  return {...input,path,field:String(r.field_mT/1000),contrast:viewNames[views.indexOf(view)],sha256:r.run,
    pixels:new Uint8ClampedArray(raw.buffer,raw.byteOffset,raw.byteLength),
    meta:{...input.meta,dims:r.dims,spacing:r.spacing,affine:r.affine,shape:input.meta.order.map(i=>r.dims[i]),
      pitch:input.meta.order.map(i=>r.spacing[i]),window:[0,r.windows[view]],units:"mm"}};
}
export function useTissueModel(input:Scan|undefined,saved:string,segRun:string|undefined,dirty:boolean,busy:string,task:(name:string,action:()=>Promise<void>)=>Promise<void>,selected:boolean,showInput:()=>void,scanner?:{label:string;fieldT:number}){
  const [settings,setSettings]=useState<Settings>(settingsDefault);
  const [fieldMode,setFieldMode]=useState<"scanner"|"override">("scanner");
  const scannerField=scanner ? scanner.fieldT*1000 : undefined;
  const linkedField=scannerField===undefined ? undefined : supportedFields.find(f=>Math.abs(f-scannerField)<1e-8);
  const targetField=fieldMode==="scanner"?linkedField:settings.field;
  const [record,setRecord]=useState<RecordData>();
  const level:Level="L0";
  const [view,setView]=useState<View>("T1");
  const [preview,setPreview]=useState<Scan>();
  const [problem,setProblem]=useState("");
  const key=input&&saved&&segRun?saved+input.sha256+segRun:"";
  const current=record&&record.seg_run===segRun&&record.input_sha256===input?.sha256&&key?record:undefined;
  useEffect(()=>{
    let live=true;setRecord(undefined);setPreview(undefined);setView("T1");setProblem("");
    if(key&&input&&segRun)void readModel(saved,input,segRun).then(r=>{if(live)setRecord(r);}).catch(e=>{if(live)setProblem(String(e));});
    return ()=>{live=false;};
  },[key]);
  useEffect(()=>{
    let live=true;setPreview(undefined);
    if(current&&input&&selected)void readPreview(saved,input,current,level,view).then(p=>{if(live)setPreview(p);}).catch(e=>{if(live)setProblem(String(e));});
    return ()=>{live=false;};
  },[key,current,level,view,selected]);
  async function generate(){
    if(!input||!saved||!segRun||dirty||busy||!settings.allow_proxies||targetField===undefined)return;
    setProblem("");
    await task("Preparing quantitative phantom",async()=>{
      try{
        const id=await invoke<string>("build_tissue_model",{subject:saved,sha256:input.sha256,segRun,settings:{...settings,field:targetField}});
        if(!id)throw Error("No tissue model run returned.");
        const r=await readModel(saved,input,segRun,id);
        if(!r)throw Error("No tissue model manifest.");
        setRecord(r);setView("T1");showInput();
      }catch(e){setProblem(String(e));}
    });
  }
  const fields:[keyof Settings,string,number][]=[["voxel_mm","Phantom in-plane grid spacing (mm)",.1],["slice_mm","Phantom axial grid spacing (mm)",.1],["cv","Exploratory CV (fraction)",.01],["smooth_mm","Gaussian sigma (mm)",.1],["seed","Random seed",1]];
  const panel=input&&segRun&&(
    <section className="seg-box" aria-label="Tissue model">
      <strong>Quantitative phantom</strong>
      <p>Prepare tissue properties for MRZero. Input can display baseline quantitative maps; the Simulation tab contains reconstructed acquisition results only.</p>
      <fieldset disabled={!!busy||dirty}>
        <p>Active scanner: {scanner ? `${scanner.label} · ${scannerField} mT` : "Unavailable"}</p>
        <label>Field source
          <select value={fieldMode} onChange={e=>setFieldMode(e.target.value as "scanner"|"override")}>
            <option value="scanner">Use scanner profile</option>
            <option value="override">Exploratory field override</option>
          </select>
        </label>
        {fieldMode==="scanner" ? <p>Target field: {linkedField===undefined?"Unavailable or unsupported by the LUT; select an explicit override.":`${linkedField} mT`}</p> :
          <label>Target field
            <select value={settings.field} onChange={e=>setSettings(s=>({...s,field:+e.target.value}))}>
              {supportedFields.map(n=><option key={n} value={n}>{n} mT</option>)}
            </select>
          </label>}
        {fieldMode==="override"&&<p>Exploratory override: the scanner profile is unchanged. No scanner-specific encoding is applied.</p>}
        {fields.map(([k,label,step])=><label key={k}>{label}<input type="number" step={step} value={String(settings[k])} onChange={e=>setSettings(s=>({...s,[k]:e.target.valueAsNumber}))}/></label>)}
        <label className="tissue-proxy"><input type="checkbox" style={{display:"inline-block",width:"auto",marginRight:8}} checked={settings.allow_proxies} onChange={e=>setSettings(s=>({...s,allow_proxies:e.target.checked}))}/> Allow literature proxies and exploratory distributions</label>
        <button type="button" disabled={!settings.allow_proxies||!!busy||dirty||targetField===undefined} onClick={()=>void generate()}>{busy==="Preparing quantitative phantom"?"Generating…":"Prepare quantitative phantom"}</button>
      </fieldset>
      <p>CV and correlation are assumptions. Reference images are never used to fit these maps.</p>
      {problem&&<p role="alert" className="mr0-error">{problem}</p>}
      {current&&<div>
        <small>Saved {current.run} · {current.field_mT} mT</small>
        {current.field_mT!==targetField&&<p>Saved output field differs from the current target. Generate again to update it.</p>}
        <p>Output folder: <code style={{overflowWrap:"anywhere",userSelect:"text"}}>{saved.slice(0,-"subject.json".length)+current.run}</code></p>
        <small>Quantitative NIfTI maps and provenance.json are saved here. Previous runs remain on disk.</small>
      </div>}
    </section>
  );
  const selector=current&&selected&&(
    <div className="ds-row">
      {<label>Property <select aria-label="Model property" value={view} onChange={e=>setView(e.target.value as View)}>{views.slice(2).map(v=><option key={v} value={v}>{viewNames[views.indexOf(v)]}</option>)}</select></label>}
      {<small>{current.field_mT} mT · Baseline phantom · {viewNames[views.indexOf(view)]} · display 0–{current.windows[view].toPrecision(4)} {current.units[view]}</small>}
    </div>
  );
  return {panel,selector,record:current,preview:preview?.path.endsWith(current?.run+"/"+level+"_"+view+".u8")?preview:undefined,ready:!!current,problem};
}
