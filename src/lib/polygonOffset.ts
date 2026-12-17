import ClipperLib from 'clipper-lib';
import type { LoopPoint } from '../types/operations';

export type OutlineWallSide = 'exterior' | 'interior';

/** Integer scale for Clipper (0.001 mm resolution). */
export const CLIPPER_SCALE = 1000;

export interface PolygonOffsetOptions {
  /** Round joins at convex corners (CAM tool corner radius behavior). */
  joinType?: ClipperLib.JoinType;
  /** Miter limit when joinType is jtMiter. */
  miterLimit?: number;
  /** Arc tolerance for round joins, in scaled units. */
  arcTolerance?: number;
  /** Resample longest edges to at most this length (mm). 0 = keep Clipper output. */
  maxSegmentLen?: number;
  wallSide?: OutlineWallSide;
}

/**
 * Round-join arc chord tolerance for CAM tool-centerline offsets.
 * Clipper's default-scale 0.25 mm chords cut through acute tips (island corners);
 * keep this tight so offset clearance stays within ~1% of the tool radius.
 */
export function camArcToleranceMm(absOffsetMm: number, maxSegmentLenMm = 0.3): number {
  const segTol = Math.max(maxSegmentLenMm, 0.08);
  return Math.min(0.025, Math.max(0.006, segTol * 0.08, Math.abs(absOffsetMm) * 0.015));
}

const DEFAULT_OPTIONS: Required<PolygonOffsetOptions> = {
  joinType: ClipperLib.JoinType.jtRound,
  miterLimit: 2,
  // 0.025 mm — matches outline Minkowski offsets; 0.25 mm was clipping sharp tips.
  arcTolerance: 0.025 * CLIPPER_SCALE,
  maxSegmentLen: 0,
  wallSide: 'exterior',
};

function toClipperPath(loop: LoopPoint[]): ClipperLib.Path {
  return loop.map((p) => ({
    X: Math.round(p.x * CLIPPER_SCALE),
    Y: Math.round(p.y * CLIPPER_SCALE),
  }));
}

function fromClipperPath(path: ClipperLib.Path, z: number): LoopPoint[] {
  return path.map((p) => ({
    x: p.X / CLIPPER_SCALE,
    y: p.Y / CLIPPER_SCALE,
    z,
  }));
}

function densifyLoop(loop: LoopPoint[], maxSegmentLen: number): LoopPoint[] {
  if (loop.length < 2 || maxSegmentLen <= 0) return loop;

  const result: LoopPoint[] = [];
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    if (i === 0) result.push({ ...a });

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len <= maxSegmentLen) {
      if (i < loop.length - 1) result.push({ ...b });
      continue;
    }

    const steps = Math.ceil(len / maxSegmentLen);
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      result.push({
        x: a.x + dx * t,
        y: a.y + dy * t,
        z: a.z + (b.z - a.z) * t,
      });
    }
  }

  return result;
}

function removeDuplicateClosingPoint(loop: LoopPoint[]): LoopPoint[] {
  if (loop.length < 2) return loop;
  const first = loop[0];
  const last = loop[loop.length - 1];
  if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-6) {
    return loop.slice(0, -1);
  }
  return loop;
}

/** Remove near-duplicate/collinear vertices without collapsing the loop shape. */
export function cleanClosedOffsetLoop(loop: LoopPoint[]): LoopPoint[] {
  if (loop.length < 3) return loop.map((p) => ({ ...p }));

  const z = loop[0]?.z ?? 0;
  const path = toClipperPath(loop);
  const cleaned = ClipperLib.Clipper.CleanPolygon(path, 0.02 * CLIPPER_SCALE);
  if (cleaned.length < 3) return loop.map((p) => ({ ...p }));

  return removeDuplicateClosingPoint(fromClipperPath(cleaned, z));
}

/**
 * Constant-distance offset of a closed XY loop using Angus Johnson's Clipper.
 *
 * Winding contract (enforced upstream in mesh selection):
 * - exterior walls: CCW → positive delta expands away from the part
 * - interior void walls: CW → negative delta insets into the void
 *
 * Pass `magnitude * offsetSign` as deltaMm (offsetSign: exterior +1, interior −1).
 */
