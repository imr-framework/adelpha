import { createHash, webcrypto } from "node:crypto";
import { invoke } from "@tauri-apps/api/core";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { simulateSubjectMr0, inspectSubjectMr0 } from "../mri/api";
import { DEFAULT_SCANNER_HARDWARE } from "../../desktop/dtamRuntime";
import { AcquisitionStudio } from "./StudioApplication";
import { ProjectPersistence, flushProject } from "./ProjectPersistence";
import { open, save } from "@tauri-apps/plugin-dialog";
import { saveProjectState } from "./projectStorage";
const disk = new Map<string, Uint8Array>();
const doc = "/records/subject.json";
const first = "/3T/sub_T1.nii",
  second = "/64mT/sub_T2.nii";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/api/path", () => ({
  join: async (...names: string[]) => names.join("/"),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  readFile: async (p: string) => {
    if (!disk.has(p)) throw Error("Missing file " + p);
    return disk.get(p)!.slice();
  },
  writeFile: async (p: string, b: Uint8Array) => {
    disk.set(p, b);
  },
  mkdir: async () => {},
}));
vi.mock("./projectStorage", () => ({
  loadProjectState: vi.fn(async () => ({ version: 1, values: {}, runs: [] })),
  saveProjectState: vi.fn(async () => {}),
}));
const scannerMock=vi.hoisted(()=>({field:0 as number}));
vi.mock("../../desktop/dtamRuntime",async(importOriginal)=>{
  const real=await importOriginal<typeof import("../../desktop/dtamRuntime")>();
  return {...real,useDtamScannerProfile:()=>({desktop:false,loading:false,error:null,profile:scannerMock.field?{id:"test",label:"Test",fieldStrengthT:scannerMock.field,hardware:real.DEFAULT_SCANNER_HARDWARE}:null})};
});
vi.mock("../mri/api", () => ({
  simulateSubjectMr0: vi.fn(),
  inspectSubjectMr0: vi.fn(),
  fetchSequences: async () => {
    throw Error("offline");
  },
}));
const record = (path: string, hash: number) => ({
  path,
  sha256: String(hash),
  field_strength_t: hash === 1 ? 3 : 0.064,
  contrast: hash === 1 ? "T1w" : "T2w",
  geometry: {
    shape: [1, 1, 5],
    pitch: [1, 1, 1],
    orientation: "RAS",
    dims: [1, 1, 5],
    spacing: [1, 1, 1],
    order: [0, 1, 2],
    flips: [false, false, false],
  },
});
function seed() {
  disk.set(
    doc,
    new TextEncoder().encode(
      JSON.stringify({
        schema_version: "1.0",
        stage: "inspected",
        subject_id: "S1",
        input: record(first, 1),
        reference: record(second, 2),
      }),
    ),
  );
}
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.mocked(invoke).mockReset();
  vi.mocked(simulateSubjectMr0).mockReset();
  vi.mocked(inspectSubjectMr0).mockReset();
  scannerMock.field=0;
  vi.stubGlobal(
    "Worker",
    class {
      onmessage!: (e: unknown) => void;
      postMessage(bytes: Uint8Array) {
        this.onmessage({
          data: { sha256: String(bytes[0]), pixels: new Uint8ClampedArray([1,2,3,4,5]), meta: record("", 1).geometry },
        });
      }
      terminate() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  disk.clear();
  disk.set(first, new Uint8Array([1]));
  disk.set(second, new Uint8Array([2]));
  seed();
  vi.mocked(open).mockReset();
});
afterEach(() => vi.unstubAllGlobals());
const click = (label: string) => fireEvent.click(screen.getByText(label));
async function start(path = doc) {
  fireEvent.change(await screen.findByLabelText("Simulation dataset"), {
    target: { value: "custom" },
  });
  vi.mocked(open).mockResolvedValueOnce(path);
  click("Open subject.json…");
}
async function opened() {
  await start();
  await screen.findByText("✓ Saved");
}
function changeId() {
  fireEvent.change(screen.getByLabelText("Subject ID"), {
    target: { value: "S2" },
  });
}
it("updates in place, keeps a backup, and saves a separate copy on request", async () => {
  render(<AcquisitionStudio projectName="A" />);
  await opened();
  expect(screen.getByText("✓ Saved")).toBeDisabled();
  const original = disk.get(doc);
  changeId();
  click("Save changes");
  await screen.findByText("✓ Saved");
  expect(JSON.parse(new TextDecoder().decode(disk.get(doc))).subject_id).toBe(
    "S2",
  );
  expect(disk.get([...disk.keys()].find((k) => k.endsWith(".bak"))!)).toEqual(
    original,
  );
  vi.mocked(open).mockResolvedValueOnce("/other");
  click("Save as…");
  await waitFor(() =>
    expect(
      [...disk.keys()].filter((k) => k.endsWith("subject.json")),
    ).toHaveLength(2),
  );
});
it("returns to editable acquisition and preserves separate slice positions", async () => {
  render(<AcquisitionStudio projectName="A" />);
  await opened();
  const slider = () => screen.getByLabelText("Native volume slice");
  fireEvent.change(slider(), { target: { value: "2" } });
  click("Reference");
  fireEvent.change(slider(), { target: { value: "5" } });
  click("Input");
  expect(slider()).toHaveValue("2");
  click("Return to acquisition");
  expect(screen.getByRole("button",{name:"Run simulation"})).toBeDisabled();
  expect(screen.queryByLabelText("Sequence")).toBeNull();
  click("Reference");
  expect(slider()).toHaveValue("5");
  click("Manage dataset");
  expect(screen.getByLabelText("Subject ID")).toHaveValue("S1");
});
it("guards dirty edits on close or replacement", async () => {
  const close = vi.fn();
  render(<AcquisitionStudio projectName="A" onClose={close} />);
  await opened();
  changeId();
  fireEvent.click(screen.getByLabelText("Close project"));
  expect(close).not.toHaveBeenCalled();
  click("Keep editing");
  expect(screen.getByLabelText("Subject ID")).toHaveValue("S2");
  click("Browse subject folder…");
  expect(screen.getByRole("alertdialog")).toBeTruthy();
  click("Keep editing");
  expect(open).toHaveBeenCalledTimes(1);
});
it("refuses a changed reference", async () => {
  disk.set(second, new Uint8Array([3]));
  render(<AcquisitionStudio projectName="A" />);
  await start();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Checksum mismatch",
  );
  expect(screen.queryByText("✓ Saved")).toBeNull();
});
it("does not overwrite external edits", async () => {
  render(<AcquisitionStudio projectName="A" />);
  await opened();
  changeId();
  disk.set(doc, new Uint8Array([1]));
  click("Save changes");
  expect(await screen.findByRole("alert")).toHaveTextContent("changed on disk");
  expect(disk.get(doc)).toEqual(new Uint8Array([1]));
});
it("persists only a path and rehydrates the subject on project remount", async () => {
  const ui = (
    <ProjectPersistence id="study">
      <AcquisitionStudio projectName="A" />
    </ProjectPersistence>
  );
  const app = render(ui);
  await opened();
  await flushProject("study");
  const stored = vi.mocked(saveProjectState).mock.calls.at(-1)![1];
  expect(stored.values["acquisition.subjectPath"]).toBe(doc);
  expect(JSON.stringify(stored)).not.toContain(first);
  app.unmount();
  render(ui);
  expect(await screen.findByText("S1")).toBeTruthy();
  expect(screen.getByRole("button",{name:"Run simulation"})).toBeDisabled();
});
it("saves a single anatomical image and keeps it if Change dataset is cancelled", async () => {
  render(<AcquisitionStudio projectName="A" />);
  fireEvent.change(screen.getByLabelText("Simulation dataset"), {
    target: { value: "custom" },
  });
  vi.mocked(open).mockResolvedValueOnce(first);
  click("Browse…");
  await screen.findByText("sub_T1.nii");
  vi.mocked(open).mockResolvedValueOnce("/output");
  click("Save subject…");
  await screen.findByText("✓ Saved");
  const path = [...disk.keys()].find((k) => k.startsWith("/output/"))!;
  expect(JSON.parse(new TextDecoder().decode(disk.get(path)))).toMatchObject({
    reference: null,
    subject_id: "sub",
  });
  click("Return to acquisition");
  vi.mocked(open).mockResolvedValueOnce(null);
  click("Change dataset");
  await waitFor(() => expect(screen.getByText("Change dataset")).toBeEnabled());
  expect(screen.getByText("sub")).toBeTruthy();
});
it("restores a persisted path in a fresh project session and handles missing data", async () => {
  const { loadProjectState } = await import("./projectStorage");
  vi.mocked(loadProjectState).mockResolvedValueOnce({
    version: 1,
    values: { "acquisition.subjectPath": doc },
    runs: [],
  });
  disk.delete(second);
  render(
    <ProjectPersistence id="missing">
      <AcquisitionStudio projectName="A" />
    </ProjectPersistence>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not restore subject",
  );
  expect(screen.getByText("Open subject.json…")).toBeEnabled();
});

