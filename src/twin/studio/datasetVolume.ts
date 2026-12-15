import { readHeader, isNIFTI } from "nifti-reader-js";

export const fields = ["3", "1.5", "0.2", "0.064", "0.048"];
export const contrasts = ["T1w", "T2w", "T2w SPACE", "FLAIR"];
export function suggest(path: string, bids: Record<string, unknown> = {}) {
  const normalized = path.replaceAll("\\", "/");
  const name = normalized
    .split("/")
    .pop()!
    .replace(/\.nii(\.gz)?$/i, "");
  const parent = normalized.split("/").at(-2)?.toLowerCase();
  const folder: Record<string, string> = {
    "3t": "3",
    "1.5t": "1.5",
    "200mt": "0.2",
    "0.2t": "0.2",
    "64mt": "0.064",
    "48mt": "0.048",
  };
  const text = [name, bids.SeriesDescription, bids.ProtocolName].join(" ");
  const field =
    bids.MagneticFieldStrength == null
      ? folder[parent ?? ""]
      : String(Number(bids.MagneticFieldStrength));
  return {
    field: fields.includes(field) ? field : "",
    contrast: /flair/i.test(text)
      ? "FLAIR"
      : /t2/i.test(text)
        ? /space/i.test(text)
          ? "T2w SPACE"
          : "T2w"
        : /t1/i.test(text)
          ? "T1w"
          : "",
    id: name.replace(/[_-](t[12]w?|flair)([_-].*)?$/i, "") || name,
  };
}
async function unpack(bytes: Uint8Array) {
  const limit = 512 * 1024 * 1024;
  if (bytes.length > limit) throw Error("File exceeds 512 MiB.");
  if (bytes[0] !== 31 || bytes[1] !== 139) return bytes;
  const stream = new Blob([bytes as Uint8Array])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw Error("Uncompressed file exceeds 512 MiB.");
    }
    chunks.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
export async function inspect(bytes: Uint8Array) {
  const data = await unpack(bytes);
  const buffer = (
    data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data.buffer
      : data.slice().buffer
  ) as ArrayBuffer;
  if (!isNIFTI(buffer)) throw Error("Expected a single-file NIfTI image.");
  const h = readHeader(buffer);
  const dims = h.dims.slice(1, 4),
    spacing = h.pixDims.slice(1, 4);
  const n = dims.reduce((a, b) => a * b, 1);
  if (
    h.dims[0] < 3 ||
    h.dims[0] > 7 ||
    h.dims.slice(4, h.dims[0] + 1).some((x) => x !== 1) ||
    dims.some((x) => !Number.isInteger(x) || x < 1 || x > 4096) ||
    n > 128 * 1024 * 1024
  )
    throw Error("Select one 3D scalar volume (up to 128 million voxels).");
  if (spacing.some((x) => !Number.isFinite(x) || x <= 0))
    throw Error("Invalid voxel spacing.");
  const view = new DataView(buffer),
    little = h.littleEndian;
  const readers: Record<number, [number, (i: number) => number]> = {
    2: [1, (i) => view.getUint8(i)],
    256: [1, (i) => view.getInt8(i)],
    4: [2, (i) => view.getInt16(i, little)],
    512: [2, (i) => view.getUint16(i, little)],
    8: [4, (i) => view.getInt32(i, little)],
    768: [4, (i) => view.getUint32(i, little)],
    16: [4, (i) => view.getFloat32(i, little)],
    64: [8, (i) => view.getFloat64(i, little)],
  };
  const info = readers[h.datatypeCode];
  if (!info)
    throw Error("Expected real-valued integer or floating-point MRI data.");
  const [stride, read] = info;
  if (
    h.numBitsPerVoxel !== stride * 8 ||
    !Number.isInteger(h.vox_offset) ||
    h.vox_offset < (view.getInt32(0, little) === 540 ? 544 : 352) ||
    h.vox_offset + n * stride > data.length
  )
    throw Error("Incomplete or invalid NIfTI payload.");
  const affine = h.affine;
  const known = h.sform_code > 0 || h.qform_code > 0;
  const axes = dims.map((_, i) => {
    const column = affine.slice(0, 3).map((row) => row[i]);
    const axis = column
      .map(Math.abs)
      .indexOf(Math.max(...column.map(Math.abs)));
    return { axis, sign: Math.sign(column[axis]) };
  });
  if (
    known &&
    (affine.flat().some((v) => !Number.isFinite(v)) ||
      new Set(axes.map((a) => a.axis)).size !== 3 ||
      axes.some((a) => !a.sign))
  )
    throw Error(
      "Ambiguous orientation. Reorient this volume before inspection.",
    );
  const orientation = known
    ? axes.map(({ axis, sign }) => (sign > 0 ? "RAS" : "LPI")[axis]).join("")
    : "Unknown";
  const order = known
    ? [0, 1, 2].map((axis) => axes.findIndex((a) => a.axis === axis))
    : [0, 1, 2];
  const shape = order.map((i) => dims[i]),
    pitch = order.map((i) => spacing[i]);
  const slope =
    Number.isFinite(h.scl_slope) && h.scl_slope !== 0 ? h.scl_slope : 1;
  const intercept =
    h.scl_slope && Number.isFinite(h.scl_inter) ? h.scl_inter : 0;
  const value = (i: number) =>
    read(h.vox_offset + stride * i) * slope + intercept;
  const sample: number[] = [];
  for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 100000))) {
    const x = value(i);
    if (Number.isFinite(x)) sample.push(x);
  }
  if (!sample.length) throw Error("No finite image samples.");
  sample.sort((a, b) => a - b);
  let low = sample[Math.floor(sample.length * 0.005)],
    high = sample[Math.floor(sample.length * 0.995)];
  if (high <= low) {
    low = sample[0];
    high = sample[sample.length - 1];
  }
  // Display only. Retain the native affine and reference the original unscaled file.
  const pixels = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++)
    pixels[i] = ((value(i) - low) * 255) / (high - low || 1);
  return {
    pixels,
    headerInfo: {
      description:h.description,
      intent:h.intent_name,
      temporalSpacing:h.pixDims[4],
      temporalUnit:({8:"s",16:"ms",24:"µs"} as Record<number,string>)[h.xyzt_units & 56],
    },
    meta: {
      dims,
      spacing,
      units:
        ({ 1: "m", 2: "mm", 3: "µm" } as Record<number, string>)[
          h.xyzt_units & 7
        ] ?? "unknown units",
      affine: known ? affine : null,
      orientation,
      datatype: h.datatypeCode,
      shape,
      pitch,
      order,
      flips: order.map((i, j) =>
        known ? axes[i].sign !== (j === 1 ? -1 : 1) : false,
      ),
      window: [low, high],
    },
  };
}
type InspectedVolume = Awaited<ReturnType<typeof inspect>>;
export type Volume = Omit<InspectedVolume,"headerInfo"> & Partial<Pick<InspectedVolume,"headerInfo">>;
export function plane({ pixels, meta }: Volume, z: number) {
  const {
    shape: [w, h],
    dims,
    order,
    flips,
    shape,
  } = meta;
  const strides = [1, dims[0], dims[0] * dims[1]];
  const step = order.map((i, j) => strides[i] * (flips[j] ? -1 : 1));
  const start = step.reduce(
    (s, k, j) => s + (k < 0 ? (1 - shape[j]) * k : 0),
    z * step[2],
  );
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = 4 * (y * w + x);
      rgba[i] =
        rgba[i + 1] =
        rgba[i + 2] =
          pixels[start + x * step[0] + y * step[1]];
      rgba[i + 3] = 255;
    }
  return rgba;
}


