import type { Operation, ToolpathPoint, ToolpathSegment } from '../types/operations';
import type { ToolOrigin } from './geometryProcessing';
import { prependToolOriginApproach } from './toolOriginProgram';
import type { LoopPoint } from '../types/operations';
import { DEFAULT_SETTINGS } from '../types/operations';
import type { PartBounds } from './geometryProcessing';
import {
  closestPointOnLoop2D,
  offsetLoop2DMinkowski,
  pointInPolygon2D,
  signedLoopArea2D,
} from './geometryProcessing';
import { OPERATION_COLORS, getSelectedEdgeLoops, getSelectedHoles, normalizeOperation } from '../types/operations';
import { clampOperationSettings } from './settingLimits';
import {
  buildSlotCenterGuideWithCornerSpurs,
  mapSpurRangesToArcGuide,
  buildGuideRadiusSampler,
} from './cornerSpurs';
import { resolveAdaptiveSlotGeometry, cornerSpurOptionsForRoughing, finishingStockAllowance } from './adaptiveOutline';
import {
  generateContourLinearRamp,
  generateStandardLeadInLayerRamp,
  outlineApproachWorldZ,
  outlineRampLengthMm,
  resolveStandardEntryLayout,
  resolveStandardHelixEntryLayout,
  resolveStandardHelixLayerBoreCenter,
  sampleContourLoopFromArcS,
  standardEntryNeedsLeadIn,
  standardSplineLeadInFeed,
  standardSplineTailFromPoint,
  stationOnContour,
  buildStandardHelixSplineLeadIn,
  buildOutlineSplineEntryGuide,
  DEFAULT_OUTLINE_OFFSET_CONTEXT,
  resolveSignedOutlineOffset,
  type OutlineOffsetContext,
} from './outlineEntry';
import {
  adaptiveEntryOverridesFromGeometry,
  resolveAdaptiveEntryLayout,
} from './adaptiveEntryLayout';
import {
  generateFourZoneAdaptivePath,
  generateContinuousEntryTrochoidPath,
  resolveGuideTraverseSign,
  resolveOrbitRotSign,
  trochoidOrbitAngleAtPhase,
} from './adaptiveFourZone';
import {
  buildSplineEntryGuide,
  adjustBoreRadiusToSlotWidth,
  generateBoreAlignOrbit,
  generateBoreBottomToLeadInTransition,
  generateFullRevolutionOrbit,
  generateHelixBorePoints,
  helixRadiusAtZ,
  helixRadiusTaperedFromStart,
  interiorHelixRadiusAtZ,
  resolveHelixRadius,
  resolveHelixRotationDir,
  resolveInteriorHelixRadius,
  resolveInteriorHelixRotationDir,
  resolveSlotHelixRadius,
} from './entryPath';
import {
  adaptiveForwardIncrement,
  advanceGuideArcLength,
  buildArcLengthGuide,
  findClosestSOnGuide,
  sampleGuideAtS,
  type ArcLengthGuide,
} from './trochoidalPath';
import {
  createCutZContext,
  cutLayersWorldZForExtent,
  defaultOutlineCutExtent,
  finalCutWorldZ,
  finalCutWorldZForExtent,
  outlineCutExtentFromLoopZ,
  peckLayersWorldZForExtent,
  stockTopWorldZ,
  type CutZContext,
  type OutlineCutExtent,
} from './cutDepth';
import {
  helixHoleInvalidLabel,
  validateHelixHole,
} from './helixValidation';
import {
  helixSegmentsPerRev,
  minkowskiSegmentLen,
  pathSampleSpacing,
  safeHeightWorldZ,
  trochoidSampleSpacing,
  type ToolpathGlobalOptions,
  DEFAULT_SAFE_HEIGHT,
  DEFAULT_TOOLPATH_RESOLUTION,
  DEFAULT_TRAVEL_FEED_RATE,
} from './toolpathConfig';
import {
  adjustedCuttingFeedMmMin,
  stepoverMmFromPercent,
} from './feedsSpeedsCalculator';
import {
  offsetClosedLoop2D,
  offsetClosedLoops2DAll,
  camArcToleranceMm,
  CLIPPER_SCALE,
  regionBoundaryLoops,
  differenceLoops2D,
  classifyRegionLoops2D,
  type RegionLoops2D,
} from './polygonOffset';
export const MAX_TOOLPATH_POINTS = 500_000;

export interface ToolpathGenerationResult {
  segments: ToolpathSegment[];
  warnings: string[];
}

let activePointBudget: { discarded: number } | null = null;

/** Spread-append chunk size — avoids call-stack overflow on large toolpaths. */
const APPEND_POINTS_CHUNK = 8192;

function appendPointsChunked(
  target: ToolpathPoint[],
  points: ToolpathPoint[],
  count: number
): void {
  for (let i = 0; i < count; i += APPEND_POINTS_CHUNK) {
    const end = Math.min(i + APPEND_POINTS_CHUNK, count);
    target.push(...points.slice(i, end));
  }
}

function toolRadius(settings: Operation['settings']): number {
  return Math.max(settings.toolDiameter, 0.1) / 2;
}

/** Full-engagement contour feed (standard outline loops). */
function baseCutFeed(settings: Operation['settings']): number {
  return Math.max(1, settings.feedRate);
}

/** Explicit adjusted feed for adaptive / chip-clear / final outline. */
function adjustedCutFeed(settings: Operation['settings']): number {
  const adjusted = settings.adjustedFeedRate;
  if (Number.isFinite(adjusted) && adjusted > 0) return Math.max(1, adjusted);
  // Fallback if unset: chip-thin from stepover.
  const stepoverMm = stepoverMmFromPercent(settings.toolDiameter, settings.stepover);
  return Math.round(
    adjustedCuttingFeedMmMin(baseCutFeed(settings), settings.toolDiameter, stepoverMm)
  );
}

function getBounds(geometry: Operation['geometry']): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  if (geometry?.loops && geometry.loops.length > 0) {
    const loop = geometry.loops[0];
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
    return { minX, maxX, minY, maxY };
  }

  const holes = getSelectedHoles(geometry);
  if (holes.length > 0) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const hole of holes) {
      minX = Math.min(minX, hole.center.x - hole.radius);
      maxX = Math.max(maxX, hole.center.x + hole.radius);
      minY = Math.min(minY, hole.center.y - hole.radius);
      maxY = Math.max(maxY, hole.center.y + hole.radius);
    }
    return { minX, maxX, minY, maxY };
  }

  if (geometry?.faceIndices && geometry.faceIndices.length > 0) {
    return { minX: -25, maxX: 25, minY: -25, maxY: 25 };
  }

  return { minX: -25, maxX: 25, minY: -25, maxY: 25 };
}

interface OutlinePathJob {
  loop: LoopPoint[];
  extent: OutlineCutExtent;
  offsetContext: OutlineOffsetContext;
}

function resolveOutlinePathJobs(
  geometry: Operation['geometry'] | null | undefined,
  ctx: CutZContext
): OutlinePathJob[] {
  const edgeLoops = getSelectedEdgeLoops(geometry);
  if (edgeLoops.length > 0) {
    return edgeLoops
      .filter((el) => el.loop.length >= 2)
      .map((el) => ({
        loop: el.loop,
        extent: outlineCutExtentFromLoopZ(el.topZ, el.bottomZ),
        offsetContext: {
          offsetSign: el.offsetSign ?? 1,
          wallSide: el.wallSide ?? 'exterior',
        },
      }));
  }

  if (geometry?.loops?.[0] && geometry.loops[0].length >= 2) {
    return [
      {
        loop: geometry.loops[0],
        extent: defaultOutlineCutExtent(ctx),
        offsetContext: DEFAULT_OUTLINE_OFFSET_CONTEXT,
      },
    ];
  }

  return [];
}

function hasRegionGeometry(geometry: Operation['geometry'] | null | undefined): boolean {
  return (geometry?.faceIndices?.length ?? 0) > 0;
}

function appendPoints(target: ToolpathPoint[], points: ToolpathPoint[]): boolean {
  const room = MAX_TOOLPATH_POINTS - target.length;
  if (room <= 0) {
    if (activePointBudget) activePointBudget.discarded += points.length;
    return false;
  }
  if (points.length <= room) {
    appendPointsChunked(target, points, points.length);
    return true;
  }
  appendPointsChunked(target, points, room);
  if (activePointBudget) activePointBudget.discarded += points.length - room;
  return false;
}

function contourTraverse(
  loop: LoopPoint[],
  settings: Operation['settings'],
  extraRadialStock = 0,
  resolution = DEFAULT_TOOLPATH_RESOLUTION,
  offsetContext: OutlineOffsetContext = DEFAULT_OUTLINE_OFFSET_CONTEXT
): LoopPoint[] {
  const offset = resolveSignedOutlineOffset(
    loop,
    toolRadius(settings) + (settings.radialOffset ?? 0) + extraRadialStock,
    offsetContext
  );
  const toolLoop = offsetLoop2DMinkowski(loop, offset, minkowskiSegmentLen(resolution), offsetContext.wallSide);
  const ccw = signedLoopArea2D(loop) >= 0;
  const reverse = settings.climbMilling ? ccw : !ccw;
  return reverse ? [...toolLoop].reverse() : toolLoop;
}

function appendContourLoopFromArcS(
  points: ToolpathPoint[],
  traverse: LoopPoint[],
  layerZ: number,
  feedRate: number,
  startS: number,
  sampleSpacing: number,
  forward = true,
  skipNear?: { x: number; y: number; z: number },
  arcLengthToCut?: number,
  cachedGuide?: ArcLengthGuide,
  loopAnchor?: { x: number; y: number }
): boolean {
  const skip = skipNear ?? lastPathPoint(points) ?? undefined;
  const loopPts = sampleContourLoopFromArcS(
    traverse,
    layerZ,
    feedRate,
    startS,
    sampleSpacing,
    forward,
    skip,
    arcLengthToCut,
    cachedGuide,
    loopAnchor
  );
  return appendPoints(points, loopPts);
}

function appendOutlineApproachToStart(
  points: ToolpathPoint[],
  entryStart: { x: number; y: number },
  safeZ: number,
  approachZ: number,
  plungeRate: number
): void {
  points.push({ x: entryStart.x, y: entryStart.y, z: safeZ, rapid: true });
  if (approachZ < safeZ - 1e-4) {
    points.push({
      x: entryStart.x,
      y: entryStart.y,
      z: approachZ,
      feedRate: plungeRate,
    });
  }
}

function appendStraightOutlineEntry(
  points: ToolpathPoint[],
  entryStart: { x: number; y: number },
  fromZ: number,
  layerZ: number,
  plungeRate: number,
  atEntryStart: boolean
): boolean {
  if (!atEntryStart) {
    return true;
  }
  if (Math.abs(fromZ - layerZ) < 1e-5) {
    return appendPoints(points, [{ x: entryStart.x, y: entryStart.y, z: layerZ, feedRate: plungeRate }]);
  }
  const last = lastPathPoint(points);
  if (
    !last ||
    Math.hypot(last.x - entryStart.x, last.y - entryStart.y) > 0.05 ||
    Math.abs(last.z - fromZ) > 1e-4
  ) {
    if (
      !appendPoints(points, [{ x: entryStart.x, y: entryStart.y, z: fromZ, feedRate: plungeRate }])
    ) {
      return false;
    }
  }
  return appendPoints(points, [
    { x: entryStart.x, y: entryStart.y, z: layerZ, feedRate: plungeRate },
  ]);
}

function generateStandardHelixOutlinePath(
  loop: LoopPoint[],
  settings: Operation['settings'],
  ctx: CutZContext,
  globals: ToolpathGlobalOptions,
  geometry: Operation['geometry'] | null,
  extent: OutlineCutExtent,
  offsetContext: OutlineOffsetContext = DEFAULT_OUTLINE_OFFSET_CONTEXT
): ToolpathPoint[] {
  const topZ = extent.cutTopZ;
  const safeZ = safeHeightWorldZ(ctx, globals.safeHeight);
  const layers = cutLayersWorldZForExtent(extent, settings.depthOffset, settings.stepDown);
  const points: ToolpathPoint[] = [];

  if (loop.length === 0 || layers.length === 0) return points;

  const stockAllowance = finishingStockAllowance(settings);
  const entryLayout = resolveStandardHelixEntryLayout(
    loop,
    settings,
    stockAllowance,
    geometry,
    globals.toolOrigin
  );
  if (!entryLayout) {
    return generateStandardOutlinePath(loop, settings, ctx, globals, geometry, 'straight', extent);
  }

  const { toolStart, joinPoint, layout } = entryLayout;
  const { traverse, arcGuide } = layout;
  if (traverse.length === 0) return points;
  const approachZ = outlineApproachWorldZ(topZ, globals.safeHeight, settings.zStartOffset);
  const helixR = resolveHelixRadius(settings);
  const helixOpts = { stockTopZ: topZ, globals };
  const plungeFeed = settings.plungeRate;
  const cutFeed = settings.feedRate;
  const rotDir = resolveHelixRotationDir(settings.climbMilling);
  const segmentsPerRev = helixSegmentsPerRev(globals.resolution);
  const stepoverIncrement = adaptiveForwardIncrement(settings.toolDiameter, settings.stepover);
  const sampleSpacing = pathSampleSpacing(globals.resolution);

  appendOutlineApproachToStart(points, toolStart, safeZ, approachZ, plungeFeed);

  let boreHelixAngle = 0;
  const boreStartZ = approachZ;

  for (let li = 0; li < layers.length; li++) {
    const layerZ = layers[li];
    const layerPrevZ = li > 0 ? layers[li - 1] : boreStartZ;

    if (li === 0) {
      const initialBore = generateHelixBorePoints(toolStart, settings, boreStartZ, layerZ, {
        ...helixOpts,
        taper: true,
        startAngle: boreHelixAngle,
        rotDir,
        feedRate: plungeFeed,
      });
      if (!appendPoints(points, initialBore.points)) break;
      boreHelixAngle = initialBore.endAngle;

      const bottomHelixR = helixRadiusAtZ(settings, layerZ, topZ);
      const needsBottomWiden =
        settings.boreTaperAngleDeg > 0 && bottomHelixR + 1e-3 < helixR;

      const splineLeadIn = buildStandardHelixSplineLeadIn(
        layout,
        layerZ,
        sampleSpacing,
        toolStart
      ).map((p) => ({ ...p, feedRate: cutFeed }));

      if (needsBottomWiden) {
        const firstLeadIn = splineLeadIn[0] ?? {
          x: toolStart.x,
          y: toolStart.y,
          z: layerZ,
          feedRate: cutFeed,
        };
        if (
          !appendBoreBottomWidenAndLeadIn(
            points,
            toolStart,
            layerZ,
            helixR,
            bottomHelixR,
            stepoverIncrement,
            rotDir,
            segmentsPerRev,
            plungeFeed,
            firstLeadIn
          )
        ) {
          break;
        }
        const tail = skipDuplicateLeadInPoint(points, splineLeadIn, sampleSpacing);
        if (!appendPoints(points, tail)) break;
      } else if (
        Math.hypot(toolStart.x - joinPoint.x, toolStart.y - joinPoint.y) > 0.5
      ) {
        appendRadialToBoreCenter(points, toolStart, cutFeed);
        const leadIn = skipDuplicateLeadInPoint(points, splineLeadIn, sampleSpacing);
        if (!appendPoints(points, leadIn)) break;
      }
    } else {
      const layerBoreCenter = resolveStandardHelixLayerBoreCenter(
        loop,
        joinPoint,
        settings,
        stockAllowance,
        geometry
      );
      appendFreshSlotWidthBore(
        points,
        layerBoreCenter,
        layerPrevZ,
        layerZ,
        helixR,
        settings,
        helixOpts
      );

      const layerSplineLeadIn = buildStandardHelixSplineLeadIn(
        layout,
        layerZ,
        sampleSpacing,
        layerBoreCenter
      ).map((p) => ({ ...p, feedRate: cutFeed }));
      const layerFirstLeadIn = layerSplineLeadIn[0] ?? {
        x: layerBoreCenter.x,
        y: layerBoreCenter.y,
        z: layerZ,
        feedRate: cutFeed,
      };
      if (
        !appendBoreBottomWidenAndLeadIn(
          points,
          layerBoreCenter,
          layerZ,
          helixR,
          helixRadiusTaperedFromStart(settings, layerZ, layerPrevZ, helixR),
          stepoverIncrement,
          rotDir,
          segmentsPerRev,
          plungeFeed,
          layerFirstLeadIn
        )
      ) {
        break;
      }
      const layerTail = skipDuplicateLeadInPoint(points, layerSplineLeadIn, sampleSpacing);
      if (!appendPoints(points, layerTail)) break;
    }

    const loopStartS = layout.contourJoinS;
    if (
      !appendContourLoopFromArcS(
        points,
        traverse,
        layerZ,
        cutFeed,
        loopStartS,
        sampleSpacing,
        layout.guideTraverseSign >= 0,
        lastPathPoint(points) ?? undefined,
        arcGuide.totalLength,
        arcGuide,
        joinPoint
      )
    ) {
      break;
    }
  }

  if (settings.finishingPass) {
    const finishZ = layers[layers.length - 1];
    appendConnectedFinishingPass(
      points,
      loop,
      settings,
      finishZ,
      safeZ,
      globals,
      undefined,
      offsetContext
    );
  } else {
    appendStraightRetractToSafe(points, safeZ);
  }

  return points;
}

