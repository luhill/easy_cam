/**
 * Stepped-wall outline silhouette — run with: npx tsx src/lib/outlineSteppedWall.test.ts
 */
import fs from 'node:fs';
import { STLLoader } from 'three-stdlib';
import { MeshIndex, profileLoopForWallDepth } from './meshSelection';
import { signedLoopArea2D } from './geometryProcessing';
import type { LoopPoint } from '../types/operations';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function loopBounds(loop: LoopPoint[]) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of loop) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
}

const buf = fs.readFileSync(new URL('../../public/samples/easycam.stl', import.meta.url));
const geo = new STLLoader().parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const mesh = new MeshIndex(geo);

const mainExterior = mesh.edgeLoops.find(
  (el) => el.wallSide === 'exterior' && el.topLoop.length >= 200
);
assert(mainExterior !== undefined, 'expected main exterior edge loop on easycam.stl');

const topArea = Math.abs(signedLoopArea2D(mainExterior!.topLoop));
const bottomArea = Math.abs(signedLoopArea2D(mainExterior!.bottomLoop));
const profileArea = Math.abs(signedLoopArea2D(mainExterior!.profileLoop));
assert(bottomArea > topArea + 1, 'demo part should step out (bottom area > top)');
assert(
  profileArea + 1e-3 >= Math.max(topArea, bottomArea),
  `exterior profile ${profileArea.toFixed(1)} must cover outermost rim ${Math.max(topArea, bottomArea).toFixed(1)}`
);

const topB = loopBounds(mainExterior!.topLoop);
const profB = loopBounds(mainExterior!.profileLoop);
assert(profB.w + 1e-3 >= topB.w, 'exterior profile width must cover top rim');
assert(profB.h + 1e-3 >= topB.h, 'exterior profile height must cover top rim');

const syntheticTop: LoopPoint[] = [
  { x: 0, y: 0, z: 6 },
  { x: 10, y: 0, z: 6 },
  { x: 10, y: 10, z: 6 },
  { x: 0, y: 10, z: 6 },
];
const syntheticBottom: LoopPoint[] = [
  { x: -2, y: -2, z: 0 },
  { x: 12, y: -2, z: 0 },
  { x: 12, y: 12, z: 0 },
  { x: -2, y: 12, z: 0 },
];
const exteriorProfile = profileLoopForWallDepth(syntheticTop, syntheticBottom, 'exterior');
// Interior void that is wider at the top rim and narrower deeper.
const interiorProfile = profileLoopForWallDepth(syntheticBottom, syntheticTop, 'interior');
assert(
  Math.abs(signedLoopArea2D(exteriorProfile)) >= 13.9 * 13.9,
  'exterior profile should match the larger bottom square'
);
assert(
  Math.abs(signedLoopArea2D(interiorProfile)) <= 10.1 * 10.1,
  'interior profile should match the smaller inner square'
);

console.log('outlineSteppedWall tests passed');
