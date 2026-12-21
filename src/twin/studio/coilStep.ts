import type { CoilLayout } from "../mri/api";
import { windingWireTriangles } from "./coilStl";

function keyOf(point: number[]) {
  return point.map((value) => value.toFixed(5)).join(",");
}

function subtract(a: number[], b: number[]) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross(a: number[], b: number[]) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot(a: number[], b: number[]) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize(a: number[]) {
  const mag = Math.hypot(a[0], a[1], a[2]);
  return mag > 1e-15 ? [a[0] / mag, a[1] / mag, a[2] / mag] : null;
}

function fmt(values: number[]) {
  return values.map((value) => value.toFixed(5)).join(",");
}

/** Faceted STEP solid of the same millimetre tube mesh used for STL export. */
export function windingStep(layout: CoilLayout) {
  const groups = windingWireTriangles(layout);
  const entities: string[] = [
    "#1=APPLICATION_CONTEXT('core data for automotive mechanical design processes');",
    "#2=APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#1);",
    "#3=PRODUCT_CONTEXT('',#1,'mechanical');",
    "#4=PRODUCT('winding','winding','',(#3));",
    "#5=PRODUCT_DEFINITION_FORMATION('','',#4);",
    "#6=PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');",
    "#7=PRODUCT_DEFINITION('design','',#5,#6);",
    "#8=PRODUCT_DEFINITION_SHAPE('','',#7);",
  ];
  let next = 9;
  const solids: string[] = [];

  groups.forEach((triangles, groupIndex) => {
    const points: number[][] = [];
    const pointIndex = new Map<string, number>();
    const vertexIds: number[] = [];
    const cartesianIds: number[] = [];

    const vertexOf = (point: number[]) => {
      const key = keyOf(point);
      const existing = pointIndex.get(key);
      if (existing != null) return existing;
      const cartesian = next;
      const vertex = next + 1;
      next += 2;
      const index = points.length;
      pointIndex.set(key, index);
      points.push(point);
      cartesianIds.push(cartesian);
      vertexIds.push(vertex);
      entities.push(`#${cartesian}=CARTESIAN_POINT('',(${fmt(point)}));`);
      entities.push(`#${vertex}=VERTEX_POINT('',#${cartesian});`);
      return index;
    };

    const edgeIds = new Map<string, { id: number; start: number; end: number }>();
    const edgeOf = (start: number, end: number) => {
      const key = start < end ? `${start}:${end}` : `${end}:${start}`;
      const existing = edgeIds.get(key);
      if (existing) return existing;
      const direction = normalize(subtract(points[end], points[start]));
      if (!direction) return null;
      const dirId = next;
      const vecId = next + 1;
      const lineId = next + 2;
      const edgeId = next + 3;
      next += 4;
      entities.push(`#${dirId}=DIRECTION('',(${fmt(direction)}));`);
      entities.push(`#${vecId}=VECTOR('',#${dirId},1.);`);
      entities.push(`#${lineId}=LINE('',#${cartesianIds[start]},#${vecId});`);
      entities.push(`#${edgeId}=EDGE_CURVE('',#${vertexIds[start]},#${vertexIds[end]},#${lineId},.T.);`);
      const edge = { id: edgeId, start, end };
      edgeIds.set(key, edge);
      return edge;
    };

    const faces: number[] = [];
    for (const triangle of triangles) {
      const ids = triangle.map(vertexOf);
      if (ids[0] === ids[1] || ids[1] === ids[2] || ids[2] === ids[0]) continue;
      const normal = normalize(cross(subtract(points[ids[1]], points[ids[0]]), subtract(points[ids[2]], points[ids[0]])));
      let ref = normalize(subtract(points[ids[1]], points[ids[0]]));
      if (!normal || !ref) continue;
      ref = normalize([
        ref[0] - normal[0] * dot(ref, normal),
        ref[1] - normal[1] * dot(ref, normal),
        ref[2] - normal[2] * dot(ref, normal),
      ]);
      if (!ref) continue;
      const oriented: string[] = [];
      let usable = true;
      for (let corner = 0; corner < 3; corner += 1) {
        const start = ids[corner];
        const end = ids[(corner + 1) % 3];
        const edge = edgeOf(start, end);
        if (!edge) {
          usable = false;
          break;
        }
        const sense = edge.start === start && edge.end === end ? ".T." : ".F.";
        const orientedId = next;
        next += 1;
        entities.push(`#${orientedId}=ORIENTED_EDGE('',*,*,#${edge.id},${sense});`);
        oriented.push(`#${orientedId}`);
      }
      if (!usable) continue;
      const loop = next;
      const bound = next + 1;
      const origin = next + 2;
      const normalId = next + 3;
      const refId = next + 4;
      const axis = next + 5;
      const plane = next + 6;
      const face = next + 7;
      next += 8;
      entities.push(`#${loop}=EDGE_LOOP('',(${oriented.join(",")}));`);
      entities.push(`#${bound}=FACE_OUTER_BOUND('',#${loop},.T.);`);
      entities.push(`#${origin}=CARTESIAN_POINT('',(${fmt(points[ids[0]])}));`);
      entities.push(`#${normalId}=DIRECTION('',(${fmt(normal)}));`);
      entities.push(`#${refId}=DIRECTION('',(${fmt(ref)}));`);
      entities.push(`#${axis}=AXIS2_PLACEMENT_3D('',#${origin},#${normalId},#${refId});`);
      entities.push(`#${plane}=PLANE('',#${axis});`);
      entities.push(`#${face}=ADVANCED_FACE('',(#${bound}),#${plane},.T.);`);
      faces.push(face);
    }
    if (!faces.length) return;
    const shell = next;
    const solid = next + 1;
    next += 2;
    const faceRefs = faces.map((face) => `#${face}`);
    const shellLines = [];
    for (let index = 0; index < faceRefs.length; index += 12) {
      shellLines.push(faceRefs.slice(index, index + 12).join(","));
    }
    entities.push(`#${shell}=CLOSED_SHELL('',(\n${shellLines.join(",\n")}\n));`);
    entities.push(`#${solid}=MANIFOLD_SOLID_BREP('winding-${groupIndex + 1}',#${shell});`);
    solids.push(`#${solid}`);
  });

  if (!solids.length) throw new Error("Could not build a STEP solid from the continuous winding.");

  const origin = next;
  const normal = next + 1;
  const ref = next + 2;
  const axis = next + 3;
  const length = next + 4;
  const angle = next + 5;
  const solidAngle = next + 6;
  const uncertainty = next + 7;
  const context = next + 8;
  const shape = next + 9;
  const definition = next + 10;
  entities.push(`#${origin}=CARTESIAN_POINT('',(0.,0.,0.));`);
  entities.push(`#${normal}=DIRECTION('',(0.,0.,1.));`);
  entities.push(`#${ref}=DIRECTION('',(1.,0.,0.));`);
  entities.push(`#${axis}=AXIS2_PLACEMENT_3D('',#${origin},#${normal},#${ref});`);
  entities.push(`#${length}=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));`);
  entities.push(`#${angle}=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));`);
  entities.push(`#${solidAngle}=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());`);
  entities.push(
    `#${uncertainty}=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-6),#${length},'distance_accuracy_value','confusion accuracy');`,
  );
  entities.push(
    `#${context}=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#${uncertainty}))GLOBAL_UNIT_ASSIGNED_CONTEXT((#${length},#${angle},#${solidAngle}))REPRESENTATION_CONTEXT('Context3D','3D'));`,
  );
  entities.push(`#${shape}=ADVANCED_BREP_SHAPE_REPRESENTATION('',(${[...solids, `#${axis}`].join(",")}),#${context});`);
  entities.push(`#${definition}=SHAPE_DEFINITION_REPRESENTATION(#8,#${shape});`);

  return new TextEncoder().encode(
    [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_DESCRIPTION(('Adelpha gradient winding'),'2;1');",
      "FILE_NAME('winding.step','2026-12-21T00:00:00',('Adelpha'),('Adelpha'),'Adelpha','Adelpha','');",
      "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
      "ENDSEC;",
      "DATA;",
      ...entities,
      "ENDSEC;",
      "END-ISO-10303-21;",
      "",
    ].join("\n"),
  );
}