function generateStandardOutlinePath(
  loop: LoopPoint[],
  settings: Operation['settings'],
  ctx: CutZContext,
  globals: ToolpathGlobalOptions,
  geometry: Operation['geometry'] | null = null,
  entryTypeOverride?: Operation['settings']['outlineEntryType'],
  extent?: OutlineCutExtent,
  offsetContext: OutlineOffsetContext = DEFAULT_OUTLINE_OFFSET_CONTEXT
): ToolpathPoint[] {
  const cutExtent = extent ?? defaultOutlineCutExtent(ctx);
  const entryType = entryTypeOverride ?? settings.outlineEntryType ?? 'linear';

  if (entryType === 'helix') {
    return generateStandardHelixOutlinePath(
      loop,
      settings,
      ctx,
      globals,
      geometry,
      cutExtent,
      offsetContext
    );
  }

  const topZ = cutExtent.cutTopZ;
  const safeZ = safeHeightWorldZ(ctx, globals.safeHeight);
  const layers = cutLayersWorldZForExtent(cutExtent, settings.depthOffset, settings.stepDown);
  const points: ToolpathPoint[] = [];

  if (loop.length === 0 || layers.length === 0) return points;

  const stockAllowance = finishingStockAllowance(settings);
  const rampSampleSpacing = pathSampleSpacing(globals.resolution);
  const rampLength = outlineRampLengthMm(settings);
  const segLen = minkowskiSegmentLen(globals.resolution);

  const layout = resolveStandardEntryLayout(
    loop,
    settings,
    stockAllowance,
    geometry,
    rampSampleSpacing,
    segLen,
    globals.toolOrigin
  );
  if (!layout) return points;

  const { toolStart, contourJoin, traverse, arcGuide, guideTraverseSign } = layout;
  const traverseLength = arcGuide.totalLength;
  const needsLeadIn = standardEntryNeedsLeadIn(layout);
  const approachZ = outlineApproachWorldZ(topZ, globals.safeHeight, settings.zStartOffset);
  const climbForward = guideTraverseSign >= 0;

  appendOutlineApproachToStart(points, toolStart, safeZ, approachZ, settings.plungeRate);

  for (let li = 0; li < layers.length; li++) {
    const layerZ = layers[li];
    const fromZ = li === 0 ? approachZ : layers[li - 1];
    const lastBeforeLayer = lastPathPoint(points);
    let loopStartS = layout.contourJoinS;
    let loopAnchor: { x: number; y: number } = contourJoin;
    let loopSkipNear: { x: number; y: number; z: number } | undefined;

    if (entryType === 'straight') {
      const plungeAt = li === 0 ? toolStart : (lastBeforeLayer ?? toolStart);
      if (
        !appendStraightOutlineEntry(
          points,
          plungeAt,
          fromZ,
          layerZ,
          settings.plungeRate,
          true
        )
      ) {
        break;
      }
      if (needsLeadIn && li === 0) {
        const leadIn = standardSplineLeadInFeed(
          layout,
          layerZ,
          settings.feedRate,
          rampSampleSpacing,
          lastPathPoint(points) ?? undefined
        );
        if (!appendPoints(points, leadIn)) break;
        loopAnchor = contourJoin;
        loopStartS = layout.contourJoinS;
      } else {
        const at = lastPathPoint(points) ?? plungeAt;
        loopAnchor = { x: at.x, y: at.y };
        loopStartS = findClosestSOnGuide(arcGuide, loopAnchor).s;
      }
      loopSkipNear = lastPathPoint(points) ?? undefined;
    } else {
      const rampStart =
        li === 0
          ? needsLeadIn
            ? toolStart
            : contourJoin
          : lastBeforeLayer ?? contourJoin;

      let ramp: ReturnType<typeof generateContourLinearRamp>;
      if (li === 0 && needsLeadIn) {
        const leadInRamp = generateStandardLeadInLayerRamp(
          layout,
          traverse,
          fromZ,
          layerZ,
          rampLength,
          settings.rampAngleDeg,
          settings.plungeRate,
          rampSampleSpacing,
          climbForward
        );
        if (!appendPoints(points, leadInRamp.points)) break;

        if (leadInRamp.needsSplineTail) {
          const splineTail = standardSplineTailFromPoint(
            layout,
            layerZ,
            settings.feedRate,
            leadInRamp.endPoint,
            rampSampleSpacing
          );
          if (!appendPoints(points, splineTail)) break;
        }

        loopAnchor = contourJoin;
        loopStartS = layout.contourJoinS;
      } else {
        ramp = generateContourLinearRamp(
          traverse,
          rampStart,
          fromZ,
          layerZ,
          rampLength,
          settings.rampAngleDeg,
          settings.plungeRate,
          rampSampleSpacing,
          climbForward
        );
        if (!appendPoints(points, ramp.points)) break;
        loopAnchor = ramp.endPoint;
        loopStartS = findClosestSOnGuide(arcGuide, ramp.endPoint).s;
      }

      loopSkipNear = lastPathPoint(points) ?? undefined;
    }

    if (
      !appendContourLoopFromArcS(
        points,
        traverse,
        layerZ,
        settings.feedRate,
        loopStartS,
        rampSampleSpacing,
        climbForward,
        loopSkipNear,
        traverseLength,
        arcGuide,
        loopAnchor
      )
    ) {
      break;
    }
  }

  if (settings.finishingPass) {
    const finishZ = layers[layers.length - 1];
    appendConnectedFinishingPass(points, loop, settings, finishZ, safeZ, globals, undefined, offsetContext);
  } else {
    appendStraightRetractToSafe(points, safeZ);
  }

  return points;
}

function generateOutlinePath(
  op: Operation,
  ctx: CutZContext,
  globals: ToolpathGlobalOptions
): ToolpathPoint[] {
  const { settings, geometry } = op;
  const jobs = resolveOutlinePathJobs(geometry, ctx);
  if (jobs.length === 0) return [];

  const points: ToolpathPoint[] = [];
  for (const job of jobs) {
    const path = settings.adaptiveMode
      ? generateAdaptiveOutlinePath(
          op,
          ctx,
          globals,
          job.loop,
          job.extent,
          job.offsetContext
        )
      : generateStandardOutlinePath(
          job.loop,
          settings,
          ctx,
          globals,
          geometry,
          undefined,
          job.extent,
          job.offsetContext
        );
    if (!appendPoints(points, path)) break;
  }

  return points;
}

function trochoidParams(
  partLoop: LoopPoint[],
  settings: Operation['settings'],
  slotCenterGuide: LoopPoint[],
  z: number,
  roughing: boolean,
  globals: ToolpathGlobalOptions,
  cutFeedRate?: number,
  offsetContext: OutlineOffsetContext = DEFAULT_OUTLINE_OFFSET_CONTEXT
) {
  const slot = resolveAdaptiveSlotGeometry(settings, { roughing });
  const guideSign = resolveGuideTraverseSign(
    slotCenterGuide,
    settings.climbMilling,
    offsetContext.wallSide
  );
  return {
    forwardIncrement: slot.forwardIncrement,
    slotClearance: slot.slotClearance,
    z,
    liftAmount: Math.max(settings.liftAmount ?? 0, 0),
    partLoop,
    minCenterDist: slot.minCenterDist,
    rotSign: resolveOrbitRotSign(slotCenterGuide, settings.climbMilling),
    guideSign,
    feedRate: cutFeedRate ?? adjustedCutFeed(settings),
    travelFeedRate: globals.travelFeedRate,
    sampleSpacing: trochoidSampleSpacing(
      slot.forwardIncrement,
      slot.trochoidRadius,
      globals.resolution
    ),
    orbitStepsPerRev: helixSegmentsPerRev(globals.resolution),
  };
}

function generateAdaptiveTrochoidalPath(
  partLoop: LoopPoint[],
  settings: Operation['settings'],
  z: number,
  globals: ToolpathGlobalOptions,
  roughing = true,
  startS?: number,
  skipArcLength?: number,
  omitFirstOrbitSample?: boolean,
  offsetContext: OutlineOffsetContext = DEFAULT_OUTLINE_OFFSET_CONTEXT
): ToolpathPoint[] {
  const roughSlot = resolveAdaptiveSlotGeometry(settings, { roughing });
  const finishSlot = resolveAdaptiveSlotGeometry(settings, { roughing: false });
  const segLen = minkowskiSegmentLen(globals.resolution);
  const sampleSpacing = trochoidSampleSpacing(
    roughSlot.forwardIncrement,
    roughSlot.trochoidRadius,
    globals.resolution
  );
  const { guide: slotCenterGuide, spurMarkers } = buildSlotCenterGuideWithCornerSpurs(
    partLoop,
    roughSlot.slotCenterOffset,
    finishSlot.innerCenterOffset,
    segLen,
    cornerSpurOptionsForRoughing(settings),
    offsetContext.offsetSign,
    offsetContext.wallSide
  );
  const { arcGuide, spurRanges } = mapSpurRangesToArcGuide(
    slotCenterGuide,
    spurMarkers,
    sampleSpacing,
    { trochoidR: roughSlot.trochoidRadius, resolution: globals.resolution }
  );
  return generateFourZoneAdaptivePath(
    slotCenterGuide,
    {
      ...trochoidParams(
        partLoop,
        settings,
        slotCenterGuide,
        z,
        roughing,
        globals,
        undefined,
        offsetContext
      ),
      startS,
      skipArcLength,
      omitFirstOrbitSample,
      arcGuide,
      trochoidRAtGuide:
        spurRanges.length > 0
          ? buildGuideRadiusSampler(
              roughSlot.trochoidRadius,
              arcGuide.totalLength,
              spurRanges
            )
          : undefined,
    },
    spurRanges
  );
}

function appendGeneratedPath(
  target: ToolpathPoint[],
  generated: ToolpathPoint[]
): boolean {
  if (generated.length === 0) return true;
  const last = target[target.length - 1];
  const first = generated[0];
  const dist = last ? Math.hypot(first.x - last.x, first.y - last.y) : Infinity;
  const sameZ = last ? Math.abs((first.z ?? 0) - (last.z ?? 0)) < 1e-4 : false;
  const start = last && dist < 0.02 && sameZ ? 1 : 0;
  return appendPoints(target, generated.slice(start));
}

function appendStraightRetractToSafe(
  points: ToolpathPoint[],
  safeZ: number
): void {
  const last = lastPathPoint(points);
  if (!last) return;
  if (Math.abs(last.z - safeZ) > 1e-4) {
    points.push({ x: last.x, y: last.y, z: safeZ, rapid: true });
  }
}

function finishContourPointFromToolPosition(
  partLoop: LoopPoint[],
  settings: Operation['settings'],
  toolPos: { x: number; y: number }
): { x: number; y: number } {
  const offsetMag = toolRadius(settings) + (settings.radialOffset ?? 0);
  const onPart = closestPointOnLoop2D(toolPos.x, toolPos.y, partLoop);
  return {
    x: onPart.x + onPart.outX * offsetMag,
    y: onPart.y + onPart.outY * offsetMag,
  };
}

/**
 * 45° approach from the current rough/chip-clear offset into the final outline,
 * ending with a Hermite tangent blend onto the finish contour.
 */
