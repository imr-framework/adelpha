import { useState } from "react";
import { createHash, webcrypto } from "node:crypto";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { readModel, readPreview, useTissueModel, levels, views } from "./TissueModel";
import type { Volume } from "./datasetVolume";
const saved="/data/subject.json", seg="synthseg-"+"a".repeat(32), run="tissue-"+"b".repeat(32);
const input={path:"/data/input.nii",sha256:"hash",contrast:"T1w",field:"3",pixels:new Uint8ClampedArray([1,2]),meta:{dims:[2,1,1],shape:[2,1,1],order:[0,1,2],flips:[false,false,false]}} as unknown as Volume&{sha256:string;path:string;contrast:string;field:string};
const disk=new Map<string,Uint8Array>();
vi.mock("@tauri-apps/api/core",()=>({invoke:vi.fn()}));
vi.mock("@tauri-apps/plugin-fs",()=>({readFile:async(p:string)=>{if(!disk.has(p))throw Error("missing");return disk.get(p);}}));
function seed(field=64){
  const sha256:Record<string,string>={};
  for(let i=0;i<levels.length;i++)for(const v of views){
    const name=levels[i]+"_"+v+".u8", raw=new Uint8Array([i,100]);
    disk.set("/data/"+run+"/"+name,raw);sha256[name]=createHash("sha256").update(raw).digest("hex");
  }
  disk.set("/data/adelpha-tissue-"+seg+".json",new TextEncoder().encode(JSON.stringify({
    schema:"adelpha-tissue-b1-v1",run,seg_run:seg,input_sha256:"hash",dims:[2,1,1],
    spacing:[2,2,5],affine:[[2,0,0,0],[0,2,0,0],[0,0,5,0],[0,0,0,1]],field_mT:field,
    windows:Object.fromEntries(views.map(v=>[v,1])),units:Object.fromEntries(views.map(v=>[v,"relative"])),
    settings:{tr_ms:2000,te_ms:80,seed:2026},sha256,
  })));
}
beforeEach(()=>{disk.clear();vi.stubGlobal("crypto",webcrypto);vi.mocked(invoke).mockReset();});
afterEach(()=>vi.unstubAllGlobals());
function Controls({scanner}:{scanner?:{label:string;fieldT:number}}={}){
  const [selected,setSelected]=useState(false);
  const m=useTissueModel(input,saved,seg,false,"",async(_,action)=>action(),selected,()=>setSelected(true),scanner);
  return <><button onClick={()=>setSelected(true)}>Simulation</button><button onClick={()=>setSelected(false)}>Input</button>{m.panel}{m.selector}<div data-testid="pixels">{m.preview?.pixels[0]}</div></>;
}
it("shows only baseline quantitative maps, without analytical signal previews",async()=>{
  seed();render(<Controls/>);
  expect(screen.queryByLabelText("Model property")).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"Simulation"}));
  const select=await screen.findByLabelText("Model property");
  expect(select).toHaveValue("T1");
  expect(screen.queryByRole("option",{name:"Ideal spin echo"})).toBeNull();
  fireEvent.change(select,{target:{value:"T2"}});
  await waitFor(()=>expect(screen.getByTestId("pixels")).toHaveTextContent("0"));
  expect(screen.queryByLabelText("Preview TE (ms)")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});
it("requires explicit approval and invokes selected settings",async()=>{
  vi.mocked(invoke).mockImplementationOnce(async()=>{seed();return run;});
  render(<Controls/>);
  const b=screen.getByRole("button",{name:"Prepare quantitative phantom"});
  expect(b).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(b).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Field source"),{target:{value:"override"}});
  expect(b).toBeEnabled();
  fireEvent.click(b);
  await waitFor(()=>expect(screen.getByTestId("pixels")).toHaveTextContent("0"));
  expect(invoke).toHaveBeenCalledWith("build_tissue_model",expect.objectContaining({subject:saved,segRun:seg,settings:expect.objectContaining({field:64,allow_proxies:true})}));
});
it("rejects modified preview bytes",async()=>{
  seed();const record=await readModel(saved,input,seg);
  disk.set("/data/"+run+"/L0_signal.u8",new Uint8Array([99,100]));
  await expect(readPreview(saved,input,record!,"L0","signal")).rejects.toThrow(/checksum/);
});

it("uses the latest scanner profile field by default and saves the matching field",async()=>{
  vi.mocked(invoke).mockImplementationOnce(async()=>{seed(200);return run;});
  const {rerender}=render(<Controls scanner={{label:"Halbach",fieldT:.048}}/>);
  expect(screen.getByText("Target field: 48 mT")).toBeInTheDocument();
  rerender(<Controls scanner={{label:"AccessNeuro",fieldT:.2}}/>);
  expect(screen.getByText("Target field: 200 mT")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button",{name:"Prepare quantitative phantom"}));
  await screen.findByText(/Saved tissue-/);
  expect(invoke).toHaveBeenCalledWith("build_tissue_model",expect.objectContaining({settings:expect.objectContaining({field:200})}));
  expect(screen.getByText("/data/"+run)).toBeInTheDocument();
});
it("allows an explicit 64 mT override without changing the 200 mT scanner",async()=>{
  vi.mocked(invoke).mockImplementationOnce(async()=>{seed(64);return run;});
  render(<Controls scanner={{label:"AccessNeuro",fieldT:.2}}/>);
  fireEvent.change(screen.getByLabelText("Field source"),{target:{value:"override"}});
  fireEvent.change(screen.getByLabelText("Target field"),{target:{value:"64"}});
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button",{name:"Prepare quantitative phantom"}));
  await screen.findByText(/Saved tissue-/);
  expect(screen.getByText("Active scanner: AccessNeuro · 200 mT")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledWith("build_tissue_model",expect.objectContaining({settings:expect.objectContaining({field:64})}));
  fireEvent.change(screen.getByLabelText("Field source"),{target:{value:"scanner"}});
  expect(screen.getByText("Target field: 200 mT")).toBeInTheDocument();
  expect(screen.getByText(/Saved output field differs/)).toBeInTheDocument();
});
it("blocks unsupported scanner fields rather than silently rounding to the nearest LUT entry",()=>{
  render(<Controls scanner={{label:"Custom",fieldT:.049}}/>);
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByRole("button",{name:"Prepare quantitative phantom"})).toBeDisabled();
  expect(screen.getByText(/Unavailable or unsupported by the LUT/)).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalled();
});
