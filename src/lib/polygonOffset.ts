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

const DEFAULT_OPTIONS: Required<PolygonOffsetOptions> = {
  joinType: ClipperLib.JoinType.jtRound,
  miterLimit: 2,
  arcTolerance: 0.25 * CLIPPER_SCALE,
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

function pathArea2D(path: ClipperLib.Path): number {
  let area = 0;
  for (let i = 0; i < path.length; i++) {
    const a = path[i];
    const b = path[(i + 1) % path.length];
    area += a.X * b.Y - b.X * a.Y;
  }
  return area / 2;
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

  const clipper = new ClipperLib.Clipper();
  clipper.AddPath(toClipperPath(subject), ClipperLib.PolyType.ptSubject, true);
  for (const hole of holes) {
    if (hole.length < 3) continue;
    clipper.AddPath(toClipperPath(hole), ClipperLib.PolyType.ptClip, true);
  }
  const solution: ClipperLib.Path[] = [];
  clipper.Execute(
    ClipperLib.ClipType.ctDifference,
    solution,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero
  );
  return finalizeOffsetLoops(solution, z, 0);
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

/**
 * Offset a planar region (outers CCW, holes CW) by deltaMm.
 * Negative delta erodes the pocket (shrink outers, expand holes).
 */
export function offsetRegionLoops2D(
  outers: LoopPoint[][],
  holes: LoopPoint[][],
  deltaMm: number,
  options: PolygonOffsetOptions = {}
): RegionLoops2D {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const usableOuters = outers.filter((l) => l.length >= 3);
  const usableHoles = holes.filter((l) => l.length >= 3);
  if (usableOuters.length === 0) return { outers: [], holes: [] };

  const z = usableOuters[0][0]?.z ?? 0;
  if (Math.abs(deltaMm) < 1e-9) {
    return {
      outers: usableOuters.map((l) => l.map((p) => ({ ...p }))),
      holes: usableHoles.map((l) => l.map((p) => ({ ...p }))),
    };
  }

  const clipperOffset = new ClipperLib.ClipperOffset(opts.miterLimit, opts.arcTolerance);
  for (const outer of usableOuters) {
    // Positive area (CCW) = outer boundary.
    const path = toClipperPath(outer);
    if (pathArea2D(path) < 0) path.reverse();
    clipperOffset.AddPath(path, opts.joinType, ClipperLib.EndType.etClosedPolygon);
  }
  for (const hole of usableHoles) {
    // Negative area (CW) = hole.
    const path = toClipperPath(hole);
    if (pathArea2D(path) > 0) path.reverse();
    clipperOffset.AddPath(path, opts.joinType, ClipperLib.EndType.etClosedPolygon);
  }

  const solution: ClipperLib.Path[] = [];
  clipperOffset.Execute(solution, deltaMm * CLIPPER_SCALE);

  const nextOuters: LoopPoint[][] = [];
  const nextHoles: LoopPoint[][] = [];
  for (const path of solution) {
    if (path.length < 3) continue;
    let loop = removeDuplicateClosingPoint(fromClipperPath(path, z));
    if (opts.maxSegmentLen > 0) loop = densifyLoop(loop, opts.maxSegmentLen);
    if (loop.length < 3) continue;
    const area = signedAreaLoop(loop);
    if (Math.abs(area) < 1e-8) continue;
    if (area > 0) nextOuters.push(loop);
    else nextHoles.push(loop);
  }
  return { outers: nextOuters, holes: nextHoles };
}

/** All closed contours of a region (outers + holes), for contour-parallel cutting. */
export function regionBoundaryLoops(region: RegionLoops2D): LoopPoint[][] {
  return [...region.outers, ...region.holes].filter((l) => l.length >= 3);
}
