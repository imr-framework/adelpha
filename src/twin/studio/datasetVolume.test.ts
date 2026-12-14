// @vitest-environment node
import { gzipSync } from "node:zlib";
import { it, expect } from "vitest";
import { inspect, plane, suggest } from "./datasetVolume";
function fixture() {
  const bytes = new Uint8Array(360),
    v = new DataView(bytes.buffer);
  v.setInt32(0, 348, true);
  [3, 2, 2, 2, 1, 1, 1, 1].forEach((x, i) => v.setInt16(40 + i * 2, x, true));
  v.setInt16(70, 2, true);
  v.setInt16(72, 8, true);
  [1, 1, 1, 3].forEach((x, i) => v.setFloat32(76 + 4 * i, x, true));
  v.setFloat32(108, 352, true);
  v.setFloat32(112, 2, true);
  v.setFloat32(116, 7, true);
  bytes[123] = 2;
  v.setInt16(254, 1, true);
  [-1, 1, 3].forEach((x, i) => v.setFloat32(280 + i * 20, x, true));
  bytes.set([110, 43, 49, 0], 344);
  bytes.set([0, 1, 2, 3, 4, 5, 6, 7], 352);
  return bytes;
}
it("infers Monash fields without conflating input and reference", () => {
  expect(suggest("/POCEMR001/3T/POCEMR001_T2.nii.gz")).toEqual({
    field: "3",
    contrast: "T2w",
    id: "POCEMR001",
  });
  expect(suggest("/POCEMR001/64mT/POCEMR001_FLAIR.nii.gz").field).toBe("0.064");
  expect(suggest("unknown.nii").field).toBe("");
  expect(
    suggest("test.nii", {
      MagneticFieldStrength: 1.5,
      SeriesDescription: "T2 SPACE",
    }),
  ).toMatchObject({ field: "1.5", contrast: "T2w SPACE" });
});
it("reads scaled LAS geometry and shows anterior up and left on left", async () => {
  const vol = await inspect(fixture());
  expect(vol.meta).toMatchObject({
    orientation: "LAS",
    units: "mm",
    spacing: [1, 1, 3],
    window: [7, 21],
  });
  expect(plane(vol, 0)[0]).toBe(109);
  expect(plane(vol, 1)[0]).toBe(255);
});
it("reads compressed data identically", async () => {
  expect(await inspect(new Uint8Array(gzipSync(fixture())))).toEqual(
    await inspect(fixture()),
  );
});
it("rejects truncated data and multiple time points", async () => {
  const bytes = fixture();
  await expect(inspect(bytes.slice(0, -1))).rejects.toThrow(/payload/);
  bytes[40] = 4;
  bytes[48] = 2;
  await expect(inspect(bytes)).rejects.toThrow(/3D/);
});