function buildFinishEntryLeadIn(
  from: { x: number; y: number },
  finishTraverse: LoopPoint[],
  partLoop: LoopPoint[],
  settings: Operation['settings'],
  finishZ: number,
  feedRate: number,
  sampleSpacing: number
): { points: ToolpathPoint[]; joinPoint: { x: number; y: number }; startS: number } {
  const guide = buildArcLengthGuide(finishTraverse, Math.max(sampleSpacing, 0.25));
  const finishEntry = finishContourPointFromToolPosition(partLoop, settings, from);
  const startS0 = stationOnContour(finishTraverse, finishEntry, sampleSpacing);
  const at0 = sampleGuideAtS(guide, startS0);
  const tLen = Math.hypot(at0.tx, at0.ty) || 1;
  const tangent = { x: at0.tx / tLen, y: at0.ty / tLen };

  const onPart = closestPointOnLoop2D(from.x, from.y, partLoop);
  const inward = { x: -onPart.outX, y: -onPart.outY };
  const radialGap = Math.hypot(from.x - finishEntry.x, from.y - finishEntry.y);
  const gap = Math.max(radialGap, 0.15);

  // Advance along the finish contour by ~radial gap so the approach chord is ~45° to the wall.
  const joinS = advanceGuideArcLength(guide, startS0, gap, true);
  const joinFrame = sampleGuideAtS(guide, joinS);
  const joinPoint = { x: joinFrame.x, y: joinFrame.y };
  const joinTLen = Math.hypot(joinFrame.tx, joinFrame.ty) || 1;
  const exitTangent = { x: joinFrame.tx / joinTLen, y: joinFrame.ty / joinTLen };

  // 45° start direction: average of inward normal and contour tangent.
  const startDir = {
    x: inward.x + tangent.x,
    y: inward.y + tangent.y,
  };
  const sLen = Math.hypot(startDir.x, startDir.y) || 1;
  startDir.x /= sLen;
  startDir.y /= sLen;

  const lead = buildOutlineSplineEntryGuide(
    from,
    joinPoint,
    exitTangent,
    sampleSpacing,
    finishZ,
    startDir
  ).map((p) => ({ x: p.x, y: p.y, z: finishZ, feedRate }));

  return { points: lead, joinPoint, startS: joinS };
}

function appendConnectedFinishingPass(
  points: ToolpathPoint[],
  partLoop: LoopPoint[],
  settings: Operation['settings'],
  finishZ: number,
  safeZ: number,
  globals: ToolpathGlobalOptions,
  finishPath?: ToolpathPoint[],
  offsetContext: OutlineOffsetContext = DEFAULT_OUTLINE_OFFSET_CONTEXT
): boolean {
  const sampleSpacing = pathSampleSpacing(globals.resolution);
  const stockAllowance = finishingStockAllowance(settings);
  const passCount = Math.max(1, Math.round(settings.finishPassCount ?? 1));
  const adjFeed = adjustedCutFeed(settings);
  const chipClear = settings.chipClearBeforeFinal === true;

  // Chip-clear: one full perimeter at the roughing (stock) offset, bottom Z, adjusted feed.
  if (chipClear && stockAllowance > 1e-4) {
    const clearTraverse = contourTraverse(
      partLoop,
      settings,
      stockAllowance,
      globals.resolution,
      offsetContext
    );
    if (clearTraverse.length >= 3) {
      const last = lastPathPoint(points);
      const clearEntry = last
        ? (() => {
            const onPart = closestPointOnLoop2D(last.x, last.y, partLoop);
            const offsetMag =
              toolRadius(settings) + (settings.radialOffset ?? 0) + stockAllowance;
            return {
              x: onPart.x + onPart.outX * offsetMag,
              y: onPart.y + onPart.outY * offsetMag,
            };
          })()
        : { x: clearTraverse[0].x, y: clearTraverse[0].y };

      if (last && Math.hypot(last.x - clearEntry.x, last.y - clearEntry.y) > 0.05) {
        if (
          !appendPoints(points, [
            { x: clearEntry.x, y: clearEntry.y, z: finishZ, feedRate: adjFeed },
          ])
        ) {
          return false;
        }
      } else if (!last) {
        if (
          !appendPoints(points, [
            { x: clearEntry.x, y: clearEntry.y, z: finishZ, feedRate: adjFeed },
          ])
        ) {
          return false;
        }
      }

      const clearGuide = buildArcLengthGuide(clearTraverse, Math.max(sampleSpacing, 0.25));
      const startS = stationOnContour(clearTraverse, clearEntry, sampleSpacing);
      if (
        !appendContourLoopFromArcS(
          points,
          clearTraverse,
          finishZ,
          adjFeed,
          startS,
          sampleSpacing,
          true,
          lastPathPoint(points) ?? undefined,
          clearGuide.totalLength,
          clearGuide,
          clearEntry
        )
      ) {
        return false;
      }
    }
  }

  const finishPts =
    finishPath && finishPath.length > 0
      ? finishPath.map((p) => ({ ...p, z: finishZ, feedRate: adjFeed }))
      : contourTraverse(partLoop, settings, 0, globals.resolution, offsetContext).map((p) => ({
          x: p.x,
          y: p.y,
          z: finishZ,
          feedRate: adjFeed,
        }));

  if (finishPts.length === 0) return true;

  const traverse = finishPts.map((p) => ({ x: p.x, y: p.y, z: finishZ }));
  const finishGuide = buildArcLengthGuide(traverse, Math.max(sampleSpacing, 0.25));
  const last = lastPathPoint(points);

  let startS = 0;
  let loopAnchor: { x: number; y: number } | undefined;

  if (last) {
    const lead = buildFinishEntryLeadIn(
      last,
      traverse,
      partLoop,
      settings,
      finishZ,
      adjFeed,
      sampleSpacing
    );
    if (lead.points.length > 0 && !appendPoints(points, lead.points)) {
      return false;
    }
    startS = lead.startS;
    loopAnchor = lead.joinPoint;
  } else {
    loopAnchor = { x: traverse[0].x, y: traverse[0].y };
    startS = 0;
  }

  // Multiple finish passes at the *same* final outline offset.
  for (let pass = 0; pass < passCount; pass++) {
    const skipNear = lastPathPoint(points) ?? undefined;
    if (
      !appendContourLoopFromArcS(
        points,
        traverse,
        finishZ,
        adjFeed,
        startS,
        sampleSpacing,
        true,
        skipNear,
        finishGuide.totalLength,
        finishGuide,
        loopAnchor
      )
    ) {
      return false;
    }
  }

  const endAt = lastPathPoint(points);
  if (endAt) {
    if (stockAllowance > 1e-4) {
      const onPart = closestPointOnLoop2D(endAt.x, endAt.y, partLoop);
      if (
        !appendPoints(points, [
          {
            x: endAt.x + onPart.outX * stockAllowance,
            y: endAt.y + onPart.outY * stockAllowance,
            z: finishZ,
            feedRate: adjFeed,
          },
        ])
      ) {
        return false;
      }
    }
    const retractFrom = lastPathPoint(points) ?? endAt;
    points.push({ x: retractFrom.x, y: retractFrom.y, z: safeZ, rapid: true });
  }

  return true;
}

function sampleFinishPoint(
  partLoop: LoopPoint[],
  finishSlot: ReturnType<typeof resolveAdaptiveSlotGeometry>,
  roughSlot: ReturnType<typeof resolveAdaptiveSlotGeometry>,
  roughCenterGuide: LoopPoint[],
  x: number,
  y: number,
  layerZ: number
): ToolpathPoint {
  const finishTarget = finishSlot.minCenterDist;
  let atFinish = closestPointOnLoop2D(x, y, partLoop);

  if (roughCenterGuide.length >= 3) {
    const onRoughGuide = closestPointOnLoop2D(x, y, roughCenterGuide);
    const partAtGuide = closestPointOnLoop2D(onRoughGuide.x, onRoughGuide.y, partLoop);
    const roughEnvelope = partAtGuide.dist - roughSlot.trochoidRadius;
    if (roughEnvelope < finishTarget - 0.02 && atFinish.dist < roughEnvelope - 0.02) {
      x = partAtGuide.x + partAtGuide.outX * roughEnvelope;
      y = partAtGuide.y + partAtGuide.outY * roughEnvelope;
      atFinish = closestPointOnLoop2D(x, y, partLoop);
    }
  }

  if (atFinish.dist < finishTarget - 0.02) {
    x = atFinish.x + atFinish.outX * finishTarget;
    y = atFinish.y + atFinish.outY * finishTarget;
  }

  return { x, y, z: layerZ };
}

function generateFinishingOutline(
  partLoop: LoopPoint[],
  settings: Operation['settings'],
  layerZ: number,
  globals: ToolpathGlobalOptions,
  offsetContext: OutlineOffsetContext = DEFAULT_OUTLINE_OFFSET_CONTEXT
): ToolpathPoint[] {
  const roughSlot = resolveAdaptiveSlotGeometry(settings, { roughing: true });
  const finishSlot = resolveAdaptiveSlotGeometry(settings, { roughing: false });
  const segLen = minkowskiSegmentLen(globals.resolution);
  const finishGuide = offsetLoop2DMinkowski(
    partLoop,
    resolveSignedOutlineOffset(partLoop, finishSlot.innerCenterOffset, offsetContext),
    segLen,
    offsetContext.wallSide
  );
  const { guide: roughCenterGuide } = buildSlotCenterGuideWithCornerSpurs(
    partLoop,
    roughSlot.slotCenterOffset,
    finishSlot.innerCenterOffset,
    segLen,
    cornerSpurOptionsForRoughing(settings),
    offsetContext.offsetSign,
    offsetContext.wallSide
  );
  if (finishGuide.length < 3) return [];

  const ccw = signedLoopArea2D(finishGuide) >= 0;
  const reverse = settings.climbMilling ? ccw : !ccw;
  const traverse = reverse ? [...finishGuide].reverse() : finishGuide;

  const pts: ToolpathPoint[] = [];
  for (const p of traverse) {
    pts.push(
      sampleFinishPoint(
        partLoop,
        finishSlot,
        roughSlot,
        roughCenterGuide,
        p.x,
        p.y,
        layerZ
      )
    );
  }

  if (pts.length > 1) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) > 1e-3) {
      pts.push({ x: first.x, y: first.y, z: layerZ });
    }
  }
  return pts;
}

function appendFreshSlotWidthBore(
  target: ToolpathPoint[],
  boreCenter: { x: number; y: number },
  startZ: number,
  targetZ: number,
  slotHelixR: number,
  settings: Operation['settings'],
  helixOpts: { stockTopZ: number; globals: ToolpathGlobalOptions }
): void {
  const travelFeed = helixOpts.globals.travelFeedRate;
  const last = lastPathPoint(target);
  const startAngle = 0;
  const boreStartX = boreCenter.x + Math.cos(startAngle) * slotHelixR;
  const boreStartY = boreCenter.y + Math.sin(startAngle) * slotHelixR;

  let at = last;
  if (at) {
    if (Math.abs(at.z - startZ) > 1e-4) {
      target.push({ x: at.x, y: at.y, z: startZ, feedRate: travelFeed });
      at = { x: at.x, y: at.y, z: startZ };
    }
    if (Math.hypot(at.x - boreStartX, at.y - boreStartY) > 0.12) {
      target.push({ x: boreStartX, y: boreStartY, z: startZ, feedRate: travelFeed });
    }
  }

  const bore = generateHelixBorePoints(boreCenter, settings, startZ, targetZ, {
    ...helixOpts,
    taper: true,
    helixR: slotHelixR,
    taperFromStart: true,
    startAngle,
    rotDir: resolveHelixRotationDir(settings.climbMilling),
    feedRate: settings.plungeRate,
  });
  appendPoints(target, bore.points);
}

function appendBoreBottomWidenAndLeadIn(
  target: ToolpathPoint[],
  boreCenter: { x: number; y: number },
  layerZ: number,
  slotHelixR: number,
  bottomHelixR: number,
  stepoverIncrement: number,
  rotDir: number,
  segmentsPerRev: number,
  plungeFeed: number,
  firstLeadIn: ToolpathPoint
): boolean {
  const boreBottom = lastPathPoint(target);
  if (!boreBottom) return true;

  let boreStartAngle = Math.atan2(
    boreBottom.y - boreCenter.y,
    boreBottom.x - boreCenter.x
  );
  const needsWiden = bottomHelixR + 1e-3 < slotHelixR;

  if (needsWiden) {
    if (
      !appendPoints(
        target,
        adjustBoreRadiusToSlotWidth(
          boreCenter,
          bottomHelixR,
          slotHelixR,
          layerZ,
          stepoverIncrement,
          rotDir,
          segmentsPerRev,
          boreStartAngle,
          plungeFeed
        )
      )
    ) {
      return false;
    }

    const afterWiden = lastPathPoint(target) ?? boreBottom;
    boreStartAngle = Math.atan2(
      afterWiden.y - boreCenter.y,
      afterWiden.x - boreCenter.x
    );

    const fullRev = generateFullRevolutionOrbit(
      boreCenter,
      slotHelixR,
      layerZ,
      boreStartAngle,
      rotDir,
      segmentsPerRev,
      plungeFeed
    );
    if (!appendPoints(target, fullRev.points)) return false;
    boreStartAngle = fullRev.endAngle;
  }

  const afterRadius = lastPathPoint(target) ?? boreBottom;
  return appendPoints(
    target,
    generateBoreBottomToLeadInTransition(
      boreCenter,
      afterRadius,
      firstLeadIn,
      layerZ,
      stepoverIncrement,
      rotDir,
      segmentsPerRev,
      plungeFeed
    )
  );
}

function appendBoreWidenAlignToTrochoidEntry(
  target: ToolpathPoint[],
  boreCenter: { x: number; y: number },
  layerZ: number,
  slotHelixR: number,
  bottomHelixR: number,
  stepoverIncrement: number,
  rotDir: number,
  segmentsPerRev: number,
  plungeFeed: number,
  orbitRotSign: number
): boolean {
  const boreBottom = lastPathPoint(target);
  if (!boreBottom) return true;

  let boreStartAngle = Math.atan2(
    boreBottom.y - boreCenter.y,
    boreBottom.x - boreCenter.x
  );
  const needsWiden = bottomHelixR + 1e-3 < slotHelixR;

  if (needsWiden) {
    if (
      !appendPoints(
        target,
        adjustBoreRadiusToSlotWidth(
          boreCenter,
          bottomHelixR,
          slotHelixR,
          layerZ,
          stepoverIncrement,
          rotDir,
          segmentsPerRev,
          boreStartAngle,
          plungeFeed
        )
      )
    ) {
      return false;
    }

    const afterWiden = lastPathPoint(target) ?? boreBottom;
    boreStartAngle = Math.atan2(
      afterWiden.y - boreCenter.y,
      afterWiden.x - boreCenter.x
    );

    const fullRev = generateFullRevolutionOrbit(
      boreCenter,
      slotHelixR,
      layerZ,
      boreStartAngle,
      rotDir,
      segmentsPerRev,
      plungeFeed
    );
    if (!appendPoints(target, fullRev.points)) return false;
    boreStartAngle = fullRev.endAngle;
  }

  const targetAngle = trochoidOrbitAngleAtPhase(0, orbitRotSign);
  return appendPoints(
    target,
    generateBoreAlignOrbit(
      boreCenter,
      slotHelixR,
      layerZ,
      boreStartAngle,
      targetAngle,
      rotDir,
      segmentsPerRev,
      plungeFeed
    )
  );
}

