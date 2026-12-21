import { describe, expect, it } from "vitest";

import { windingStep } from "./coilStep";
import { windingStepName, windingStl, windingStlName } from "./coilStl";

describe("windingStl", () => {
  it("writes a binary tube solid in millimetres", () => {
    const bytes = windingStl({
      vertices: [],
      faces: [],
      colors: [],
      wires: [
        {
          group: 0,
          closed: true,
          points: [
            [0, 0, 0],
            [0.05, 0, 0],
            [0.05, 0.05, 0],
            [0, 0.05, 0],
          ],
        },
      ],
      wire_radius: 0.002,
      stream_min: 0,
      stream_max: 1,
    });
    expect(new TextDecoder().decode(bytes.slice(0, 24))).toBe("Adelpha gradient winding");
    const count = new DataView(bytes.buffer).getUint32(80, true);
    expect(count).toBeGreaterThan(10);
    expect(bytes.byteLength).toBe(84 + count * 50);
  });

  it("names the file from former and axis", () => {
    expect(windingStlName("circular", "x")).toBe("circular-x-gradient.stl");
    expect(windingStepName("circular", "x")).toBe("circular-x-gradient.step");
  });

  it("caps an open continuous path and writes a tessellated STEP", () => {
    const layout = {
      vertices: [],
      faces: [],
      colors: [],
      wires: [
        {
          group: 0,
          closed: false,
          points: [
            [0, 0, 0],
            [0.04, 0, 0],
            [0.08, 0.01, 0],
            [0.12, 0.01, 0.01],
          ],
        },
      ],
      wire_radius: 0.002,
      stream_min: 0,
      stream_max: 1,
    };
    const stl = windingStl(layout);
    const count = new DataView(stl.buffer).getUint32(80, true);
    expect(count).toBeGreaterThan(20);
    const step = new TextDecoder().decode(windingStep(layout));
    expect(step.startsWith("ISO-10303-21;")).toBe(true);
    expect(step).toContain("MANIFOLD_SOLID_BREP");
    expect(step).toContain("ADVANCED_FACE");
    expect(step).toContain("CLOSED_SHELL");
  });
});
