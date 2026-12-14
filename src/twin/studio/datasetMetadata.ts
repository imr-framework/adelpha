import type { Volume } from "./datasetVolume";
export type MetadataRow={label:string;value:string;source:string};
const show=(v:unknown):string|undefined=>{
  if(typeof v==="string"&&v.trim())return v.slice(0,300);
  if(typeof v==="number"&&Number.isFinite(v))return String(v);
  if(Array.isArray(v)&&v.length<=16&&v.every(x=>typeof x==="string"||typeof x==="number"))return v.join(" × ");
};
export function acquisitionMetadata(bids:Record<string,unknown>):MetadataRow[]{
  const rows:MetadataRow[]=[];
  const add=(label:string,keys:string[],unit="",scale=1)=>{
    const key=keys.find(k=>show(bids[k])!==undefined);
    if(!key){rows.push({label,value:"Not available",source:"—"});return;}
    const v=bids[key];
    const value=typeof v==="number"?String(Number((v*scale).toPrecision(8))):Array.isArray(v)&&v.every(x=>typeof x==="number")?v.map(x=>Number((x*scale).toPrecision(8))).join(" / "):scale===1?show(v):undefined;
    rows.push({label,value:value===undefined?"Unrecognized value":value+(unit?" "+unit:""),source:"JSON · "+key});
  };
  // BIDS temporal fields use seconds. Never infer these values from contrast.
  add("TR",["RepetitionTime"],"ms",1000);
  add("TE",["EchoTime"],"ms",1000);
  add("Echo train length",["EchoTrainLength","TurboFactor"]);
  add("Inversion time",["InversionTime"],"ms",1000);
  add("Flip angle",["FlipAngle"],"°");
  add("Averages",["NumberOfAverages"]);
  add("Pixel bandwidth",["PixelBandwidth"],"Hz/pixel");
  add("Effective echo spacing (phase encoding)",["EffectiveEchoSpacing"],"ms",1000);
  add("Total readout time",["TotalReadoutTime"],"ms",1000);
  add("Acquisition matrix (reported)",["AcquisitionMatrix"]);
  add("Acquisition phase matrix (reported)",["AcquisitionMatrixPE"]);
  add("Reconstruction phase matrix (reported)",["ReconMatrixPE"]);
  add("Field of view (reported; units as stored)",["FieldOfView"]);
  add("Echo spacing (reported; units as stored)",["EchoSpacing","EchoTrainSpacing"]);
  add("Slice thickness (reported)",["SliceThickness"],"mm");
  add("Spacing between slices (reported)",["SpacingBetweenSlices"],"mm");
  add("Phase encoding direction",["PhaseEncodingDirection"]);
  add("Acquisition type",["MRAcquisitionType"]);
  add("Sequence / protocol",["PulseSequenceDetails","SeriesDescription","ProtocolName","SequenceName"]);
  add("Scanner manufacturer",["Manufacturer"]);
  add("Scanner model",["ManufacturersModelName"]);
  add("Field strength (reported)",["MagneticFieldStrength"],"T");
  return rows;
}
export function imageGeometry(meta:Volume["meta"]):MetadataRow[]{
  const unit=meta.units??"unknown units";
  const dims=meta.dims??[], spacing=meta.spacing??[];
  const format=(x:number[])=>x.map(v=>Number(v.toPrecision(6))).join(" × ");
  const factor=unit==="mm"?1:unit==="m"?1000:unit==="µm"?.001:undefined;
  return [
    {label:"Native image matrix",value:format(dims),source:"NIfTI header"},
    {label:"Native voxel spacing",value:format(spacing)+" "+unit,source:"NIfTI header"},
    {label:"Image FOV (native axes)",value:factor!==undefined&&spacing.length===3&&dims.length===3?format(dims.map((n,i)=>n*spacing[i]*factor))+" mm":"Not available",source:"Derived: matrix × voxel spacing"},
    {label:"Displayed R/A/S matrix",value:meta.orientation&&meta.orientation!=="Unknown"?format(meta.shape):"Orientation unknown",source:"NIfTI affine"},
    {label:"Orientation",value:meta.orientation??"Unknown",source:"NIfTI affine"},
  ];
}