function appendRetractViaSlotCenter(
  points: ToolpathPoint[],
  slotCenter: { x: number; y: number },
  clearanceZ: number,
  travelFeedRate: number
): void {
  const last = lastPathPoint(points);
  if (!last) return;

  if (Math.hypot(last.x - slotCenter.x, last.y - slotCenter.y) > 0.12) {
    points.push({ x: slotCenter.x, y: slotCenter.y, z: last.z, feedRate: travelFeedRate });
  }
  points.push({ x: slotCenter.x, y: slotCenter.y, z: clearanceZ, feedRate: travelFeedRate });
}


function helixStartWorldZ(
  topZ: number,
  safeHeight: number,
  zStartOffset: number
): number {
  return outlineApproachWorldZ(topZ, safeHeight, zStartOffset);
}

function buildInterOperationTravel(
  from: ToolpathPoint,
  to: ToolpathPoint
): ToolpathPoint[] {
  const xySpan = Math.hypot(from.x - to.x, from.y - to.y);
  const zSpan = Math.abs(from.z - to.z);
  if (xySpan < 0.05 && zSpan < 0.05) return [];

  const travelZ = Math.max(from.z, to.z);
  const points: ToolpathPoint[] = [{ ...from, rapid: true }];

  if (xySpan >= 0.05) {
    if (Math.abs(from.z - travelZ) > 0.05) {
      points.push({ x: from.x, y: from.y, z: travelZ, rapid: true });
    }
    points.push({ x: to.x, y: to.y, z: travelZ, rapid: true });
  }

  if (Math.abs(to.z - travelZ) > 0.05) {
    points.push({ x: to.x, y: to.y, z: to.z, rapid: true });
  }

  return points;
}

function lastPathPoint(points: ToolpathPoint[]): { x: number; y: number; z: number } | null {
  if (points.length === 0) return null;
  const p = points[points.length - 1];
  return { x: p.x, y: p.y, z: p.z };
}

function appendRadialToBoreCenter(
  points: ToolpathPoint[],
  boreCenter: { x: number; y: number },
  feedRate: number
): void {
  const last = lastPathPoint(points);
  if (!last) return;
  if (Math.hypot(last.x - boreCenter.x, last.y - boreCenter.y) < 0.12) return;
  points.push({ x: boreCenter.x, y: boreCenter.y, z: last.z, feedRate });
}

function skipDuplicateLeadInPoint(
  points: ToolpathPoint[],
  leadIn: ToolpathPoint[],
  sampleSpacing: number
): ToolpathPoint[] {
  const last = lastPathPoint(points);
  if (
    !last ||
    leadIn.length === 0 ||
    Math.hypot(last.x - leadIn[0].x, last.y - leadIn[0].y) >= sampleSpacing * 0.75
  ) {
    return leadIn;
  }
  return leadIn.slice(1);
}

function generateAdaptiveOutlinePath(
  op: Operation,
  ctx: CutZContext,
  globals: ToolpathGlobalOptions,
  loopOverride?: LoopPoint[],
  extent?: OutlineCutExtent,
  offsetContext: OutlineOffsetContext = DEFAULT_OUTLINE_OFFSET_CONTEXT
): ToolpathPoint[] {
  const { settings, geometry } = op;
  const loop = loopOverride ?? geometry?.loops?.[0];

  if (!loop) {
    return [];
  }

  const cutExtent = extent ?? defaultOutlineCutExtent(ctx);
  const topZ = cutExtent.cutTopZ;
  const safeZ = safeHeightWorldZ(ctx, globals.safeHeight);
  const layers = cutLayersWorldZForExtent(cutExtent, settings.depthOffset, settings.stepDown);
  const finalZ = finalCutWorldZForExtent(cutExtent, settings.depthOffset);

  const roughSlot = resolveAdaptiveSlotGeometry(settings, { roughing: true });
  const segLen = minkowskiSegmentLen(globals.resolution);
  const trochSampleSpacing = trochoidSampleSpacing(
    roughSlot.forwardIncrement,
    roughSlot.trochoidRadius,
    globals.resolution
  );

  const entryLayout = resolveAdaptiveEntryLayout(
    loop,
    settings,
    adaptiveEntryOverridesFromGeometry(geometry),
    segLen,
    trochSampleSpacing,
    globals.resolution,
    globals.toolOrigin,
    offsetContext
  );
  if (!entryLayout) {
    return generateStandardOutlinePath(
      loop,
      settings,
      ctx,
      globals,
      geometry,
      undefined,
      cutExtent,
      offsetContext
    );
  }

  const toolStart = entryLayout.toolStart;
  const trochoidStartS = entryLayout.trochoidStartS;
  const slotCenterGuide = entryLayout.slotCenterGuide;
  const trochArcGuide = entryLayout.trochArcGuide;
  const slotHelixR = resolveSlotHelixRadius(roughSlot.slotClearance);
  const helixOpts = { stockTopZ: topZ, globals };
  const cutFeed = adjustedCutFeed(settings);
  const plungeFeed = settings.plungeRate;
  const travelFeed = globals.travelFeedRate;
  const points: ToolpathPoint[] = [];
  const approachZ = outlineApproachWorldZ(topZ, globals.safeHeight, settings.zStartOffset);

  points.push({ x: toolStart.x, y: toolStart.y, z: safeZ, rapid: true });
  if (approachZ < safeZ - 1e-4) {
    points.push({ x: toolStart.x, y: toolStart.y, z: approachZ, feedRate: plungeFeed });
  }

  const helixTarget = layers.length > 0 ? layers[0] : finalZ;
  let boreHelixAngle = 0;

  const initialBore = generateHelixBorePoints(toolStart, settings, approachZ, helixTarget, {
    ...helixOpts,
    taper: true,
    startAngle: boreHelixAngle,
    rotDir: resolveHelixRotationDir(settings.climbMilling),
    feedRate: plungeFeed,
  });
  appendPoints(points, initialBore.points);
  boreHelixAngle = initialBore.endAngle;

  const stepoverIncrement = adaptiveForwardIncrement(settings.toolDiameter, settings.stepover);
  const segmentsPerRev = helixSegmentsPerRev(globals.resolution);
  const rotDir = resolveHelixRotationDir(settings.climbMilling);
  const slotJoinCenter = sampleGuideAtS(trochArcGuide, trochoidStartS);
  const spurRadiusSampler =
    entryLayout.cornerSpurRanges.length > 0
      ? buildGuideRadiusSampler(
          roughSlot.trochoidRadius,
          trochArcGuide.totalLength,
          entryLayout.cornerSpurRanges
        )
      : undefined;

  for (let li = 0; li < layers.length; li++) {
    const layerZ = layers[li];
    const prevZ = li > 0 ? layers[li - 1] : helixTarget;

    if (li === 0 && Math.abs(layerZ - helixTarget) > 1e-4) {
      const layerBore = generateHelixBorePoints(toolStart, settings, helixTarget, layerZ, {
        ...helixOpts,
        taper: true,
        startAngle: boreHelixAngle,
        rotDir: resolveHelixRotationDir(settings.climbMilling),
        feedRate: plungeFeed,
      });
      if (!appendPoints(points, layerBore.points)) {
        break;
      }
      boreHelixAngle = layerBore.endAngle;
    }

    if (li === 0) {
      const splineGuide = buildSplineEntryGuide(
        toolStart,
        entryLayout.slotJoin,
        entryLayout.traverseTangent,
        trochSampleSpacing,
        layerZ
      );
      const layerTroch = generateContinuousEntryTrochoidPath(
        splineGuide,
        trochArcGuide,
        trochoidStartS,
        entryLayout.guideTraverseSign,
        {
          ...trochoidParams(loop, settings, slotCenterGuide, layerZ, true, globals, cutFeed),
          z: layerZ,
          arcGuide: trochArcGuide,
          trochoidRAtGuide: spurRadiusSampler,
          omitFirstOrbitSample: true,
        },
        slotCenterGuide,
        entryLayout.cornerSpurRanges
      );

      if (layerTroch.length === 0) continue;

      if (
        !appendBoreWidenAlignToTrochoidEntry(
          points,
          toolStart,
          layerZ,
          slotHelixR,
          helixRadiusAtZ(settings, layerZ, topZ),
          stepoverIncrement,
          rotDir,
          segmentsPerRev,
          plungeFeed,
          resolveOrbitRotSign(slotCenterGuide, settings.climbMilling)
        )
      ) {
        break;
      }
      if (!appendGeneratedPath(points, layerTroch)) break;
      continue;
    }

    const slotBoreCenter = { x: slotJoinCenter.x, y: slotJoinCenter.y };
    appendFreshSlotWidthBore(
      points,
      slotBoreCenter,
      prevZ,
      layerZ,
      slotHelixR,
      settings,
      helixOpts
    );

    const layerTroch = generateAdaptiveTrochoidalPath(
      loop,
      settings,
      layerZ,
      globals,
      true,
      trochoidStartS,
      0,
      true,
      offsetContext
    );

    if (layerTroch.length === 0) continue;

    if (
      !appendBoreWidenAlignToTrochoidEntry(
        points,
        slotBoreCenter,
        layerZ,
        slotHelixR,
        helixRadiusTaperedFromStart(settings, layerZ, prevZ, slotHelixR),
        stepoverIncrement,
        rotDir,
        segmentsPerRev,
        plungeFeed,
        resolveOrbitRotSign(slotCenterGuide, settings.climbMilling)
      )
    ) {
      break;
    }
    if (!appendGeneratedPath(points, layerTroch)) break;
  }

  if (settings.finishingPass) {
    const finishZ = layers.length > 0 ? layers[layers.length - 1] : finalZ;
    const finishPath = generateFinishingOutline(loop, settings, finishZ, globals, offsetContext);
    if (
      finishPath.length === 0 ||
      !appendConnectedFinishingPass(
        points,
        loop,
        settings,
        finishZ,
        safeZ,
        globals,
        finishPath,
        offsetContext
      )
    ) {
      appendRetractViaSlotCenter(points, slotJoinCenter, safeZ, travelFeed);
      return points;
    }
    return points;
  }

  appendRetractViaSlotCenter(points, slotJoinCenter, safeZ, travelFeed);
  return points;
}

function generateDrillPathForHole(
  cx: number,
  cy: number,
  settings: Operation['settings'],
  ctx: CutZContext,
  safeZ: number,
  holeTopZ?: number,
  holeBottomZ?: number
): ToolpathPoint[] {
  const stockTop = stockTopWorldZ(ctx);
  const stockBottom = ctx.worldBottomZ;
  const topZ =
    holeTopZ !== undefined && Number.isFinite(holeTopZ) ? holeTopZ : stockTop;
  // Prefer measured hole floor; never drill below stock bottom.
  let bottomZ =
    holeBottomZ !== undefined && Number.isFinite(holeBottomZ) ? holeBottomZ : stockBottom;
  if (bottomZ > topZ - 1e-4) {
    bottomZ = stockBottom;
  }
  bottomZ = Math.max(bottomZ, stockBottom);

  const cutExtent = outlineCutExtentFromLoopZ(topZ, bottomZ);
  // True peck increments (≤ peck depth each), not equalized milling layers.
  const layers = peckLayersWorldZForExtent(cutExtent, settings.depthOffset, settings.stepDown);
  const plungeFeed = Math.max(1, settings.plungeRate);
  const chipClearH = Math.max(0, settings.chipClearHeight ?? 2);
  const chipClearZ = topZ + chipClearH;
  const peckClearance = Math.max(0, settings.peckClearance ?? 0.5);
  const fullEvery = Math.max(0, Math.round(settings.peckFullRetractEvery ?? 0));
  const points: ToolpathPoint[] = [];

  if (layers.length === 0) return points;

  // Rapid to hole XY at safe Z, then plunge-feed approach to chip-clear / hole top.
  points.push({ x: cx, y: cy, z: safeZ, rapid: true });
  const approachZ = Math.min(safeZ, Math.max(chipClearZ, topZ));
  if (approachZ < safeZ - 1e-4) {
    points.push({ x: cx, y: cy, z: approachZ, feedRate: plungeFeed });
  }
  // Feed to hole opening before the first peck so the first cut starts at the surface.
  if (Math.abs(approachZ - topZ) > 1e-4) {
    points.push({ x: cx, y: cy, z: topZ, feedRate: plungeFeed });
  }

  for (let i = 0; i < layers.length; i++) {
    const layerZ = layers[i];
    const prevLayerZ = i > 0 ? layers[i - 1] : topZ;

    // After a retract, rapid down to previous depth + clearance, then feed the new peck only.
    if (i > 0) {
      const reentryZ = Math.min(
        Math.max(prevLayerZ + peckClearance, layerZ),
        Math.max(chipClearZ, topZ)
      );
      const last = points[points.length - 1];
      if (!last || Math.abs(last.z - reentryZ) > 1e-4) {
        points.push({ x: cx, y: cy, z: reentryZ, rapid: true });
      }
    }

    points.push({ x: cx, y: cy, z: layerZ, feedRate: plungeFeed });

    const isLast = i === layers.length - 1;
    const forceFull = fullEvery > 0 && (i + 1) % fullEvery === 0;
    if (isLast || forceFull || chipClearH <= 1e-6) {
      points.push({ x: cx, y: cy, z: safeZ, rapid: true });
    } else {
      const retractZ = Math.min(safeZ, Math.max(chipClearZ, topZ));
      points.push({ x: cx, y: cy, z: retractZ, rapid: true });
    }
  }

  return points;
}

function generateDrillPath(
  op: Operation,
  ctx: CutZContext,
  globals: ToolpathGlobalOptions
): ToolpathPoint[] {
  const { settings, geometry } = op;
  const holes = getSelectedHoles(geometry);
  if (holes.length === 0) return [];

  const safeZ = safeHeightWorldZ(ctx, globals.safeHeight);
  const points: ToolpathPoint[] = [];

  holes.forEach((hole) => {
    appendPoints(
      points,
      generateDrillPathForHole(
        hole.center.x,
        hole.center.y,
        settings,
        ctx,
        safeZ,
        hole.topZ,
        hole.bottomZ
      )
    );
  });

  const last = holes[holes.length - 1];
  points.push({ x: last.center.x, y: last.center.y, z: safeZ, rapid: true });
  return points;
}