// Display-only conversion. Native plane() is L-on-left, anterior-up for
// coded affines; scanner previews are x-fastest RAS, y increasing anteriorly.
export function radiologicalPlane(rgba: Uint8ClampedArray, width: number, height: number) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const src = 4 * (y * width + width - 1 - x);
      out.set(rgba.subarray(src, src + 4), 4 * (y * width + x));
    }
  return out;
}

export function scannerAxialPlane(values: readonly number[], width: number, height: number, slice: number, peak: number) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const src = slice * width * height + (height - 1 - y) * width + width - 1 - x;
      const v = Math.round(255 * values[src] / peak);
      rgba.set([v, v, v, 255], 4 * (y * width + x));
    }
  return rgba;
}

// C3 quantitative comparison previews are rendered from saved float data,
// not the irreversible 8-bit preview stored by the preparation worker.
export async function readComparisonFloat(bytes: Uint8Array, shape: readonly number[]): Promise<Float32Array> {
  const data = await unpack(bytes);
  const buffer = data.slice().buffer as ArrayBuffer;
  if (!isNIFTI(buffer)) throw Error("Expected normalized comparison NIfTI.");
  const h = readHeader(buffer);
  const n = shape.reduce((a,b)=>a*b,1);
  if(h.dims[0]!==3 || shape.length!==3 || shape.some((size,i)=>size!==h.dims[i+1]||!Number.isInteger(size)||size<1)
    || n>1048576 || h.datatypeCode!==16 || h.numBitsPerVoxel!==32
    || !Number.isInteger(h.vox_offset) || h.vox_offset<(new DataView(buffer).getInt32(0,h.littleEndian)===540?544:352)
    || h.vox_offset+4*n>data.length)throw Error("Invalid normalized comparison volume.");
  const slope=Number.isFinite(h.scl_slope)&&h.scl_slope!==0?h.scl_slope:1;
  const offset=h.scl_slope&&Number.isFinite(h.scl_inter)?h.scl_inter:0;
  const view=new DataView(buffer), values=new Float32Array(n);
  for(let i=0;i<n;i++){
    values[i]=view.getFloat32(h.vox_offset+4*i,h.littleEndian)*slope+offset;
    if(!Number.isFinite(values[i]))throw Error("Nonfinite normalized comparison values.");
  }
  return values;
}
export function comparisonDisplayPeak(values: Float32Array): number {
  const sample:number[]=[];
  for(let i=0;i<values.length;i+=Math.max(1,Math.floor(values.length/100000))){
    const v=values[i];
    if(Number.isFinite(v)&&v>0)sample.push(v);
  }
  sample.sort((a,b)=>a-b);
  return sample.length?sample[Math.floor((sample.length-1)*.995)]||1:1;
}
export function displayByte(value:number, low:number, high:number):number {
  return Math.round(255*Math.min(1,Math.max(0,(value-low)/(high-low))));
}