function finalizeOffsetLoops(
  solution: ClipperLib.Path[],
  z: number,
  maxSegmentLen: number
): LoopPoint[][] {
  const loops: LoopPoint[][] = [];
  for (const path of solution) {
    if (path.length < 3) continue;
    let loop = removeDuplicateClosingPoint(fromClipperPath(path, z));
    if (maxSegmentLen > 0) loop = densifyLoop(loop, maxSegmentLen);
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

/** Offset a closed loop and return every resulting closed path (splits included). */
export function offsetClosedLoops2DAll(
  loop: LoopPoint[],
  deltaMm: number,
  options: PolygonOffsetOptions = {}
): LoopPoint[][] {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  if (loop.length < 3) return [];
  if (Math.abs(deltaMm) < 1e-9) return [loop.map((p) => ({ ...p }))];

  const z = loop[0]?.z ?? 0;
  const clipperOffset = new ClipperLib.ClipperOffset(opts.miterLimit, opts.arcTolerance);
  clipperOffset.AddPath(toClipperPath(loop), opts.joinType, ClipperLib.EndType.etClosedPolygon);
  const solution: ClipperLib.Path[] = [];
  clipperOffset.Execute(solution, deltaMm * CLIPPER_SCALE);
  return finalizeOffsetLoops(solution, z, opts.maxSegmentLen);
}

export function offsetClosedLoop2D(
  loop: LoopPoint[],
  deltaMm: number,
  options: PolygonOffsetOptions = {}
): LoopPoint[] {
  const loops = offsetClosedLoops2DAll(loop, deltaMm, options);
  if (loops.length === 0) return loop.map((p) => ({ ...p }));

  const wantLargest = deltaMm >= 0;
  let best = loops[0];
  let bestArea = Math.abs(
    best.reduce((a, p, i) => {
      const q = best[(i + 1) % best.length];
      return a + p.x * q.y - q.x * p.y;
    }, 0) / 2
  );
  for (let i = 1; i < loops.length; i++) {
    const area = Math.abs(
      loops[i].reduce((a, p, j) => {
        const q = loops[i][(j + 1) % loops[i].length];
        return a + p.x * q.y - q.x * p.y;
      }, 0) / 2
    );
    if (wantLargest ? area > bestArea : area < bestArea) {
      best = loops[i];
      bestArea = area;
    }
  }
  return best;
}

function executeBooleanLoops2D(
  clipType: ClipperLib.ClipType,
  subjects: LoopPoint[][],
  clips: LoopPoint[][],
  z: number
): LoopPoint[][] {
  const clipper = new ClipperLib.Clipper();
  for (const subject of subjects) {
    if (subject.length < 3) continue;
    clipper.AddPath(toClipperPath(subject), ClipperLib.PolyType.ptSubject, true);
  }
  for (const clip of clips) {
    if (clip.length < 3) continue;
    clipper.AddPath(toClipperPath(clip), ClipperLib.PolyType.ptClip, true);
  }
  const solution: ClipperLib.Path[] = [];
  clipper.Execute(
    clipType,
    solution,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero
  );
  return finalizeOffsetLoops(solution, z, 0);
}

/**
 * Boolean difference: subject minus clip holes (for pocket islands / bosses).
 * Returns all resulting contours (outers and hole rings).
 */
export function differenceLoops2D(
  subject: LoopPoint[],
  holes: LoopPoint[][],
  z = subject[0]?.z ?? 0
): LoopPoint[][] {
  if (subject.length < 3) return [];
  if (holes.length === 0) return [subject.map((p) => ({ ...p }))];
  return executeBooleanLoops2D(ClipperLib.ClipType.ctDifference, [subject], holes, z);
}

/** Boolean union of closed XY loops — largest resulting contour first. */
export function unionLoops2D(
  loops: LoopPoint[][],
  z = loops[0]?.[0]?.z ?? 0
): LoopPoint[][] {
  const usable = loops.filter((l) => l.length >= 3);
  if (usable.length === 0) return [];
  if (usable.length === 1) return [usable[0].map((p) => ({ ...p }))];
  return executeBooleanLoops2D(
    ClipperLib.ClipType.ctUnion,
    [usable[0]],
    usable.slice(1),
    z
  ).sort((a, b) => Math.abs(signedAreaLoop(b)) - Math.abs(signedAreaLoop(a)));
}

/** Boolean intersection of two closed XY loops — smallest resulting contour first. */
export function intersectLoops2D(
  a: LoopPoint[],
  b: LoopPoint[],
  z = a[0]?.z ?? 0
): LoopPoint[][] {
  if (a.length < 3 || b.length < 3) return [];
  return executeBooleanLoops2D(ClipperLib.ClipType.ctIntersection, [a], [b], z).sort(
    (x, y) => Math.abs(signedAreaLoop(x)) - Math.abs(signedAreaLoop(y))
  );
}

function signedAreaLoop(loop: LoopPoint[]): number {
  let area = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    area += a.x * b.y - b.x * a.y;
  }
  return area / 2;
}

export interface RegionLoops2D {
  outers: LoopPoint[][];
  holes: LoopPoint[][];
}

function pointInLoop2D(x: number, y: number, loop: LoopPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const xi = loop[i].x;
    const yi = loop[i].y;
    const xj = loop[j].x;
    const yj = loop[j].y;
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 0.0) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function loopCentroid(loop: LoopPoint[]): { x: number; y: number } {
  let x = 0;
  let y = 0;
  for (const p of loop) {
    x += p.x;
    y += p.y;
  }
  const n = Math.max(loop.length, 1);
  return { x: x / n, y: y / n };
}

function orientLoopAreaSign(loop: LoopPoint[], wantPositive: boolean): LoopPoint[] {
  const area = signedAreaLoop(loop);
  const positive = area >= 0;
  if (positive === wantPositive) return loop.map((p) => ({ ...p }));
  return [...loop].reverse().map((p) => ({ ...p }));
}

/**
 * Classify unordered Clipper contours into region outers (CCW) and holes (CW)
 * by nesting (largest unbound loops are outers; loops inside them are holes).
 */
export function classifyRegionLoops2D(loops: LoopPoint[][]): RegionLoops2D {
  const usable = loops.filter((l) => l.length >= 3 && Math.abs(signedAreaLoop(l)) > 1e-8);
  const sorted = [...usable].sort(
    (a, b) => Math.abs(signedAreaLoop(b)) - Math.abs(signedAreaLoop(a))
  );
  const outers: LoopPoint[][] = [];
  const holes: LoopPoint[][] = [];

  for (const loop of sorted) {
    const c = loopCentroid(loop);
    const insideOuter = outers.some((o) => pointInLoop2D(c.x, c.y, o));
    if (!insideOuter) {
      outers.push(orientLoopAreaSign(loop, true));
      continue;
    }
    // Loop inside an outer: hole unless it sits inside an existing hole (nested island).
    const insideHole = holes.some((h) => pointInLoop2D(c.x, c.y, h));
    if (insideHole) {
      outers.push(orientLoopAreaSign(loop, true));
    } else {
      holes.push(orientLoopAreaSign(loop, false));
    }
  }
  return { outers, holes };
}

/**
 * Offset a planar region (outers CCW, holes CW) by deltaMm.
 * Negative delta erodes the pocket (shrink outers, expand holes) via
 * independent offsets + boolean difference — ClipperOffset alone does not
 * preserve hole topology, which previously collapsed fill to a single ring.
 */
export function offsetRegionLoops2D(
  outers: LoopPoint[][],
  holes: LoopPoint[][],
  deltaMm: number,
  options: PolygonOffsetOptions = {}
): RegionLoops2D {
  const usableOuters = outers.filter((l) => l.length >= 3);
  const usableHoles = holes.filter((l) => l.length >= 3);
  if (usableOuters.length === 0) return { outers: [], holes: [] };

  if (Math.abs(deltaMm) < 1e-9) {
    return {
      outers: usableOuters.map((l) => l.map((p) => ({ ...p }))),
      holes: usableHoles.map((l) => l.map((p) => ({ ...p }))),
    };
  }

  // Erosion: shrink outers, expand holes, then re-boolean.
  // Dilation: expand outers, shrink holes, then re-boolean.
  const outerDelta = deltaMm;
  const holeDelta = -deltaMm;

  const nextOuterParts: LoopPoint[][] = [];
  for (const outer of usableOuters) {
    nextOuterParts.push(
      ...offsetClosedLoops2DAll(orientLoopAreaSign(outer, true), outerDelta, options)
    );
  }

  const nextHoleParts: LoopPoint[][] = [];
  for (const hole of usableHoles) {
    // Expand/shrink from the hole's filled disk (CCW), then store as keepouts.
    const expanded = offsetClosedLoops2DAll(
      orientLoopAreaSign(hole, true),
      holeDelta,
      options
    );
    for (const part of expanded) {
      if (part.length >= 3) nextHoleParts.push(orientLoopAreaSign(part, true));
    }
  }

  if (nextOuterParts.length === 0) return { outers: [], holes: [] };

  if (nextHoleParts.length === 0) {
    return {
      outers: nextOuterParts.map((l) => orientLoopAreaSign(l, true)),
      holes: [],
    };
  }

  // Punch expanded holes out of each shrunk outer, then classify nesting.
  const combined: LoopPoint[][] = [];
  for (const outer of nextOuterParts) {
    const diffs = differenceLoops2D(orientLoopAreaSign(outer, true), nextHoleParts);
    combined.push(...diffs);
  }
  return classifyRegionLoops2D(combined);
}

/** All closed contours of a region (outers + holes), for contour-parallel cutting. */
export function regionBoundaryLoops(region: RegionLoops2D): LoopPoint[][] {
  return [...region.outers, ...region.holes].filter((l) => l.length >= 3);
}