function generateHelixPathForHole(
  cx: number,
  cy: number,
  holeR: number,
  settings: Operation['settings'],
  ctx: CutZContext,
  safeZ: number,
  globals: ToolpathGlobalOptions
): ToolpathPoint[] {
  const topZ = stockTopWorldZ(ctx);
  const targetZ = finalCutWorldZ(ctx, settings.depthOffset);
  const toolR = toolRadius(settings);
  const cutR = resolveInteriorHelixRadius(holeR, toolR, settings.radialOffset ?? 0);
  const useTaper = settings.boreTaperAngleDeg > 0;
  const plungeFeed = settings.plungeRate;
  const rotDir = resolveInteriorHelixRotationDir(settings.climbMilling);
  const segmentsPerRev = helixSegmentsPerRev(globals.resolution);
  const radialStepPerRev = settings.toolDiameter * (settings.stepover / 100);
  const helixStartZ = helixStartWorldZ(topZ, globals.safeHeight, settings.zStartOffset);
  const entryX = cx + cutR;
  const entryY = cy;
  const center = { x: cx, y: cy };
  const helixOpts = {
    stockTopZ: topZ,
    globals,
    taper: useTaper,
    interiorCutR: cutR,
    rotDir,
    feedRate: plungeFeed,
  };
  const points: ToolpathPoint[] = [];

  points.push({ x: entryX, y: entryY, z: safeZ, rapid: true });
  if (helixStartZ < safeZ - 1e-4) {
    points.push({ x: entryX, y: entryY, z: helixStartZ, feedRate: plungeFeed });
  }

  if (targetZ < helixStartZ - 1e-4) {
    const helixBore = generateHelixBorePoints(center, settings, helixStartZ, targetZ, helixOpts);
    appendPoints(points, helixBore.points);
    let finishAngle = helixBore.endAngle;
    let finishR = interiorHelixRadiusAtZ(cutR, targetZ, topZ, settings.boreTaperAngleDeg);

    if (useTaper) {
      const bottomR = finishR;
      if (bottomR + 1e-3 < cutR) {
        const spiralPoints = adjustBoreRadiusToSlotWidth(
          center,
          bottomR,
          cutR,
          targetZ,
          radialStepPerRev,
          rotDir,
          segmentsPerRev,
          finishAngle,
          plungeFeed
        );
        appendPoints(points, spiralPoints);
        finishR = cutR;
        const spiralEnd = lastPathPoint(spiralPoints);
        if (spiralEnd) {
          finishAngle = Math.atan2(spiralEnd.y - cy, spiralEnd.x - cx);
        }
      }
    }

    const finishOrbit = generateFullRevolutionOrbit(
      center,
      finishR,
      targetZ,
      finishAngle,
      rotDir,
      segmentsPerRev,
      plungeFeed
    );
    appendPoints(points, finishOrbit.points);
  }

  appendRetractViaSlotCenter(points, center, safeZ, globals.travelFeedRate);
  return points;
}

function generateHelixPath(
  op: Operation,
  ctx: CutZContext,
  globals: ToolpathGlobalOptions,
  warnings: string[] = []
): ToolpathPoint[] {
  const { settings, geometry } = op;
  const holes = getSelectedHoles(geometry);
  if (holes.length === 0) return [];

  const safeZ = safeHeightWorldZ(ctx, globals.safeHeight);
  const points: ToolpathPoint[] = [];

  holes.forEach((hole) => {
    const validation = validateHelixHole(hole.radius, settings, ctx);
    if (!validation.valid) {
      warnings.push(
        `Helix skipped hole at (${hole.center.x.toFixed(1)}, ${hole.center.y.toFixed(1)}): ${helixHoleInvalidLabel(validation.reason!)}`
      );
      return;
    }

    appendPoints(
      points,
      generateHelixPathForHole(
        hole.center.x,
        hole.center.y,
        hole.radius,
        settings,
        ctx,
        safeZ,
        globals
      )
    );
  });

  return points;
}

function largestLoop(loops: LoopPoint[][]): LoopPoint[] | null {
  let best: LoopPoint[] | null = null;
  let bestArea = -1;
  for (const loop of loops) {
    if (loop.length < 3) continue;
    const area = Math.abs(signedLoopArea2D(loop));
    if (area > bestArea) {
      bestArea = area;
      best = loop;
    }
  }
  return best;
}

function loopCentroid2D(loop: LoopPoint[]): { x: number; y: number } {
  let x = 0;
  let y = 0;
  for (const p of loop) {
    x += p.x;
    y += p.y;
  }
  const n = Math.max(loop.length, 1);
  return { x: x / n, y: y / n };
}

function orientLoopCcw(loop: LoopPoint[]): LoopPoint[] {
  return signedLoopArea2D(loop) >= 0 ? loop.map((p) => ({ ...p })) : [...loop].reverse().map((p) => ({ ...p }));
}

function pointInPocketRegion(
  x: number,
  y: number,
  outer: LoopPoint[],
  islands: LoopPoint[][]
): boolean {
  if (!pointInPolygon2D(x, y, outer)) return false;
  for (const island of islands) {
    if (island.length >= 3 && pointInPolygon2D(x, y, island)) return false;
  }
  return true;
}

function classifyPocketLoops(loops: LoopPoint[][]): {
  outer: LoopPoint[] | null;
  islands: LoopPoint[][];
} {
  const usable = loops.filter((l) => l.length >= 3);
  if (usable.length === 0) return { outer: null, islands: [] };
  const sorted = [...usable].sort(
    (a, b) => Math.abs(signedLoopArea2D(b)) - Math.abs(signedLoopArea2D(a))
  );
  return { outer: sorted[0], islands: sorted.slice(1) };
}

/** Match an island loop to a classified floor-hole loop (centroid + area). */
function matchesFloorHoleLoop(loop: LoopPoint[], floorHoles: LoopPoint[][]): boolean {
  if (floorHoles.length === 0 || loop.length < 3) return false;
  const c = loopCentroid2D(loop);
  const area = Math.abs(signedLoopArea2D(loop));
  for (const hole of floorHoles) {
    if (hole.length < 3) continue;
    const hc = loopCentroid2D(hole);
    if (Math.hypot(c.x - hc.x, c.y - hc.y) > 1.25) continue;
    const holeArea = Math.abs(signedLoopArea2D(hole));
    const areaTol = Math.max(holeArea, area, 1) * 0.35;
    if (Math.abs(area - holeArea) <= areaTol) return true;
  }
  return false;
}

/**
 * Islands that must remain keepouts. When clearHoles is on, drop floor openings
 * (drilled holes with no walls rising into the pocket) so clearing covers them.
 */
function pocketKeepoutIslands(
  islands: LoopPoint[][],
  floorHoleLoops: LoopPoint[][] | undefined,
  clearHoles: boolean
): LoopPoint[][] {
  if (!clearHoles || !floorHoleLoops || floorHoleLoops.length === 0) return islands;
  return islands.filter((isl) => !matchesFloorHoleLoop(isl, floorHoleLoops));
}

/** Pocket floor Z from the selected face boundary (median vertex Z). */
function pocketFaceWorldZ(outer: LoopPoint[], fallbackZ: number): number {
  if (outer.length === 0) return fallbackZ;
  const zs = outer.map((p) => p.z).sort((a, b) => a - b);
  return zs[Math.floor(zs.length / 2)];
}

/**
 * Clear from stock top down to the selected pocket face (+ depth offset).
 * Never continues below the face to the part bottom unless depth offset is negative.
 */
function pocketCutExtent(
  ctx: CutZContext,
  outer: LoopPoint[] | null
): OutlineCutExtent {
  const faceZ = outer ? pocketFaceWorldZ(outer, ctx.worldBottomZ) : ctx.worldBottomZ;
  const topZ = Math.max(stockTopWorldZ(ctx), faceZ);
  return outlineCutExtentFromLoopZ(topZ, faceZ);
}

/** First point inside the machinable pocket (outer inset, outside islands). */
function findPocketEntryPoint(
  outer: LoopPoint[],
  islands: LoopPoint[][],
  fallback: { x: number; y: number }
): { x: number; y: number } {
  if (pointInPocketRegion(fallback.x, fallback.y, outer, islands)) return fallback;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of outer) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  const dx = Math.max((maxX - minX) / 40, 0.5);
  const dy = Math.max((maxY - minY) / 40, 0.5);
  for (let y = minY; y <= maxY; y += dy) {
    for (let x = minX; x <= maxX; x += dx) {
      if (pointInPocketRegion(x, y, outer, islands)) return { x, y };
    }
  }
  return fallback;
}

/** Round-join Clipper options that preserve tool-radius clearance at acute tips. */
function pocketOffsetOptions(keepout: number, densify: number) {
  return {
    maxSegmentLen: densify,
    arcTolerance: camArcToleranceMm(keepout, densify) * CLIPPER_SCALE,
  };
}

/**
 * Build the tool-centerline pocket region: outer inset by keepout, minus island
 * keepouts. Always boolean-difference so the outer ring cannot cut through bosses.
 */
function pocketToolRegion(
  outer: LoopPoint[],
  islands: LoopPoint[][],
  keepout: number,
  densify: number
): { region: RegionLoops2D; keepouts: LoopPoint[][] } {
  const offsetOpts = pocketOffsetOptions(keepout, densify);
  const insetOuters = offsetClosedLoops2DAll(orientLoopCcw(outer), -keepout, offsetOpts).map(
    orientLoopCcw
  );

  const keepouts = islands
    .map((island) => offsetClosedLoop2D(orientLoopCcw(island), keepout, offsetOpts))
    .filter((l) => l.length >= 3)
    .map(orientLoopCcw);

  if (insetOuters.length === 0) return { region: { outers: [], holes: [] }, keepouts };

  const combined: LoopPoint[][] = [];
  for (const inset of insetOuters) {
    if (keepouts.length === 0) {
      combined.push(inset);
    } else {
      combined.push(...differenceLoops2D(inset, keepouts));
    }
  }
  const region = classifyRegionLoops2D(combined);
  return { region, keepouts };
}

function loopPerimeter2D(loop: LoopPoint[]): number {
  let perim = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    perim += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return perim;
}

/** Keep cutting long thin remainders even when area is small (narrow channel / leg tips). */
function loopWorthCutting(loop: LoopPoint[], minArea: number, stepover: number): boolean {
  if (loop.length < 3) return false;
  const area = Math.abs(signedLoopArea2D(loop));
  if (area >= minArea) return true;
  // Drop Clipper pinch-off micro-scraps (they shred the preview into ladders).
  if (area < stepover * stepover * 0.08) return false;
  const perim = loopPerimeter2D(loop);
  // Thin legs: long perimeter and enough mean width to be a real channel remnant.
  const meanWidth = perim > 1e-6 ? (2 * area) / perim : 0;
  return perim >= stepover * 4 && meanWidth >= stepover * 0.35;
}

/**
 * Contour-parallel rings as true constant-offset insets from the original
 * pocket boundary (keepout + n×stepover), not recursive erosion of the prior
 * ring. Recursive erosion pinches bent legs into a one-sided ribbon and leaves
 * open corridors; independent insets stay parallel to both walls until the
 * channel is too narrow for another ring.
 */
function buildContourParallelLevels(
  outer: LoopPoint[],
  islands: LoopPoint[][],
  keepout: number,
  stepover: number,
  maxLevels = 120
): LoopPoint[][][] {
  const densify = Math.max(stepover * 0.5, 0.5);
  const minArea = Math.max(stepover * stepover * 0.18, keepout * keepout * 0.12);
  const levels: LoopPoint[][][] = [];
  let prevArea = Infinity;

  for (let i = 0; i < maxLevels; i++) {
    const clearance = keepout + i * stepover;
    const { region } = pocketToolRegion(outer, islands, clearance, densify);
    const boundaries = regionBoundaryLoops(region).filter((l) =>
      loopWorthCutting(l, minArea, stepover)
    );
    if (boundaries.length === 0) break;

    const area = boundaries.reduce((s, l) => s + Math.abs(signedLoopArea2D(l)), 0);
    // Stop when inset no longer shrinks (numerical stall).
    if (area >= prevArea * 0.98 && i > 0) break;
    prevArea = area;
    levels.push(boundaries);
  }

  return levels;
}

function nearestPointOnLoop2D(
  loop: LoopPoint[],
  x: number,
  y: number
): { point: LoopPoint; index: number; dist: number } {
  let bestI = 0;
  let bestD = Infinity;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i];
    const d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
    if (d < bestD) {
      bestD = d;
      bestI = i;
    }
  }
  return { point: loop[bestI], index: bestI, dist: Math.sqrt(bestD) };
}

/** Rotate closed loop so it starts at the vertex nearest (x,y). */
function rotateLoopNearest(loop: LoopPoint[], x: number, y: number): LoopPoint[] {
  if (loop.length < 3) return loop;
  const { index } = nearestPointOnLoop2D(loop, x, y);
  if (index === 0) return loop.map((p) => ({ ...p }));
  return [...loop.slice(index), ...loop.slice(0, index)].map((p) => ({ ...p }));
}

/**
 * True when the straight XY link from A→B stays in the machinable pocket.
 * Island keepouts are always strict. Outer containment is padded so short
 * adjacent-ring stepover links (especially at concave bends) can feed.
 * Callers must also enforce max feed length — longer moves use clearance Z.
 */
function linkStaysInPocket(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  outer: LoopPoint[],
  islands: LoopPoint[][],
  samples = 12
): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);

  const hitsIsland = (x: number, y: number): boolean => {
    for (const isl of islands) {
      if (pointInPolygon2D(x, y, isl)) return true;
    }
    return false;
  };

  // Adjacent-ring links are short; densified outers can reject them at concave
  // bends. Pad outer containment for those only.
  const outerPad = len <= 3.25 ? 2.75 : 1.0;

  const pointOk = (x: number, y: number): boolean => {
    if (hitsIsland(x, y)) return false;
    return pointInPolygon2D(x, y, outer) || distToPolygonBoundary2D(x, y, outer) < outerPad;
  };

  if (len < 1e-6) return pointOk(ax, ay);
  const n = Math.max(samples, Math.ceil(len / 0.35));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    if (!pointOk(ax + dx * t, ay + dy * t)) return false;
  }
  return true;
}

function distToPolygonBoundary2D(x: number, y: number, loop: LoopPoint[]): number {
  let min = Infinity;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy || 1;
    let t = ((x - a.x) * dx + (y - a.y) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    min = Math.min(min, Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)));
  }
  return min;
}

/**
 * Approach the next cut start. Feed at cut depth only for short adjacent-ring
 * links that stay in the pocket; otherwise clearance-Z jog (safe + rapid XY +
 * plunge) between non-adjacent loops.
 */