const segRun = "synthseg-" + "a".repeat(32);
const modelRun = "tissue-" + "b".repeat(32);
const json = (x: unknown) => new TextEncoder().encode(JSON.stringify(x));
const checksum = (x: Uint8Array) => createHash("sha256").update(x).digest("hex");
function seedSegmentation(){
  const mask = new Uint8Array([1,1,1,0,0]);
  disk.set("/records/"+segRun+"/overlay.u8",mask);
  disk.set("/records/adelpha-synthseg-1.json",json({
    version:"synthseg-native-v1",run:segRun,input_sha256:"1",dims:[1,1,5],
    counts:[2,3,0,0,0,0,0,0,0,0],elapsed_s:1,sha256:{"overlay.u8":checksum(mask)}
  }));
}
function seedModel(){
  const sha256:Record<string,string>={};
  const props=["signal","noisy","T1","T2","PD","ADC"];
  for(const level of ["L0","L1","L2","L3","L4"]) for(const prop of props){
    const name=level+"_"+prop+".u8",raw=new Uint8Array([10,20,30]);
    disk.set("/records/"+modelRun+"/"+name,raw);sha256[name]=checksum(raw);
  }
  disk.set("/records/adelpha-tissue-"+segRun+".json",json({
    schema:"adelpha-tissue-b1-v1",run:modelRun,seg_run:segRun,input_sha256:"1",
    dims:[1,1,3],spacing:[1,1,5/3],affine:[[1,0,0,0],[0,1,0,0],[0,0,5/3,1/3],[0,0,0,1]],
    field_mT:64,settings:{tr_ms:2000,te_ms:80,seed:2026},
    windows:Object.fromEntries(props.map(p=>[p,1])),units:Object.fromEntries(props.map(p=>[p,"relative"])),sha256
  }));
}
const workflowStep=(name:string)=>within(screen.getByRole("list",{name:"Processing progress"})).getByText(name,{exact:true}).closest("li");
const tab = (name:string) => screen.getByRole("button",{name});
function activeTab(name:string){
  for(const n of ["Input","Reference","Simulation"])
    expect(tab(n)).toHaveAttribute("aria-pressed",String(n===name));
}
it("keeps separate dataset tabs and never presents analytical signal as simulation",async()=>{
  seedSegmentation();
  vi.mocked(invoke).mockImplementation(async(command)=>{
    if(command==="build_tissue_model"){seedModel();return modelRun;}
    throw Error("Unexpected native command "+command);
  });
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  await screen.findByText("Prepare quantitative phantom");
  activeTab("Input");
  expect(screen.queryByRole("button",{name:"Tissue model"})).toBeNull();
  expect(screen.queryByRole("button",{name:"Acquisition"})).toBeNull();
  fireEvent.click(tab("Simulation"));activeTab("Simulation");
  expect(screen.getByText(/No MRZero result/)).toBeInTheDocument();
  fireEvent.click(tab("Input"));
  fireEvent.change(screen.getByLabelText("Field source"),{target:{value:"override"}});
  fireEvent.click(screen.getByLabelText("Allow literature proxies and exploratory distributions"));
  click("Prepare quantitative phantom");
  await screen.findByText(/Saved tissue-/);
  activeTab("Input");
  expect(screen.getByText(/sub_T1.nii · Native grid/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Input display"),{target:{value:"maps"}});
  await screen.findByText(/L0_T1.u8 · Model grid/);
  expect(screen.queryByLabelText("Model output")).toBeNull();
  fireEvent.change(screen.getByLabelText("Model property"),{target:{value:"T2"}});
  await screen.findByText(/L0_T2.u8 · Model grid/);
  expect(screen.queryByRole("option",{name:"Ideal spin echo"})).toBeNull();
  fireEvent.click(tab("Reference"));activeTab("Reference");
  expect(screen.getByText(/sub_T2.nii · Native grid/)).toBeInTheDocument();
  fireEvent.click(tab("Simulation"));activeTab("Simulation");
  expect(screen.getByText(/No MRZero result/)).toBeInTheDocument();
  expect(screen.queryByLabelText("Model property")).toBeNull();
  expect(vi.mocked(invoke).mock.calls.filter(([c])=>c==="build_tissue_model")).toHaveLength(1);
});
it("restores a saved phantom without replacing the anatomical input",async()=>{
  seedSegmentation();seedModel();
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  await screen.findByText(/Saved tissue-/);
  activeTab("Input");
  expect(screen.getByText(/sub_T1.nii · Native grid/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Input display"),{target:{value:"maps"}});
  await screen.findByText(/L0_T1.u8 · Model grid/);
  fireEvent.click(tab("Simulation"));
  expect(screen.getByText(/No MRZero result/)).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalledWith("build_tissue_model",expect.anything());
});
it("leaves the anatomical tab intact when model generation fails",async()=>{
  seedSegmentation();
  vi.mocked(invoke).mockRejectedValueOnce(new Error("Worker failed"));
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  await screen.findByText("Prepare quantitative phantom");
  fireEvent.change(screen.getByLabelText("Field source"),{target:{value:"override"}});
  fireEvent.click(screen.getByLabelText("Allow literature proxies and exploratory distributions"));
  fireEvent.click(screen.getByRole("button",{name:"Prepare quantitative phantom"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("Worker failed");
  activeTab("Input");
  expect(screen.getByText(/sub_T1.nii · Native grid/)).toBeInTheDocument();
  expect(screen.queryByLabelText("Model output")).toBeNull();
});

it("runs L0 subject acquisition with scanner hardware and separate acquisition settings",async()=>{
  scannerMock.field=.064;
  seedSegmentation();seedModel();
  const result={ok:true as const,run:"acquisition-abc",output_folder:"/records/acquisition-abc",matrix:16,field_mT:64,level:"L0" as const,slices:4,slab_fov_mm:160,echo_spacing_ms:30,effective_te_ms:120,etl:8,center_echo:4,image:{width:16,height:16,depth:4,values:Array(1024).fill(1)}};
  let finish!: (value:typeof result)=>void;
  vi.mocked(simulateSubjectMr0).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  await screen.findByText(/Saved tissue-/);
  expect(workflowStep("Load & inspect")).toHaveAttribute("data-state","complete");
  expect(workflowStep("Segment anatomy")).toHaveAttribute("data-state","complete");
  expect(workflowStep("Tissue properties")).toHaveAttribute("data-state","complete");
  expect(workflowStep("Simulate acquisition")).toHaveAttribute("data-state","pending");
  expect(workflowStep("Validate reference")).toHaveAttribute("data-state","unavailable");
  expect(screen.getAllByRole("list",{name:"Processing progress"})).toHaveLength(1);
  click("Return to acquisition");
  fireEvent.change(screen.getByLabelText("Acquisition matrix"),{target:{value:"16"}});
  fireEvent.change(screen.getByLabelText("Echo spacing (ms)"),{target:{value:"30"}});
  fireEvent.change(screen.getByLabelText("Partitions"),{target:{value:"4"}});
  const run=screen.getByRole("button",{name:"Run simulation"});
  expect(run).toBeEnabled();
  fireEvent.click(run);
  expect(workflowStep("Simulate acquisition")).toHaveAttribute("data-state","running");
  expect(workflowStep("Load & inspect")).toHaveAttribute("data-state","complete");
  finish(result);
  await screen.findByText(/MRZero reconstructed 16 × 16 × 4/);
  expect(workflowStep("Simulate acquisition")).toHaveAttribute("data-state","complete");
  expect(workflowStep("Validate reference")).toHaveAttribute("data-state","unavailable");
  expect(tab("Simulation")).toHaveAttribute("aria-pressed","true");
  fireEvent.change(screen.getByLabelText("Acquisition slice"),{target:{value:"4"}});
  expect(screen.getByLabelText("Acquisition slice")).toHaveValue("4");
  expect(simulateSubjectMr0).toHaveBeenCalledWith(expect.objectContaining({
    sequence:"tse_3D",b0_t:.064,matrix:16,te_ms:30,slices:4,etl:8,center_echo:4,slab_fov_mm:160,scanner_hardware:DEFAULT_SCANNER_HARDWARE,
    subject_model:{subject:doc,sha256:"1",seg_run:segRun,tissue_run:modelRun,level:"L0"}
  }));
  // Independent level result must not replace L0, and settings must match.
  vi.mocked(simulateSubjectMr0).mockResolvedValueOnce({...result,level:"L2",run:"acquisition-l2",output_folder:"/records/acquisition-l2"});
  fireEvent.change(screen.getByLabelText("Simulation level"),{target:{value:"L2"}});
  fireEvent.click(run);
  await screen.findByText(/L2 · 64 mT · MRZero reconstructed/);
  expect(simulateSubjectMr0).toHaveBeenLastCalledWith(expect.objectContaining({subject_model:expect.objectContaining({level:"L2"})}));
  fireEvent.change(screen.getByLabelText("Simulation result"),{target:{value:"L0"}});
  await screen.findByText(/L0 · 64 mT · MRZero reconstructed/);
  expect(screen.getAllByRole("option",{name:/L4 · Multi-component/}).every(o=>(o as HTMLOptionElement).disabled)).toBe(true);
  fireEvent.click(tab("Input"));
  expect(screen.getByText(/sub_T1.nii · Native grid/)).toBeInTheDocument();
  fireEvent.click(tab("Simulation"));
  expect(screen.getByText(/MRZero reconstructed 16 × 16 × 4/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Echo spacing (ms)"),{target:{value:"35"}});
  expect(screen.getByText(/No MRZero result for this level and acquisition configuration/)).toBeInTheDocument();
  expect(workflowStep("Simulate acquisition")).toHaveAttribute("data-state","pending");
});
it("blocks acquisition if saved tissue field and scanner field disagree",async()=>{
  scannerMock.field=.2;
  seedSegmentation();seedModel();
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  await screen.findByText(/Saved tissue-/);
  click("Return to acquisition");
  expect(screen.getByRole("button",{name:"Run simulation"})).toBeDisabled();
  expect(screen.getByText(/Regenerate tissue maps at the active scanner field/)).toBeInTheDocument();
  expect(simulateSubjectMr0).not.toHaveBeenCalled();
});

it("loads a custom Pulseq file, inspects it and exports raw results without a fake image",async()=>{
  scannerMock.field=.064;seedSegmentation();seedModel();
  const path="/custom.seq";disk.set(path,new TextEncoder().encode("[VERSION]"));
  vi.mocked(inspectSubjectMr0).mockResolvedValueOnce({adc_samples:32,duration_s:1,trajectory:"raw",peak_b1_ut:10,gradients:{}});
  vi.mocked(simulateSubjectMr0).mockResolvedValueOnce({ok:true,run:"acquisition-custom",output_folder:"/records/acquisition-custom",matrix:32,slices:8,slab_fov_mm:160,field_mT:64,level:"L3",image:null,trajectory:"raw",adc_samples:32,echo_spacing_ms:null,effective_te_ms:null,etl:null,center_echo:null});
  render(<AcquisitionStudio projectName="A"/>);
  await opened();await screen.findByText(/Saved tissue-/);click("Return to acquisition");
  fireEvent.change(screen.getByLabelText("Sequence source"),{target:{value:"custom"}});
  fireEvent.change(screen.getByLabelText("Simulation level"),{target:{value:"L3"}});
  expect(screen.queryByLabelText("Echo spacing (ms)")).toBeNull();
  expect(screen.getByRole("button",{name:"Run simulation"})).toBeDisabled();
  vi.mocked(open).mockResolvedValueOnce(path);click("Browse .seq…");await screen.findByText("custom.seq");
  click("Inspect Pulseq");await screen.findByText(/Raw signal only/);
  expect(inspectSubjectMr0).toHaveBeenCalledWith(expect.objectContaining({custom_seq_b64:btoa("[VERSION]")}));
  expect(screen.getByRole("button",{name:"Run simulation"})).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/I confirm the axial phantom FOV/));
  click("Run simulation");await screen.findByText(/32 complex ADC samples/);
  expect(screen.queryByLabelText("MRZero reconstructed image")).toBeNull();
  expect(simulateSubjectMr0).toHaveBeenCalledWith(expect.objectContaining({custom_seq_b64:btoa("[VERSION]"),subject_model:expect.objectContaining({level:"L3"})}));
});

it("runs all available levels sequentially and displays a synchronized comparison",async()=>{
  scannerMock.field=.064;seedSegmentation();seedModel();
  let outstanding=0;
  vi.mocked(simulateSubjectMr0).mockImplementation(async request=>{
    expect(outstanding++).toBe(0);
    await Promise.resolve();
    outstanding--;
    const level=request.subject_model.level;
    return {ok:true,run:"acquisition-"+level,output_folder:"/records/"+level,matrix:32,slices:8,slab_fov_mm:160,field_mT:64,level,image:{width:32,height:32,depth:8,values:Array(8192).fill(Number(level.slice(1))+1)},echo_spacing_ms:20,effective_te_ms:80,etl:8,center_echo:4};
  });
  render(<AcquisitionStudio projectName="A"/>);
  await opened();await screen.findByText(/Saved tissue-/);click("Return to acquisition");
  fireEvent.change(screen.getByLabelText("Simulation level"),{target:{value:"all"}});
  click("Run all simulation levels");
  await screen.findByText("L3 · Complete");
  expect(vi.mocked(simulateSubjectMr0).mock.calls.map(([r])=>r.subject_model.level)).toEqual(["L0","L1","L2","L3"]);
  const requests=vi.mocked(simulateSubjectMr0).mock.calls.map(([r])=>({...r,subject_model:{...r.subject_model,level:"L0"}}));
  for(const request of requests)expect(request).toEqual(requests[0]);
  expect(screen.getByLabelText("Simulation result")).toHaveValue("all");
  for(const level of ["L0","L1","L2","L3"])expect(screen.getByLabelText(level+" reconstructed image")).toBeInTheDocument();
  expect(screen.getByText(/shared intensity window 0–4.000/)).toBeInTheDocument();
  const locations=screen.getByRole("region",{name:"Acquisition output locations"});
  for(const level of ["L0","L1","L2","L3"]){
    expect(within(locations).getByText("/records/"+level)).toBeInTheDocument();
    expect(screen.getByText("Saved: /records/"+level)).toBeInTheDocument();
  }

  fireEvent.change(screen.getByLabelText("Comparison slice"),{target:{value:"8"}});
  expect(screen.getByText("Shared slice 8 of 8")).toBeInTheDocument();
  expect(workflowStep("Simulate acquisition")).toHaveAttribute("data-state","complete");
  fireEvent.change(screen.getByLabelText("Echo spacing (ms)"),{target:{value:"25"}});
  expect(screen.queryByLabelText("L0 reconstructed image")).toBeNull();
  expect(workflowStep("Simulate acquisition")).toHaveAttribute("data-state","pending");
});

it("keeps completed results and stops on a failed batch level",async()=>{
  scannerMock.field=.064;seedSegmentation();seedModel();
  vi.mocked(simulateSubjectMr0).mockResolvedValueOnce({ok:true,run:"acquisition-L0",output_folder:"/records/L0",matrix:32,slices:8,slab_fov_mm:160,field_mT:64,level:"L0",image:{width:32,height:32,depth:8,values:Array(8192).fill(1)},echo_spacing_ms:20,effective_te_ms:80,etl:8,center_echo:4}).mockRejectedValueOnce(Error("Worker failed"));
  render(<AcquisitionStudio projectName="A"/>);
  await opened();await screen.findByText(/Saved tissue-/);click("Return to acquisition");
  fireEvent.change(screen.getByLabelText("Simulation level"),{target:{value:"all"}});
  click("Run all simulation levels");
  await screen.findByText(/Remaining batch levels not run; completed outputs retained/);
  expect(screen.getByLabelText("L0 reconstructed image")).toBeInTheDocument();
  expect(screen.getByText("L2 · Not run")).toBeInTheDocument();
  expect(screen.getByText("Simulation error log")).toBeInTheDocument();
  expect(screen.getByRole("button",{name:"Save error log…"})).toBeInTheDocument();
  expect(simulateSubjectMr0).toHaveBeenCalledTimes(2);
  expect(workflowStep("Simulate acquisition")).toHaveAttribute("data-state","attention");
});

it("shows adjacent JSON metadata independently for anatomy and reference",async()=>{
  disk.set("/3T/sub_T1.json",new TextEncoder().encode(JSON.stringify({RepetitionTime:2.3,EchoTime:.003})));
  disk.set("/64mT/sub_T2.json",new TextEncoder().encode(JSON.stringify({RepetitionTime:5.5,EchoTime:.087,EchoTrainLength:32})));
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  expect(screen.getByText(/Input metadata · TR: 2300 ms · TE: 3 ms/)).toBeInTheDocument();
  fireEvent.click(tab("Reference"));
  expect(screen.getByText(/Reference metadata · TR: 5500 ms · TE: 87 ms · Echo train length: 32/)).toBeInTheDocument();
});
it("warns about missing acquisition metadata on both input and reference",async()=>{
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  const input=screen.getByText(/Input metadata · TR: Not available/);
  expect(input).toHaveTextContent("Acquisition details incomplete");
  fireEvent.click(input);
  expect(screen.getByRole("note")).toHaveTextContent("TR, TE, Echo train length");
  expect(screen.getByRole("note")).toHaveTextContent("associated published literature");
  expect(screen.getByRole("note")).toHaveTextContent("meaningful comparisons with measured low-field MRI");
  fireEvent.click(tab("Reference"));
  const reference=screen.getByText(/Reference metadata · TR: Not available/);
  fireEvent.click(reference);
  expect(screen.getByRole("note")).toHaveTextContent("TR, TE, Echo train length");
});
it("reports only missing basics and does not warn when TR, TE and ETL are available",async()=>{
  disk.set("/3T/sub_T1.json",new TextEncoder().encode(JSON.stringify({RepetitionTime:2.3,EchoTime:.003})));
  disk.set("/64mT/sub_T2.json",new TextEncoder().encode(JSON.stringify({RepetitionTime:5.5,EchoTime:.087,EchoTrainLength:32})));
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  fireEvent.click(screen.getByText(/Input metadata · TR: 2300 ms/));
  expect(screen.getByRole("note")).toHaveTextContent("Acquisition metadata incomplete: Echo train length.");
  fireEvent.click(tab("Reference"));
  const ref=screen.getByText(/Reference metadata · TR: 5500 ms/);
  expect(ref).not.toHaveTextContent("Acquisition details incomplete");
  fireEvent.click(ref);
  expect(screen.queryByText("Acquisition metadata incomplete:")).not.toBeInTheDocument();
});
it("accepts 25 partitions and nondivisible echo trains, but blocks oversized volume before dispatch",async()=>{
  scannerMock.field=.064;seedSegmentation();seedModel();
  render(<AcquisitionStudio projectName="A"/>);
  await opened();await screen.findByText(/Saved tissue-/);click("Return to acquisition");
  fireEvent.change(screen.getByLabelText("Acquisition matrix"),{target:{value:"110"}});
  fireEvent.change(screen.getByLabelText("Partitions"),{target:{value:"25"}});
  expect(screen.getByRole("button",{name:"Run simulation"})).toBeEnabled();
  fireEvent.change(screen.getByLabelText("Acquisition matrix"),{target:{value:"256"}});
  expect(screen.getByRole("button",{name:"Run simulation"})).toBeDisabled();
  expect(screen.getByText(/current resource guard is 1,048,576/)).toBeInTheDocument();
  expect(simulateSubjectMr0).not.toHaveBeenCalled();
});

it("discovers saved runs and registers a selected batch without rerunning MRZero",async()=>{
  const runs=["L0","L1","L2","L3"].map(level=>({run:"acquisition-"+level,level,folder:"/records/acquisition-"+level,matrix:128,slices:40,field_mT:64,te_ms:208.4,tr_ms:2000}));
  const registered="/records/registration-test/registered_reference.nii.gz";
  disk.set(registered,new Uint8Array([3]));
  vi.mocked(invoke).mockImplementation(async(command,args)=>{
    if(command==="reference_validation"){
      const requested=(args as {runs:string[]|null;review?:string})?.runs;
      if((args as {exportReport?:unknown}).exportReport)return {path:"/exports/baseline.zip"};
      if((args as {metrics?:string;savedMetrics?:string}).metrics||(args as {savedMetrics?:string}).savedMetrics){
        const results=runs.map((r,i)=>({id:r.run,label:r.level,rows:[{metric:"NRMSE",unit:"%",reference:null,simulation:null,delta:null,paired:12-i,note:"Test"}],signed:r.run+"_signed.nii.gz",absolute:r.run+"_absolute.nii.gz"}));
        for(const result of results)for(const name of [result.signed,result.absolute]){
          const source=disk.get("/comparison/"+result.id+"_normalized.nii.gz")!;
          disk.set("/metrics/"+name,source);
        }
        return {folder:"/metrics",comparison_folder:"/comparison",residual_display_peak:4,results};
      }
      if((args as {prepare?:string;comparison?:string}).prepare||(args as {comparison?:string}).comparison){
        const images=[{id:"reference",label:"Measured reference",wm_median:2,preview:"reference.u8",normalized:"reference_normalized.nii.gz"},...runs.map(r=>({id:r.run,label:r.level,wm_median:1,preview:r.run+".u8",normalized:r.run+"_normalized.nii.gz"}))];
        for(const image of images){
          const b=new Uint8Array(384),v=new DataView(b.buffer);
          v.setInt32(0,348,true);[3,2,2,2,1,1,1,1].forEach((x,i)=>v.setInt16(40+2*i,x,true));
          v.setInt16(70,16,true);v.setInt16(72,32,true);v.setFloat32(108,352,true);v.setFloat32(112,1,true);
          b.set([110,43,49,0],344);
          for(let i=0;i<8;i++)v.setFloat32(352+4*i,image.id==="reference"?1:4,true);
          disk.set("/comparison/"+image.normalized,b);
        }
        return {folder:"/comparison",run:"comparison-test",shape:[2,2,2],spacing:[2,1,1],valid_grid_percent:100,brain_voxels:7,wm_voxels:3,display_peak:2,contrast_confirmed_by_user:"T2w",images};
      }
      const registration={run:"registration-test",folder:"/records/registration-test",reference_path:registered,selected_runs:runs.map(r=>r.run),status:"review required"};
      if((args as {review?:string}).review){
        const files={fixed:"/review/fixed.u8",before:"/review/before.u8",after:"/review/after.u8"};
        for(const path of Object.values(files))disk.set(path,new Uint8Array(8));
        return {registration,folder:"/review",shape:[2,2,2],spacing:[2,1,1],rotation_xyz_deg:[0,0,0],center_displacement_mm:[1,2,3],reference_fov_before_percent:80,reference_fov_after_percent:90,files};
      }
      if(requested===null)return {runs,skipped:[]};
      return registration;
    }
    throw Error("Unexpected native command "+command);
  });
  render(<AcquisitionStudio projectName="A"/>);
  await opened();
  fireEvent.click(tab("Validation"));
  click("Find saved acquisitions");
  await screen.findByText("/records/acquisition-L0");
  for(const level of ["L0","L1","L2","L3"])fireEvent.click(screen.getByRole("checkbox",{name:new RegExp(level+" · 64 mT")}));
  click("Register reference");
  await screen.findByLabelText("Anatomical overlay");
  expect(screen.getByLabelText("Reference before registration")).toBeInTheDocument();
  expect(screen.getByLabelText("Reference after registration")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Review slice"),{target:{value:"1"}});
  expect(screen.getByLabelText("Review slice")).toHaveValue("1");
  expect(screen.getByLabelText("Fixed anatomy")).toHaveStyle({aspectRatio:"2"});
  fireEvent.change(screen.getByLabelText("Review image layout"),{target:{value:"pair"}});
  expect(screen.getByLabelText("Fixed anatomy")).toBeInTheDocument();
  expect(screen.getByLabelText("Reference after registration")).toBeInTheDocument();
  expect(screen.queryByLabelText("Reference before registration")).toBeNull();
  fireEvent.change(screen.getByLabelText("Review image pair"),{target:{value:"before-after"}});
  expect(screen.getByLabelText("Reference before registration")).toBeInTheDocument();
  expect(screen.queryByLabelText("Fixed anatomy")).toBeNull();
  fireEvent.change(screen.getByLabelText("Review image layout"),{target:{value:"single"}});
  fireEvent.change(screen.getByLabelText("Review image"),{target:{value:"overlay"}});
  expect(screen.getByLabelText("Anatomical overlay")).toBeInTheDocument();
  expect(screen.queryByLabelText("Reference after registration")).toBeNull();
  click("Expand image review");
  expect(screen.getByRole("dialog",{name:"Registration image review"})).toBeInTheDocument();
  expect(screen.getByLabelText("Review slice")).toHaveValue("1");
  fireEvent.keyDown(window,{key:"Escape"});
  expect(screen.queryByRole("dialog",{name:"Registration image review"})).toBeNull();
  expect(screen.getByLabelText("Review slice")).toHaveValue("1");
  fireEvent.change(screen.getByLabelText("Review image layout"),{target:{value:"four"}});
  vi.mocked(open).mockResolvedValueOnce("/records/registration-test/registration.json");
  click("Open saved registration…");
  await screen.findByLabelText("Anatomical overlay");
  expect(invoke).toHaveBeenCalledWith("reference_validation",{subject:doc,runs:null,review:"/records/registration-test/registration.json"});
  expect(screen.getByRole("button",{name:"Prepare quantitative comparison"})).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/I confirm alignment was reviewed/));
  click("Prepare quantitative comparison");
  await screen.findByLabelText("Measured reference · normalized");
  expect(screen.getByLabelText("Simulated L0")).toBeInTheDocument();
  expect(screen.getByText(/Shared CLim 0.00 – 4.00/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Comparison display window"),{target:{value:"manual"}});
  fireEvent.change(screen.getByLabelText("CLim maximum"),{target:{value:"8"}});
  expect(screen.getByText(/Shared CLim 0.00 – 8.00/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Comparison display window"),{target:{value:"independent"}});
  expect(screen.getByText(/Independent display scales/)).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Comparison acquisition"),{target:{value:"acquisition-L3"}});
  expect(screen.getByLabelText("Simulated L3")).toBeInTheDocument();
  click("Compute quantitative metrics");
  await screen.findByText("Quantitative metrics · L3");
  expect(workflowStep("Validate reference")).toHaveAttribute("data-state","complete");
  expect(workflowStep("Validate reference")).toHaveTextContent("Metrics ready");
  expect(invoke).toHaveBeenCalledWith("reference_validation",{subject:doc,runs:null,metrics:"/comparison/comparison.json"});
  fireEvent.change(screen.getByLabelText("Comparison view"),{target:{value:"signed"}});
  expect(screen.getByLabelText("Signed residual (simulation − reference)")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Comparison view"),{target:{value:"absolute"}});
  expect(screen.getByLabelText("Absolute residual")).toBeInTheDocument();
  click("Batch metrics and ranking");
  const ranking=screen.getByRole("region",{name:"Batch metrics ranking"});
  expect(within(ranking).getByLabelText("Rank by metric")).toHaveValue("NRMSE");
  expect(within(ranking).getAllByRole("button")[0]).toHaveTextContent("L3");
  vi.mocked(save).mockResolvedValueOnce("/exports/baseline.zip");
  click("Export baseline archive…");
  await screen.findByText("Baseline archive saved to /exports/baseline.zip");
  expect(workflowStep("Validate reference")).toHaveAttribute("data-state","complete");
  expect(workflowStep("Validate reference")).toHaveTextContent("Baseline archive saved");
  expect(invoke).toHaveBeenCalledWith("reference_validation",{
    subject:doc,exportReport:{metricsPath:"/metrics/metrics.json",destination:"/exports/baseline.zip",metric:"NRMSE",direction:"lower",slice:1},
  });
  expect(screen.queryByLabelText("Absolute residual")).toBeNull();
  fireEvent.click(within(ranking).getAllByRole("button")[0]);
  expect(screen.getByLabelText("Absolute residual")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Comparison view"),{target:{value:"images"}});
  fireEvent.change(screen.getByLabelText("Comparison layout"),{target:{value:"batch"}});
  for(const l of ["L0","L1","L2","L3"])expect(screen.getByLabelText("Simulated "+l)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Comparison layout"),{target:{value:"pair"}});
  vi.mocked(open).mockResolvedValueOnce("/metrics/metrics.json");
  click("Open saved metrics…");
  await waitFor(()=>expect(invoke).toHaveBeenCalledWith("reference_validation",{subject:doc,runs:null,savedMetrics:"/metrics/metrics.json"}));

  await waitFor(()=>expect(workflowStep("Validate reference")).toHaveTextContent("Metrics ready"));

  fireEvent.change(screen.getByLabelText("Prepared comparison slice"),{target:{value:"1"}});
  expect(screen.getByLabelText("Prepared comparison slice")).toHaveValue("1");
  expect(invoke).toHaveBeenCalledWith("reference_validation",{subject:doc,runs:null,prepare:"/records/registration-test/registration.json",contrast:"T2w"});
  vi.mocked(open).mockResolvedValueOnce("/comparison/comparison.json");
  click("Open saved comparison…");
  await screen.findByLabelText("Measured reference · normalized");
  expect(invoke).toHaveBeenCalledWith("reference_validation",{subject:doc,runs:null,comparison:"/comparison/comparison.json"});
  expect(invoke).toHaveBeenCalledWith("reference_validation",{subject:doc,runs:runs.map(r=>r.run)});
  expect(simulateSubjectMr0).not.toHaveBeenCalled();
  expect(workflowStep("Validate reference")).toHaveAttribute("data-state","attention");
  expect(workflowStep("Validate reference")).toHaveTextContent("Comparison ready · metrics pending");
});
