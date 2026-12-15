// C5: metric-specific ordering only, never a composite quality score.
export type MetricRow={metric:string;unit:string;reference:number|null;simulation:number|null;delta:number|null;paired:number|null;note:string};
export type MetricRun={id:string;label:string;rows:MetricRow[];signed:string;absolute:string};
export type Direction="lower"|"higher"|"absolute-paired"|"absolute-delta";
const paired:Record<string,Direction>={
  "NRMSE":"lower","RMSE":"lower","MAE":"lower","Signed bias (sim − ref)":"absolute-paired",
  "3D SSIM":"higher","NMI":"higher","Wasserstein-1 intensity distance":"lower",
};
export function metricDirection(name:string):Direction|undefined {
  if(Object.hasOwn(paired,name))return paired[name];
  if(/^(WM|GM|CSF) (mean signal|intensity CV)$/.test(name)
    || /^(WM\/GM|CSF\/WM) signal ratio$/.test(name)
    || /^(WM−GM|CSF−WM) signed contrast$/.test(name)
    || name==="WM/GM CJV" || /^WM [XYZ] (lag-1 correlation|correlation length)$/.test(name))return "absolute-delta";
  return undefined;
}
export function rankRuns(runs:MetricRun[],metric:string){
  const direction=metricDirection(metric);
  if(!direction)return [];
  const entries=runs.map(run=>{
    const row=run.rows.find(m=>m.metric===metric);
    const raw=direction==="absolute-delta"?row?.delta:row?.paired;
    const score=typeof raw==="number"&&Number.isFinite(raw)?(direction.startsWith("absolute")?Math.abs(raw):raw):null;
    return {run,row,score,rank:null as number|null};
  });
  entries.sort((a,b)=>a.score===null?(b.score===null?0:1):b.score===null?-1:direction==="higher"?b.score-a.score:a.score-b.score);
  let last:number|null=null, rank=0;
  entries.forEach((entry,i)=>{
    if(entry.score===null)return;
    if(last===null||Math.abs(entry.score-last)>1e-10*Math.max(1,Math.abs(last)))rank=i+1;
    entry.rank=rank;last=entry.score;
  });
  return entries;
}
export function rankableMetrics(runs:MetricRun[]):string[]{
  return [...new Set(runs.flatMap(r=>r.rows.map(m=>m.metric)))].filter(name=>rankRuns(runs,name).some(entry=>entry.rank!==null));
}