function appendPocketApproach(
  points: ToolpathPoint[],
  x: number,
  y: number,
  z: number,
  feedRate: number,
  plungeRate: number,
  safeZ: number,
  pocketOuter: LoopPoint[],
  pocketIslands: LoopPoint[][],
  maxFeedLinkLen = 2.5
): boolean {
  const last = lastPathPoint(points);
  const atCutZ = last != null && Math.abs(last.z - z) < 1e-4;
  const dist = last != null ? Math.hypot(last.x - x, last.y - y) : Infinity;
  const adjacent = dist <= maxFeedLinkLen + 1e-6;
  const canFeed =
    atCutZ &&
    last != null &&
    adjacent &&
    linkStaysInPocket(last.x, last.y, x, y, pocketOuter, pocketIslands);

  if (canFeed) {
    if (dist > 0.05) {
      return appendPoints(points, [{ x, y, z, feedRate }]);
    }
    return true;
  }

  // Clearance move between non-adjacent zones (or unsafe cut-depth chords).
  if (last && Math.abs(last.z - safeZ) > 1e-4) {
    if (!appendPoints(points, [{ x: last.x, y: last.y, z: safeZ, rapid: true }])) {
      return false;
    }
  }
  return appendPoints(points, [
    { x, y, z: safeZ, rapid: true },
    { x, y, z, feedRate: plungeRate },
  ]);
}

/** True when job geometry lies inside parent (centroid, or most sample vertices). */
function jobContainedInLoop(poly: LoopPoint[], parent: LoopPoint[]): boolean {
  if (parent.length < 3 || poly.length < 1) return false;
  const c = loopCentroid2D(poly);
  if (pointInPolygon2D(c.x, c.y, parent)) return true;
  let inside = 0;
  const step = Math.max(1, Math.floor(poly.length / 8));
  let samples = 0;
  for (let i = 0; i < poly.length; i += step) {
    samples++;
    if (pointInPolygon2D(poly[i].x, poly[i].y, parent)) inside++;
  }
  return samples > 0 && inside / samples >= 0.6;
}

type PocketEntryContext = {
  entryType: Operation['settings']['outlineEntryType'];
  settings: Operation['settings'];
  globals: ToolpathGlobalOptions;
  stockTopZ: number;
  approachZ: number;
};

/**
 * Contour-parallel pocket fill: cut offset rings outside→inside.
 * Finish all concentric rings inside the nest just cleared before jumping to
 * another zone. Feed at cut depth only between adjacent rings (~stepover);
 * non-adjacent links use clearance-Z jogs (or helix/linear entry when configured).
 */
function appendContourParallelFill(
  points: ToolpathPoint[],
  levels: LoopPoint[][][],
  z: number,
  feedRate: number,
  climb: boolean,
  safeZ: number,
  pocketOuter: LoopPoint[],
  pocketIslands: LoopPoint[][],
  plungeRate: number,
  stepover = 2.5,
  entryCtx?: PocketEntryContext
): boolean {
  let cursorX = points.length > 0 ? points[points.length - 1].x : 0;
  let cursorY = points.length > 0 ? points[points.length - 1].y : 0;
  // Adjacent ring spacing is ~stepover; allow a little slack for bend chords.
  const maxFeedLinkLen = Math.max(stepover * 1.35, 1.25);
  const ringEntryType = entryCtx?.entryType ?? 'straight';

  type Job = { poly: LoopPoint[]; level: number; rootId: number; closed: boolean };
  const jobs: Job[] = [];

  // Level-0 outer rings (area-positive) define nest roots / separate arms.
  // Hole/island rings are not roots — their PIP interior is the keepout.
  const roots: LoopPoint[][] = [];
  if (levels.length > 0) {
    for (const raw of levels[0]) {
      if (raw.length >= 3 && signedLoopArea2D(raw) > 0) roots.push(raw);
    }
    if (roots.length === 0) {
      for (const raw of levels[0]) {
        if (raw.length >= 3) roots.push(raw);
      }
    }
  }

  const assignRoot = (poly: LoopPoint[]): number => {
    const c = loopCentroid2D(poly);
    let best = 0;
    let bestD = Infinity;
    for (let r = 0; r < roots.length; r++) {
      if (pointInPolygon2D(c.x, c.y, roots[r])) return r;
      const d = nearestPointOnLoop2D(roots[r], c.x, c.y).dist;
      if (d < bestD) {
        bestD = d;
        best = r;
      }
    }
    return best;
  };

  for (let li = 0; li < levels.length; li++) {
    for (const raw of levels[li]) {
      if (raw.length < 3) continue;
      // Contour rings already come from the boolean pocket region — do not
      // split them against island keepouts. That false-split keepout boundary
      // edges (midpoints PIP-inside) into open scraps with gaps.
      const poly = orientPocketRingForMilling(raw, climb, li);
      jobs.push({ poly, level: li, rootId: assignRoot(poly), closed: true });
    }
  }

  const remaining = [...jobs];
  /** Ring whose interior we must finish before leaving this zone. */
  let activeNest: LoopPoint[] | null = null;
  let activeRoot = -1;
  let lastLevel = -1;

  while (remaining.length > 0) {
    // Drop the active nest once nothing remains inside it.
    if (activeNest) {
      const stillInside = remaining.some((j) => jobContainedInLoop(j.poly, activeNest!));
      if (!stillInside) activeNest = null;
    }

    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const job = remaining[i];
      const poly = job.poly;
      const d0 = Math.hypot(poly[0].x - cursorX, poly[0].y - cursorY);
      const d1 = Math.hypot(
        poly[poly.length - 1].x - cursorX,
        poly[poly.length - 1].y - cursorY
      );
      let targetX = poly[0].x;
      let targetY = poly[0].y;
      let dist = Math.min(d0, d1);
      if (job.closed) {
        const nearest = nearestPointOnLoop2D(poly, cursorX, cursorY);
        dist = nearest.dist;
        targetX = nearest.point.x;
        targetY = nearest.point.y;
      } else if (d1 + 1e-6 < d0) {
        targetX = poly[poly.length - 1].x;
        targetY = poly[poly.length - 1].y;
      }

      const adjacent = dist <= maxFeedLinkLen + 1e-6;
      const canFeed =
        adjacent &&
        linkStaysInPocket(cursorX, cursorY, targetX, targetY, pocketOuter, pocketIslands);

      const inActiveNest = activeNest ? jobContainedInLoop(poly, activeNest) : false;
      const sameRoot = activeRoot < 0 || job.rootId === activeRoot;

      // Hard preference: finish concentric children inside the nest just cut
      // before traveling to another zone / arm of the pocket.
      let zonePenalty = 0;
      if (activeNest && !inActiveNest) zonePenalty += 5000;
      if (activeRoot >= 0 && !sameRoot && remaining.some((j) => j.rootId === activeRoot)) {
        zonePenalty += 2000;
      }

      // Prefer the next inward level inside the nest; avoid skipping ahead.
      const levelDelta =
        lastLevel < 0 ? job.level : Math.abs(job.level - (lastLevel + (inActiveNest ? 1 : 0)));
      const levelBias = inActiveNest
        ? job.level < lastLevel
          ? 80
          : (job.level - lastLevel - 1) * 12
        : job.level * 0.5;

      // Prefer feedable adjacent rings; non-adjacent still allowed but scored
      // higher so we clear nearby nest work before clearance-jogging away.
      const score =
        zonePenalty + dist + levelBias + levelDelta * 3 + (canFeed ? 0 : 25);
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const job = remaining.splice(bestIdx, 1)[0];
    let poly = job.poly;

    if (job.closed) {
      poly = rotateLoopNearest(poly, cursorX, cursorY);
    } else if (
      Math.hypot(poly[poly.length - 1].x - cursorX, poly[poly.length - 1].y - cursorY) + 1e-6 <
      Math.hypot(poly[0].x - cursorX, poly[0].y - cursorY)
    ) {
      poly = [...poly].reverse();
    }

    const start = poly[0];
    const lastBefore = lastPathPoint(points);
    const approachDist =
      lastBefore != null ? Math.hypot(lastBefore.x - start.x, lastBefore.y - start.y) : Infinity;
    const atCutZ = lastBefore != null && Math.abs(lastBefore.z - z) < 1e-4;
    const canFeedToStart =
      atCutZ &&
      approachDist <= maxFeedLinkLen + 1e-6 &&
      lastBefore != null &&
      linkStaysInPocket(
        lastBefore.x,
        lastBefore.y,
        start.x,
        start.y,
        pocketOuter,
        pocketIslands
      );

    if (canFeedToStart) {
      if (
        approachDist > 0.05 &&
        !appendPoints(points, [{ x: start.x, y: start.y, z, feedRate }])
      ) {
        return false;
      }
    } else if (
      entryCtx &&
      (ringEntryType === 'linear' || ringEntryType === 'helix') &&
      poly.length >= 3
    ) {
      // Same entry style as the layer start — ramp/helix from approachZ, not a vertical plunge.
      if (
        !appendPocketLayerEntry(
          points,
          ringEntryType,
          poly,
          start,
          entryCtx.approachZ,
          z,
          entryCtx.settings,
          entryCtx.globals,
          entryCtx.stockTopZ,
          pocketOuter,
          pocketIslands,
          safeZ,
          entryCtx.approachZ,
          job.level
        )
      ) {
        return false;
      }
      // Ramp/helix lead may finish away from the original seam — resume from there.
      const afterEntry = lastPathPoint(points);
      if (job.closed && afterEntry) {
        poly = rotateLoopNearest(poly, afterEntry.x, afterEntry.y);
      }
    } else if (
      !appendPocketApproach(
        points,
        start.x,
        start.y,
        z,
        feedRate,
        plungeRate,
        safeZ,
        pocketOuter,
        pocketIslands,
        maxFeedLinkLen
      )
    ) {
      return false;
    }

    const cutPts: ToolpathPoint[] = [];
    const cutStart = lastPathPoint(points);
    const ringStart = poly[0];
    if (
      cutStart &&
      Math.hypot(cutStart.x - ringStart.x, cutStart.y - ringStart.y) > 0.05
    ) {
      cutPts.push({ x: ringStart.x, y: ringStart.y, z, feedRate });
    }
    for (let i = 1; i < poly.length; i++) {
      cutPts.push({ x: poly[i].x, y: poly[i].y, z, feedRate });
    }

    // Always close Clipper rings (first vertex is not repeated). Leaving a
    // seam open for nest linking produced visible gaps on outline-only and
    // any outer ring that still had children inside.
    if (job.closed && poly.length >= 3) {
      const last = poly[poly.length - 1];
      const startPt = poly[0];
      if (Math.hypot(last.x - startPt.x, last.y - startPt.y) > 1e-4) {
        cutPts.push({ x: startPt.x, y: startPt.y, z, feedRate });
      }
    }
    if (cutPts.length > 0 && !appendPoints(points, cutPts)) return false;

    const end = lastPathPoint(points);
    if (end) {
      cursorX = end.x;
      cursorY = end.y;
    }

    lastLevel = job.level;
    activeRoot = job.rootId;
    // Spiral into outer (area-positive) rings only. Hole/island rings are
    // keepout boundaries — their PIP interior is the island, not the pocket.
    if (job.closed && signedLoopArea2D(poly) > 0) {
      activeNest = poly;
    }
  }

  return true;
}

/** Largest area-positive ring from the outermost pocket level — wall entry guide. */
function pocketEntryContour(levels: LoopPoint[][][]): LoopPoint[] | null {
  if (levels.length === 0 || levels[0].length === 0) return null;
  const outers = levels[0].filter((l) => l.length >= 3 && signedLoopArea2D(l) > 0);
  const pool = outers.length > 0 ? outers : levels[0].filter((l) => l.length >= 3);
  if (pool.length === 0) return null;
  return pool
    .slice()
    .sort((a, b) => Math.abs(signedLoopArea2D(b)) - Math.abs(signedLoopArea2D(a)))[0];
}

/**
 * Only the outermost wall loops are internal cuts (tool inside a cavity).
 * Island keepouts and nested inward clear rings circle remaining stock like
 * external island cuts — climb should roll CW around them (CW spindle).
 */
function isPocketInternalCut(raw: LoopPoint[], level: number): boolean {
  return level === 0 && signedLoopArea2D(raw) >= 0;
}

/**
 * Orient a pocket ring for climb / conventional with a CW spindle (viewed from above).
 * Internal cuts (outer walls) → climb CCW; external-like cuts (islands + nested
 * inward loops) → climb CW. Conventional is the opposite.
 */
function orientPocketRingForMilling(
  raw: LoopPoint[],
  climb: boolean,
  level = 0
): LoopPoint[] {
  const isInternalCut = isPocketInternalCut(raw, level);
  const wantCcw = climb ? isInternalCut : !isInternalCut;
  const isCcw = signedLoopArea2D(raw) >= 0;
  const loop = wantCcw === isCcw ? raw : [...raw].reverse();
  return loop.map((p) => ({ ...p }));
}

type PocketHelixBore = { center: { x: number; y: number }; helixR: number };

/** Clearance from pocket walls/islands at a tool-center point; -1 if outside. */
function pocketHelixClearance(
  x: number,
  y: number,
  linkOuter: LoopPoint[],
  islands: LoopPoint[][]
): number {
  if (!pointInPolygon2D(x, y, linkOuter)) return -1;
  let clear = distToPolygonBoundary2D(x, y, linkOuter);
  for (const isl of islands) {
    if (isl.length < 3) continue;
    if (pointInPolygon2D(x, y, isl)) return -1;
    clear = Math.min(clear, distToPolygonBoundary2D(x, y, isl));
  }
  return clear;
}

/**
 * Unit normal at `join` on `contour` that points into the machinable pocket.
 * Falls back to centroid direction when the contour tangent is unusable.
 */
