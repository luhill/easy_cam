import { memo, useMemo } from 'react';
import * as THREE from 'three';
import type { Operation, ToolpathSegment } from '../../types/operations';
import {
  colorForToolpathEdge,
  classifyToolpathMove,
  computeToolpathFeedRange,
  type ToolpathColorMode,
  type ToolpathTypeVisibility,
} from '../../lib/toolpathColors';

/** Trochoid samples classified as on-spur (debug overlay). */
export const SPUR_TOOLPATH_COLOR = '#22c55e';

/**
 * Viewer-only lift (mm) so face-depth cuts stay visible above the mesh.
 * Does not affect exported G-code / stored toolpath points.
 */
export const PREVIEW_TOOLPATH_Z_BIAS = 0.08;

interface ToolpathLinesProps {
  segments: ToolpathSegment[];
  colorMode?: ToolpathColorMode;
  operations?: Operation[];
  travelFeedRate?: number;
  typeVisibility?: ToolpathTypeVisibility;
}

const PathLine = memo(function PathLine({
  segment,
  colorMode,
  op,
  travelFeedRate,
  feedRange,
  operations,
  typeVisibility,
}: {
  segment: ToolpathSegment;
  colorMode: ToolpathColorMode;
  op: Operation | undefined;
  travelFeedRate: number;
  feedRange: { min: number; max: number };
  operations: Operation[];
  typeVisibility?: ToolpathTypeVisibility;
}) {
  const geometry = useMemo(() => {
    const positions: number[] = [];
    const colors: number[] = [];
    const scratch = new THREE.Color();
    const input = {
      segments: [segment],
      colorMode,
      operations,
      travelFeedRate,
      typeVisibility,
    };
    const zBias = PREVIEW_TOOLPATH_Z_BIAS;

    for (let i = 0; i < segment.points.length - 1; i++) {
      const a = segment.points[i];
      const b = segment.points[i + 1];
      const kind = classifyToolpathMove(a, b, op, travelFeedRate);
      if (typeVisibility && !typeVisibility[kind]) continue;

      positions.push(a.x, a.y, a.z + zBias, b.x, b.y, b.z + zBias);

      const color = colorForToolpathEdge(a, b, segment, op, input, feedRange, scratch);
      colors.push(color.r, color.g, color.b);
      colors.push(color.r, color.g, color.b);
    }

    if (positions.length === 0) return null;

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    return geo;
  }, [segment, colorMode, op, travelFeedRate, feedRange, operations, typeVisibility]);

  if (!geometry) return null;

  return (
    <lineSegments geometry={geometry} renderOrder={10}>
      <lineBasicMaterial vertexColors linewidth={2} depthWrite={false} />
    </lineSegments>
  );
});

export function ToolpathLines({
  segments,
  colorMode = 'type',
  operations = [],
  travelFeedRate = 2000,
  typeVisibility,
}: ToolpathLinesProps) {
  const opById = useMemo(() => new Map(operations.map((op) => [op.id, op])), [operations]);
  const feedRange = useMemo(
    () => computeToolpathFeedRange(segments, operations, travelFeedRate),
    [segments, operations, travelFeedRate]
  );

  return (
    <group>
      {segments.map((seg, index) => (
        <PathLine
          key={`${seg.operationId}-${index}`}
          segment={seg}
          colorMode={colorMode}
          op={opById.get(seg.operationId)}
          travelFeedRate={travelFeedRate}
          feedRange={feedRange}
          operations={operations}
          typeVisibility={typeVisibility}
        />
      ))}
    </group>
  );
}
