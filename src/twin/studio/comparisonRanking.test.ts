import { expect,it } from "vitest";
import { rankRuns,rankableMetrics,metricDirection,type MetricRun } from "./comparisonRanking";
const run=(id:string,paired:number|null,ssim:number|null,delta:number|null):MetricRun=>({id,label:"L0",signed:"",absolute:"",rows:[
  {metric:"NRMSE",unit:"%",reference:null,simulation:null,delta:null,paired,note:""},
  {metric:"3D SSIM",unit:"unitless",reference:null,simulation:null,delta:null,paired:ssim,note:""},
  {metric:"WM/GM signal ratio",unit:"unitless",reference:1,simulation:delta===null?null:1+delta,delta,paired:null,note:""},
  {metric:"Dice",unit:"%",reference:null,simulation:null,delta:null,paired:null,note:""},
  {metric:"Applied X rotation",unit:"degrees",reference:null,simulation:null,delta:null,paired:10,note:""},
]});
it("ranks lower error, higher similarity, and absolute reference discrepancy separately",()=>{
 const runs=[run("a",10,.8,-.4),run("b",5,.7,.1),run("c",null,.9,null)];
 expect(rankRuns(runs,"NRMSE").map(r=>[r.run.id,r.rank])).toEqual([["b",1],["a",2],["c",null]]);
 expect(rankRuns(runs,"3D SSIM").map(r=>r.run.id)).toEqual(["c","a","b"]);
 expect(rankRuns(runs,"WM/GM signal ratio").map(r=>r.run.id)).toEqual(["b","a","c"]);
 expect(rankableMetrics(runs)).toEqual(["NRMSE","3D SSIM","WM/GM signal ratio"]);
 expect(metricDirection("Applied X rotation")).toBeUndefined();
});
it("preserves ties and distinct acquisitions with the same tissue level",()=>{
 const r=rankRuns([run("a",5,.8,0),run("b",5,.8,0),run("c",6,.7,-.2)],"NRMSE");
 expect(r.map(x=>[x.run.id,x.rank])).toEqual([["a",1],["b",1],["c",3]]);
});