function pocketInwardNormalAtJoin(
  contour: LoopPoint[],
  join: { x: number; y: number },
  linkOuter: LoopPoint[],
  islands: LoopPoint[][]
): { x: number; y: number } {
  const nearest = nearestPointOnLoop2D(contour, join.x, join.y);
  const i0 = nearest.index;
  const prev = contour[(i0 - 1 + contour.length) % contour.length];
  const next = contour[(i0 + 1) % contour.length];
  const tx = next.x - prev.x;
  const ty = next.y - prev.y;
  const tLen = Math.hypot(tx, ty) || 1;
  const nx0 = -ty / tLen;
  const ny0 = tx / tLen;
  const probe = 0.75;
  const a = { x: join.x + nx0 * probe, y: join.y + ny0 * probe };
  const b = { x: join.x - nx0 * probe, y: join.y - ny0 * probe };
  const aOk = pointInPocketRegion(a.x, a.y, linkOuter, islands);
  const bOk = pointInPocketRegion(b.x, b.y, linkOuter, islands);
  if (aOk && !bOk) return { x: nx0, y: ny0 };
  if (bOk && !aOk) return { x: -nx0, y: -ny0 };
  if (aOk && bOk) {
    // Both sides look free (thin keepout ring) — pick the one deeper into the pocket.
    const ca = pocketHelixClearance(a.x, a.y, linkOuter, islands);
    const cb = pocketHelixClearance(b.x, b.y, linkOuter, islands);
    return ca >= cb ? { x: nx0, y: ny0 } : { x: -nx0, y: -ny0 };
  }
  const c = loopCentroid2D(linkOuter);
  const dx = c.x - join.x;
  const dy = c.y - join.y;
  const len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

/**
 * Helix bore center just inside the pocket from the contour join.
 * Stays close to the loop start so the lead-in is a short wall-local move,
 * not a floor-crossing spline.
 */
function findPocketHelixBoreCenter(
  linkOuter: LoopPoint[],
  islands: LoopPoint[][],
  joinPoint: { x: number; y: number },
  preferredHelixR: number,
  entryContour?: LoopPoint[]
): PocketHelixBore | null {
  const minR = Math.max(preferredHelixR * 0.25, 0.3);
  const contour =
    entryContour && entryContour.length >= 3 ? entryContour : linkOuter;
  const primary = pocketInwardNormalAtJoin(contour, joinPoint, linkOuter, islands);
  // Try both normals — winding/orient can flip which side looks "inward".
  const normals = [primary, { x: -primary.x, y: -primary.y }];
  const nearest = nearestPointOnLoop2D(contour, joinPoint.x, joinPoint.y);
  const i0 = nearest.index;
  const prev = contour[(i0 - 1 + contour.length) % contour.length];
  const next = contour[(i0 + 1) % contour.length];
  const tx = next.x - prev.x;
  const ty = next.y - prev.y;
  const tLen = Math.hypot(tx, ty) || 1;
  const tangent = { x: tx / tLen, y: ty / tLen };

  const radii = [
    preferredHelixR,
    preferredHelixR * 0.85,
    preferredHelixR * 0.65,
    preferredHelixR * 0.5,
    preferredHelixR * 0.35,
    minR,
  ];
  // Stand-off from the wall = helix radius + small gap.
  const standoffs = [1.0, 1.15, 1.35, 1.6, 2.0, 2.6, 3.4];
  const lateral = [0, 0.35, -0.35, 0.75, -0.75];

  let best: PocketHelixBore | null = null;
  let bestScore = -Infinity;
  for (const inward of normals) {
    for (const helixR of radii) {
      for (const k of standoffs) {
        for (const lat of lateral) {
          const dist = helixR * k;
          const p = {
            x: joinPoint.x + inward.x * dist + tangent.x * helixR * lat,
            y: joinPoint.y + inward.y * dist + tangent.y * helixR * lat,
          };
          if (!pointInPocketRegion(p.x, p.y, linkOuter, islands)) continue;
          const clear = pocketHelixClearance(p.x, p.y, linkOuter, islands);
          // Fit the bore disc; allow slight encroachment on the join wall.
          if (clear < helixR * 0.85) continue;
          const facing = {
            x: p.x + ((joinPoint.x - p.x) / (Math.hypot(joinPoint.x - p.x, joinPoint.y - p.y) || 1)) * helixR,
            y: p.y + ((joinPoint.y - p.y) / (Math.hypot(joinPoint.x - p.x, joinPoint.y - p.y) || 1)) * helixR,
          };
          // Lead from join-facing circumference to join must stay in-pocket.
          const leadLen = Math.hypot(facing.x - joinPoint.x, facing.y - joinPoint.y);
          const leadOk =
            leadLen < 0.05 ||
            linkStaysInPocket(facing.x, facing.y, joinPoint.x, joinPoint.y, linkOuter, islands) ||
            (leadLen <= helixR * 2.5 &&
              pointInPocketRegion(facing.x, facing.y, linkOuter, islands));
          if (!leadOk) continue;

          const distJoin = Math.hypot(p.x - joinPoint.x, p.y - joinPoint.y);
          const score =
            (helixR / preferredHelixR) * 100 - distJoin * 35 - Math.abs(k - 1.15) * 2 - Math.abs(lat) * 3;
          if (score > bestScore) {
            bestScore = score;
            best = { center: p, helixR };
          }
        }
      }
    }
  }
  return best;
}

/** True when every sample of a polyline stays in the machinable pocket. */
function polylineStaysInPocket(
  pts: { x: number; y: number }[],
  linkOuter: LoopPoint[],
  islands: LoopPoint[][]
): boolean {
  if (pts.length === 0) return false;
  for (let i = 0; i < pts.length; i++) {
    if (!pointInPocketRegion(pts[i].x, pts[i].y, linkOuter, islands)) return false;
    if (i > 0 && !linkStaysInPocket(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y, linkOuter, islands)) {
      return false;
    }
  }
  return true;
}

/**
 * Short lead from the helix circumference (join-facing) to the contour start.
 * Rejects any path that crosses islands / leaves the pocket.
 */
function buildPocketHelixLeadIn(
  bore: PocketHelixBore,
  helixEnd: { x: number; y: number },
  join: { x: number; y: number },
  traverseTangent: { x: number; y: number },
  linkOuter: LoopPoint[],
  islands: LoopPoint[][],
  sampleSpacing: number,
  layerZ: number,
  feedRate: number
): ToolpathPoint[] | null {
  const joinAngle = Math.atan2(join.y - bore.center.y, join.x - bore.center.x);
  const facing = {
    x: bore.center.x + Math.cos(joinAngle) * bore.helixR,
    y: bore.center.y + Math.sin(joinAngle) * bore.helixR,
  };

  const pts: ToolpathPoint[] = [];
  const pushIfNew = (x: number, y: number) => {
    const last = pts[pts.length - 1] ?? helixEnd;
    if (Math.hypot(x - last.x, y - last.y) > sampleSpacing * 0.25) {
      pts.push({ x, y, z: layerZ, feedRate });
    }
  };

  // Circumference arc at cut depth toward the join-facing point (stays on bore).
  const endAngle = Math.atan2(helixEnd.y - bore.center.y, helixEnd.x - bore.center.x);
  let dAng = joinAngle - endAngle;
  while (dAng > Math.PI) dAng -= Math.PI * 2;
  while (dAng < -Math.PI) dAng += Math.PI * 2;
  const arcSteps = Math.max(1, Math.ceil((Math.abs(dAng) * bore.helixR) / Math.max(sampleSpacing, 0.2)));
  for (let i = 1; i <= arcSteps; i++) {
    const a = endAngle + (dAng * i) / arcSteps;
    pushIfNew(
      bore.center.x + Math.cos(a) * bore.helixR,
      bore.center.y + Math.sin(a) * bore.helixR
    );
  }
  pushIfNew(facing.x, facing.y);

  // Prefer a short straight radial to the wall when it stays in-pocket.
  if (linkStaysInPocket(facing.x, facing.y, join.x, join.y, linkOuter, islands)) {
    pushIfNew(join.x, join.y);
    return polylineStaysInPocket(pts, linkOuter, islands) ? pts : null;
  }

  // Tight Hermite only if every sample stays in the pocket.
  const spline = buildOutlineSplineEntryGuide(
    facing,
    join,
    traverseTangent,
    sampleSpacing,
    layerZ
  );
  if (
    spline.length >= 2 &&
    polylineStaysInPocket(spline, linkOuter, islands)
  ) {
    for (const p of spline) pushIfNew(p.x, p.y);
    return pts.length > 0 ? pts : null;
  }

  return null;
}

/**
 * Descend into a pocket layer like outline: straight plunge, linear contour ramp,
 * or interior helix bore. When the tool is not already at the entry, ramps/helices
 * start at `approachZ` (never a full-depth vertical plunge to a prior layer).
 */
function appendPocketLayerEntry(
  points: ToolpathPoint[],
  entryType: Operation['settings']['outlineEntryType'],
  entryContour: LoopPoint[],
  entryStart: { x: number; y: number },
  fromZ: number,
  layerZ: number,
  settings: Operation['settings'],
  globals: ToolpathGlobalOptions,
  stockTopZ: number,
  linkOuter: LoopPoint[],
  islands: LoopPoint[][],
  safeZ: number,
  approachZ: number,
  ringLevel = 0
): boolean {
  const plunge = settings.plungeRate;
  const sampleSpacing = pathSampleSpacing(globals.resolution);
  const climb = settings.climbMilling !== false;
  // Contour is oriented for milling; always traverse it forward.
  const contour =
    entryContour.length >= 3
      ? orientPocketRingForMilling(entryContour, climb, ringLevel)
      : entryContour;
  const climbForward = true;

  const ensureAt = (x: number, y: number, z: number): boolean => {
    const last = lastPathPoint(points);
    if (
      last &&
      Math.hypot(last.x - x, last.y - y) < 0.05 &&
      Math.abs(last.z - z) < 1e-4
    ) {
      return true;
    }
    return appendPocketApproach(
      points,
      x,
      y,
      z,
      settings.feedRate,
      plunge,
      safeZ,
      linkOuter,
      islands,
      Math.max(stepoverMmHint(settings), 1.25)
    );
  };

  /** Use prior-layer Z only when already parked on the entry; else approach above stock. */
  const rampStartZ = (entryX: number, entryY: number): number => {
    const last = lastPathPoint(points);
    if (
      last &&
      Math.hypot(last.x - entryX, last.y - entryY) < 0.75 &&
      Math.abs(last.z - fromZ) < 0.2
    ) {
      return fromZ;
    }
    return approachZ;
  };

  const resolvedType = entryType ?? 'straight';

  if (resolvedType === 'linear' && contour.length >= 3) {
    const startZ = rampStartZ(entryStart.x, entryStart.y);
    if (!ensureAt(entryStart.x, entryStart.y, startZ)) return false;
    const ramp = generateContourLinearRamp(
      contour,
      entryStart,
      startZ,
      layerZ,
      outlineRampLengthMm(settings),
      settings.rampAngleDeg,
      plunge,
      sampleSpacing,
      climbForward
    );
    return appendPoints(points, ramp.points);
  }

  if (resolvedType === 'helix' && contour.length >= 3) {
    const preferredR = resolveHelixRadius(settings);
    const bore = findPocketHelixBoreCenter(
      linkOuter,
      islands,
      entryStart,
      preferredR,
      contour
    );

    const fallBackLinear = (): boolean => {
      const startZ = rampStartZ(entryStart.x, entryStart.y);
      if (!ensureAt(entryStart.x, entryStart.y, startZ)) return false;
      const ramp = generateContourLinearRamp(
        contour,
        entryStart,
        startZ,
        layerZ,
        outlineRampLengthMm(settings),
        settings.rampAngleDeg,
        plunge,
        sampleSpacing,
        climbForward
      );
      return appendPoints(points, ramp.points);
    };

    if (!bore) {
      // No safe bore beside the join — linear ramp along the contour.
      return fallBackLinear();
    }

    // Start on the far side of the bore so the helix finishes join-facing.
    const joinAngle = Math.atan2(
      entryStart.y - bore.center.y,
      entryStart.x - bore.center.x
    );
    const facing = {
      x: bore.center.x + Math.cos(joinAngle) * bore.helixR,
      y: bore.center.y + Math.sin(joinAngle) * bore.helixR,
    };

    const startAngle = joinAngle + Math.PI;
    const boreStart = {
      x: bore.center.x + Math.cos(startAngle) * bore.helixR,
      y: bore.center.y + Math.sin(startAngle) * bore.helixR,
    };
    const startZ = rampStartZ(boreStart.x, boreStart.y);
    if (!ensureAt(boreStart.x, boreStart.y, startZ)) return false;

    const rotDir = resolveInteriorHelixRotationDir(settings.climbMilling);
    const helixFeed = settings.helixFeedRate > 0 ? settings.helixFeedRate : plunge;
    const borePts = generateHelixBorePoints(bore.center, settings, startZ, layerZ, {
      stockTopZ,
      globals,
      taper: true,
      taperFromStart: true,
      helixR: bore.helixR,
      startAngle,
      rotDir,
      feedRate: helixFeed,
    });
    if (!appendPoints(points, borePts.points)) return false;

    const helixEnd = lastPathPoint(points);
    if (!helixEnd) return true;

    const arcGuide = buildArcLengthGuide(contour, Math.max(sampleSpacing, 0.25));
    if (arcGuide.totalLength <= 0) return true;
    const joinS = findClosestSOnGuide(arcGuide, entryStart).s;
    const joinFrame = sampleGuideAtS(arcGuide, joinS);
    const tLen = Math.hypot(joinFrame.tx, joinFrame.ty) || 1;
    const traverseTangent = {
      x: joinFrame.tx / tLen,
      y: joinFrame.ty / tLen,
    };

    const leadPts = buildPocketHelixLeadIn(
      bore,
      helixEnd,
      { x: entryStart.x, y: entryStart.y },
      traverseTangent,
      linkOuter,
      islands,
      sampleSpacing,
      layerZ,
      settings.feedRate
    );
    if (!leadPts || leadPts.length === 0) {
      // Bore finder already validated a short facing→join lead.
      return appendPoints(points, [
        { x: facing.x, y: facing.y, z: layerZ, feedRate: settings.feedRate },
        { x: entryStart.x, y: entryStart.y, z: layerZ, feedRate: settings.feedRate },
      ]);
    }
    return appendPoints(points, leadPts);
  }

  // Straight plunge (default).
  const startZ = rampStartZ(entryStart.x, entryStart.y);
  if (!ensureAt(entryStart.x, entryStart.y, startZ)) return false;
  return appendStraightOutlineEntry(points, entryStart, startZ, layerZ, plunge, true);
}

function stepoverMmHint(settings: Operation['settings']): number {
  return Math.max(settings.toolDiameter * (settings.stepover / 100), 0.1);
}

function generatePocketPath(
  op: Operation,
  ctx: CutZContext,
  globals: ToolpathGlobalOptions
): ToolpathPoint[] {
  const { settings, geometry } = op;
  if (!hasRegionGeometry(geometry)) {
    return [];
  }

  const loops = geometry?.loops?.filter((l) => l.length >= 3) ?? [];
  const { outer, islands: classifiedIslands } = classifyPocketLoops(loops);
  const rawIslands = pocketKeepoutIslands(
    classifiedIslands,
    geometry?.floorHoleLoops,
    settings.clearHoles === true
  );
  const outlineOnly = settings.outlineOnly === true;
  const cutExtent = pocketCutExtent(ctx, outer);
  let layers = cutLayersWorldZForExtent(cutExtent, settings.depthOffset, settings.stepDown);
  // Face-mill when the selected plane is at stock top (or flush): still cut once at the face.
  if (layers.length === 0) {
    const faceZ = finalCutWorldZForExtent(cutExtent, settings.depthOffset);
    layers = [faceZ];
  }

  if (!outer) {
    // Fallback: AABB zigzag when loops are missing.
    const { minX, maxX, minY, maxY } = getBounds(geometry);
    const stepover = settings.toolDiameter * (settings.stepover / 100);
    const safeZ = safeHeightWorldZ(ctx, globals.safeHeight);
    const cutFeed = baseCutFeed(settings);
    const points: ToolpathPoint[] = [];
    points.push({ x: minX, y: minY, z: safeZ, rapid: true });
    for (const layerZ of layers) {
      points.push({ x: minX, y: minY, z: layerZ, feedRate: settings.plungeRate });
      let y = minY;
      let direction = 1;
      while (y <= maxY) {
        points.push({ x: direction === 1 ? maxX : minX, y, z: layerZ, feedRate: cutFeed });
        y += stepover;
        if (y <= maxY) {
          points.push({ x: direction === 1 ? maxX : minX, y, z: layerZ, feedRate: cutFeed });
        }
        direction *= -1;
      }
    }
    points.push({ x: minX, y: minY, z: safeZ, rapid: true });
    return points;
  }

  const toolR = toolRadius(settings);
  const stepover = Math.max(settings.toolDiameter * (settings.stepover / 100), 0.1);
  const stock = finishingStockAllowance(settings);
  // Same wall offset model as outline: tool radius + additional radial offset.
  // Positive = farther from the wall; negative = closer. Stock is left for finishing.
  const wallOffset = Math.max(toolR + (settings.radialOffset ?? 0), 0.05);
  const keepout = wallOffset + stock;
  const safeZ = safeHeightWorldZ(ctx, globals.safeHeight);
  const cutFeed = baseCutFeed(settings);
  const finishFeed = adjustedCutFeed(settings);
  const points: ToolpathPoint[] = [];
  const entryType = settings.outlineEntryType ?? 'straight';

  // Tool-centerline region: inset outer wall; expand islands (bosses / voids).
  const densify = Math.max(stepover * 0.5, 0.5);
  const { keepouts: islands } = pocketToolRegion(outer, rawIslands, keepout, densify);
  // Largest inset component for link containment (never a tiny scrap).
  const allInsets = offsetClosedLoops2DAll(
    orientLoopCcw(outer),
    -keepout,
    pocketOffsetOptions(keepout, densify)
  );
  const fullInset =
    allInsets.slice().sort((a, b) => Math.abs(signedLoopArea2D(b)) - Math.abs(signedLoopArea2D(a)))[0] ??
    [];
  const linkOuter = fullInset.length >= 3 ? fullInset : orientLoopCcw(outer);
  const allLevels = buildContourParallelLevels(outer, rawIslands, keepout, stepover);
  // Outline only: wall perimeters (outer + island keepouts at level 0), no inward clear.
  const levels = outlineOnly && allLevels.length > 0 ? [allLevels[0]] : allLevels;
  const entryContour = pocketEntryContour(levels);
  const entry =
    entryContour && entryContour.length >= 3
      ? nearestPointOnLoop2D(entryContour, loopCentroid2D(linkOuter).x, loopCentroid2D(linkOuter).y)
          .point
      : levels.length > 0 && levels[0].length > 0
        ? nearestPointOnLoop2D(levels[0][0], loopCentroid2D(linkOuter).x, loopCentroid2D(linkOuter).y)
            .point
        : findPocketEntryPoint(linkOuter, islands, loopCentroid2D(linkOuter));

  const stockTopZ = cutExtent.cutTopZ;
  const approachZ = outlineApproachWorldZ(stockTopZ, globals.safeHeight, settings.zStartOffset);
  const climb = settings.climbMilling !== false;
  const guide =
    entryContour && entryContour.length >= 3
      ? orientPocketRingForMilling(entryContour, climb, 0)
      : [{ x: entry.x, y: entry.y, z: stockTopZ }];
  const entryOnGuide =
    guide.length >= 3
      ? nearestPointOnLoop2D(guide, entry.x, entry.y).point
      : entry;
  const helixBore =
    entryType === 'helix'
      ? findPocketHelixBoreCenter(
          linkOuter,
          islands,
          entryOnGuide,
          resolveHelixRadius(settings),
          guide.length >= 3 ? guide : undefined
        )
      : null;
  const firstApproachXY = helixBore
    ? {
        x: helixBore.center.x + helixBore.helixR,
        y: helixBore.center.y,
      }
    : entryOnGuide;

  appendOutlineApproachToStart(
    points,
    firstApproachXY,
    safeZ,
    approachZ,
    settings.plungeRate
  );

  const entryCtx: PocketEntryContext = {
    entryType,
    settings,
    globals,
    stockTopZ,
    approachZ,
  };

  for (let li = 0; li < layers.length; li++) {
    const layerZ = layers[li];
    const fromZ = li === 0 ? approachZ : layers[li - 1];

    if (
      !appendPocketLayerEntry(
        points,
        entryType,
        guide,
        entryOnGuide,
        fromZ,
        layerZ,
        settings,
        globals,
        stockTopZ,
        linkOuter,
        islands,
        safeZ,
        approachZ,
        0
      )
    ) {
      return points;
    }

    if (
      !appendContourParallelFill(
        points,
        levels,
        layerZ,
        cutFeed,
        settings.climbMilling,
        safeZ,
        linkOuter,
        islands,
        settings.plungeRate,
        stepover,
        entryCtx
      )
    ) {
      return points;
    }
  }

  if (settings.finishingPass && layers.length > 0) {
    const finishZ = layers[layers.length - 1];
    const finishDensify = Math.max(toolR * 0.5, 0.5);

    /**
     * Finish / chip-clear must use the boolean pocket region at the given
     * clearance. Offsetting only the outer loop cuts straight through islands.
     */
    const appendFinishRings = (clearance: number, feed: number, passes: number): boolean => {
      const { region, keepouts } = pocketToolRegion(outer, rawIslands, clearance, finishDensify);
      const rings = regionBoundaryLoops(region).filter((l) => l.length >= 3);
      if (rings.length === 0) return true;
      const finishOuter =
        region.outers[0] ??
        offsetClosedLoop2D(
          orientLoopCcw(outer),
          -clearance,
          pocketOffsetOptions(clearance, finishDensify)
        );
      for (let p = 0; p < passes; p++) {
        if (
          !appendContourParallelFill(
            points,
            [rings],
            finishZ,
            feed,
            settings.climbMilling,
            safeZ,
            finishOuter,
            keepouts,
            settings.plungeRate,
            stepover
          )
        ) {
          return false;
        }
      }
      return true;
    };

    if (settings.chipClearBeforeFinal === true) {
      if (!appendFinishRings(wallOffset + stock, finishFeed, 1)) return points;
    }
    const passCount = Math.max(1, Math.round(settings.finishPassCount ?? 1));
    if (!appendFinishRings(wallOffset, finishFeed, passCount)) return points;
  }

  const last = lastPathPoint(points);
  if (last) {
    points.push({ x: last.x, y: last.y, z: safeZ, rapid: true });
  }
  return points;
}

function sampleSurfaceZ(
  samples: LoopPoint[],
  x: number,
  y: number,
  fallbackZ: number
): number {
  if (samples.length === 0) return fallbackZ;
  let best = samples[0];
  let bestD = Infinity;
  // Cap search for performance on large sample sets.
  const stride = samples.length > 400 ? Math.ceil(samples.length / 400) : 1;
  for (let i = 0; i < samples.length; i += stride) {
    const s = samples[i];
    const d = (s.x - x) * (s.x - x) + (s.y - y) * (s.y - y);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  // Refine around the coarse hit.
  const refineR = Math.max(Math.sqrt(bestD) * 2, 1);
  const refineR2 = refineR * refineR;
  for (const s of samples) {
    const d = (s.x - x) * (s.x - x) + (s.y - y) * (s.y - y);
    if (d < bestD && d <= refineR2) {
      bestD = d;
      best = s;
    }
  }
  return best.z;
}

function generateContourPath(
  op: Operation,
  ctx: CutZContext,
  globals: ToolpathGlobalOptions
): ToolpathPoint[] {
  const { settings, geometry } = op;
  if (!hasRegionGeometry(geometry)) {
    return [];
  }

  const safeZ = safeHeightWorldZ(ctx, globals.safeHeight);
  const cutFeed = baseCutFeed(settings);
  const plungeFeed = Math.max(1, settings.plungeRate);
  const samples = geometry?.surfaceSamples ?? [];
  const loops = geometry?.loops?.filter((l) => l.length >= 3) ?? [];
  const boundary = largestLoop(loops);
  const points: ToolpathPoint[] = [];

  // Bounds from surface samples or loops.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const boundSrc = samples.length > 0 ? samples : boundary ?? [];
  if (boundSrc.length === 0) {
    const b = getBounds(geometry);
    minX = b.minX;
    maxX = b.maxX;
    minY = b.minY;
    maxY = b.maxY;
  } else {
    for (const p of boundSrc) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
  }

  const stepover = Math.max(settings.toolDiameter * (settings.stepover / 100), 0.5);
  const sampleDx = Math.max(stepover * 0.5, 0.75);
  const topZ = stockTopWorldZ(ctx);
  const depthOffset = settings.depthOffset ?? 0;

  points.push({ x: minX, y: minY, z: safeZ, rapid: true });

  let y = minY;
  let direction = 1;
  let firstCut = true;

  while (y <= maxY + 1e-6) {
    const row: { x: number; z: number }[] = [];
    for (let x = minX; x <= maxX + 1e-6; x += sampleDx) {
      if (boundary && boundary.length >= 3 && !pointInPolygon2D(x, y, boundary)) continue;
      const surfaceZ = sampleSurfaceZ(samples, x, y, topZ);
      row.push({ x, z: surfaceZ + depthOffset });
    }

    if (row.length >= 2) {
      if (direction < 0) row.reverse();
      for (let i = 0; i < row.length; i++) {
        const p = row[i];
        if (firstCut) {
          points.push({ x: p.x, y, z: p.z, feedRate: plungeFeed });
          firstCut = false;
        } else if (i === 0) {
          // Link rows at feed (not rapid) so Z can blend across surface.
          points.push({ x: p.x, y, z: p.z, feedRate: cutFeed });
        } else {
          points.push({ x: p.x, y, z: p.z, feedRate: cutFeed });
        }
      }
      direction *= -1;
    }
    y += stepover;
  }

  const end = lastPathPoint(points);
  if (end) {
    points.push({ x: end.x, y: end.y, z: safeZ, rapid: true });
  }
  return points;
}

function normalizedSettings(settings: Operation['settings']): Operation['settings'] {
  return clampOperationSettings({ ...DEFAULT_SETTINGS, ...settings });
}

function generatePathForOperation(
  op: Operation,
  ctx: CutZContext,
  globals: ToolpathGlobalOptions,
  warnings: string[] = []
): ToolpathPoint[] {
  const normalizedOp = normalizeOperation(op);
  const settings = normalizedSettings(normalizedOp.settings);
  const operation = { ...normalizedOp, settings };

  switch (operation.type) {
    case 'outline':
    case 'adaptive-outline':
      return generateOutlinePath(operation, ctx, globals);
    case 'drill':
      return generateDrillPath(operation, ctx, globals);
    case 'helix':
      return generateHelixPath(operation, ctx, globals, warnings);
    case 'pocket':
      return generatePocketPath(operation, ctx, globals);
    case 'contour':
      return generateContourPath(operation, ctx, globals);
    case 'custom-gcode':
      return [];
    default:
      return [];
  }
}

export const INTER_OPERATION_TRAVEL_PREFIX = '__travel__';

export function generateToolpaths(
  operations: Operation[],
  partBounds: PartBounds | null = null,
  globals: ToolpathGlobalOptions = {
    safeHeight: DEFAULT_SAFE_HEIGHT,
    resolution: DEFAULT_TOOLPATH_RESOLUTION,
    travelFeedRate: DEFAULT_TRAVEL_FEED_RATE,
  }
): ToolpathGenerationResult {
  const ctx = createCutZContext(partBounds);
  const budget = { discarded: 0 };
  activePointBudget = budget;

  const enabledOps = operations.filter((op) => op.enabled);
  const segments: ToolpathSegment[] = [];
  const warnings: string[] = [];
  let prevLastPoint: ToolpathPoint | null = null;

  for (let i = 0; i < enabledOps.length; i++) {
    const op = enabledOps[i];
    const opWarnings: string[] = [];
    const points = generatePathForOperation(op, ctx, globals, opWarnings);
    warnings.push(...opWarnings);
    if (points.length === 0) continue;

    if (prevLastPoint) {
      const travelPoints = buildInterOperationTravel(prevLastPoint, points[0]);
      if (travelPoints.length >= 2) {
        segments.push({
          operationId: `${INTER_OPERATION_TRAVEL_PREFIX}${i}`,
          points: travelPoints,
          color: '#f59e0b',
        });
      }
    }

    segments.push({
      operationId: op.id,
      points,
      color: OPERATION_COLORS[op.type],
    });
    prevLastPoint = points[points.length - 1];
  }

  activePointBudget = null;

  if (budget.discarded > 0) {
    const totalPoints = segments.reduce((sum, seg) => sum + seg.points.length, 0);
    warnings.push(
      `Toolpath point limit reached (${MAX_TOOLPATH_POINTS.toLocaleString()} max). ` +
        `${budget.discarded.toLocaleString()} point${budget.discarded === 1 ? '' : 's'} discarded; ` +
        `${totalPoints.toLocaleString()} kept. Increase Toolpath Resolution or disable operations to reduce point count.`
    );
  }

  return { segments, warnings };
}

/** Keep visible operation segments plus travel links between adjacent visible ops. */
export function filterVisibleToolpathSegments(
  toolpaths: ToolpathSegment[],
  operations: Operation[]
): ToolpathSegment[] {
  const visibleIds = new Set(operations.filter((o) => o.visible).map((o) => o.id));
  const filtered: ToolpathSegment[] = [];

  for (let i = 0; i < toolpaths.length; i++) {
    const segment = toolpaths[i];
    if (visibleIds.has(segment.operationId)) {
      filtered.push(segment);
      continue;
    }
    if (!segment.operationId.startsWith(INTER_OPERATION_TRAVEL_PREFIX)) continue;

    const prev = toolpaths[i - 1];
    const next = toolpaths[i + 1];
    if (
      prev &&
      next &&
      visibleIds.has(prev.operationId) &&
      visibleIds.has(next.operationId)
    ) {
      filtered.push(segment);
    }
  }

  return filtered;
}

/** Visible toolpaths with origin-to-first-point approach for preview/simulation. */
export function buildVisiblePreviewToolpaths(
  toolpaths: ToolpathSegment[],
  operations: Operation[],
  toolOrigin: ToolOrigin,
  stockTopWorldZ: number,
  safeHeight: number
): ToolpathSegment[] {
  const visible = filterVisibleToolpathSegments(toolpaths, operations);
  return prependToolOriginApproach(
    visible,
    toolOrigin,
    safeHeightWorldZ({ worldTopZ: stockTopWorldZ }, safeHeight)
  );
}
