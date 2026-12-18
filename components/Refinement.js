import { useEffect, useState } from 'react';
import {
  drawGraph,
  drawVertexShape,
  drawGrid,
  drawGridHover,
  VERTEX_RADIUS,
  CANVAS_WIDTH,
  GRID_SIZE,
  snapToGrid,
  isPointOnSegment,
  doLineSegmentsIntersect,
} from './Shared';
import {
  validateOrthogonalGraph,
  traceFaces,
  traceFaceFromSeed,
  identifyOuterFace,
  computeTurns,
  castRayToSegments,
  findFrontIndex,
  projectRayOntoLine,
  addBoundingBoxToGraph,
  computeBoundingBoxSegments,
  linkPoints,
  splitSegmentAt,
  samePointish,
} from './RefinementGeometry';
import { stretchLayoutForExtension } from './OrthoConverse';

function refinementFailure(message, failureEdges = []) {
  const error = new Error(message);
  error.failureEdges = failureEdges.filter(Boolean);
  error.failureType = 'projection';
  return error;
}

const OPP = { N: 'S', S: 'N', E: 'W', W: 'E' };

function segmentDirection(a, b) {
  if (Math.abs(a.x - b.x) < 0.5) return b.y > a.y ? 'S' : 'N';
  return b.x > a.x ? 'E' : 'W';
}

function failureEdge(edge, role, segment, liveSegment) {
  return edge && segment ? { edge, role, segment, liveSegment } : null;
}

function buildFrontTraversal(corners, startIndex, frontIndex) {
  const traversal = [];
  let cumulative = 0;
  let index = startIndex;

  while (true) {
    const corner = corners[index];
    traversal.push({
      x: corner.x,
      y: corner.y,
      previous: corners[(index - 1 + corners.length) % corners.length],
      edge: corner.edgeRef || null,
      turn: corner.turn,
      cumulative,
      isStart: index === startIndex,
      isFront: index === frontIndex,
    });
    if (index === frontIndex) break;
    cumulative += corner.turn;
    index = (index + 1) % corners.length;
  }

  return traversal;
}

function getLiveCorner(corner, points) {
  const livePoint = points.get(corner.pointId);
  return { ...corner, x: livePoint.x, y: livePoint.y };
}

function getPointPositions(points) {
  return Object.fromEntries(Array.from(points, ([id, point]) => [id, { x: point.x, y: point.y }]));
}

function buildLiveTraversal(corners, startIndex, frontIndex, points) {
  const traversal = buildFrontTraversal(corners, startIndex, frontIndex);
  return traversal.map((item, offset) => {
    const index = (startIndex + offset) % corners.length;
    const live = getLiveCorner(corners[index], points);
    const previous = getLiveCorner(corners[(index - 1 + corners.length) % corners.length], points);
    return { ...item, x: live.x, y: live.y, previous };
  });
}

function getWallChain(points, fromId, toId, direction) {
  const chain = [fromId];
  let currentId = fromId;
  for (let steps = 0; steps <= points.size; steps++) {
    if (currentId === toId) return chain;
    currentId = points.get(currentId).neighbors[direction];
    if (!currentId) break;
    chain.push(currentId);
  }
  throw new Error('front(e) is no longer a connected wall');
}

function validatePointGraph(points) {
  const segments = [];
  let invalidDirection = false;
  const directionChecks = {
    N: (a, b) => Math.abs(a.x - b.x) <= 0.5 && b.y < a.y - 0.5,
    E: (a, b) => Math.abs(a.y - b.y) <= 0.5 && b.x > a.x + 0.5,
    S: (a, b) => Math.abs(a.x - b.x) <= 0.5 && b.y > a.y + 0.5,
    W: (a, b) => Math.abs(a.y - b.y) <= 0.5 && b.x < a.x - 0.5,
  };
  points.forEach((point) => {
    ['N', 'E', 'S', 'W'].forEach((direction) => {
      const neighborId = point.neighbors[direction];
      if (!neighborId) return;
      const neighbor = points.get(neighborId);
      if (!directionChecks[direction](point, neighbor)) {
        invalidDirection = true;
        return;
      }
      if (direction === 'E' || direction === 'S') segments.push({ a: point, b: neighbor });
    });
  });
  if (invalidDirection) return 'the shift would make an edge non-orthogonal';

  for (let i = 0; i < segments.length; i++) {
    const first = segments[i];
    if (Math.abs(first.a.x - first.b.x) > 0.5 && Math.abs(first.a.y - first.b.y) > 0.5) {
      return 'the shift would make an edge diagonal';
    }
    if (Math.abs(first.a.x - first.b.x) <= 0.5 && Math.abs(first.a.y - first.b.y) <= 0.5) {
      return 'the shift would collapse an edge';
    }
    for (let j = i + 1; j < segments.length; j++) {
      if (doLineSegmentsIntersect(first.a, first.b, segments[j].a, segments[j].b)) {
        return 'the shift would make edges cross or overlap';
      }
    }
  }

  for (const point of points.values()) {
    for (const segment of segments) {
      if (point.id === segment.a.id || point.id === segment.b.id) continue;
      if (isPointOnSegment(point, segment.a, segment.b, 0.5)) {
        return 'the shift would make an edge pass through an unrelated vertex';
      }
    }
  }

  const boundaryPoints = Array.from(points.values()).filter((point) => String(point.id).startsWith('bx_'));
  if (boundaryPoints.length === 4) {
    const minX = Math.min(...boundaryPoints.map((point) => point.x));
    const maxX = Math.max(...boundaryPoints.map((point) => point.x));
    const minY = Math.min(...boundaryPoints.map((point) => point.y));
    const maxY = Math.max(...boundaryPoints.map((point) => point.y));
    for (const point of points.values()) {
      if (String(point.id).startsWith('bx_')) continue;
      if (point.x < minX || point.x > maxX || point.y < minY || point.y > maxY) {
        return 'the shift would move the graph outside the outer boundary';
      }
    }
  }

  return null;
}

function repairFrontByMovingFarSide(points, corner, corners, cornerIndex, frontIndex, segA, segB, projected) {
  const horizontalFront = Math.abs(segA.y - segB.y) < 0.5;
  const coordinate = horizontalFront ? projected.x : projected.y;
  const aCoordinate = horizontalFront ? segA.x : segA.y;
  const bCoordinate = horizontalFront ? segB.x : segB.y;
  const frontDirection = Math.sign(bCoordinate - aCoordinate);
  if (!frontDirection || (coordinate - aCoordinate) * frontDirection <= 0.5) {
    throw new Error('project(e) is at or beyond the segA endpoint, and only segB may be moved');
  }

  const distanceFromFarEndpoint = (bCoordinate - coordinate) * frontDirection;
  if (distanceFromFarEndpoint >= GRID_SIZE - 0.5) return null;

  const targetCoordinate = coordinate + frontDirection * GRID_SIZE;
  const shiftAmount = targetCoordinate - bCoordinate;
  if (shiftAmount * frontDirection <= 0.5) {
    throw new Error('extending segB cannot place project(e) strictly inside front(e)');
  }

  const fixed = new Set();
  let index = cornerIndex;
  while (index !== frontIndex) {
    fixed.add(corners[index].pointId);
    index = (index + 1) % corners.length;
  }
  fixed.add(corner.pointId);
  fixed.add(segA.pointId);
  Array.from(points.keys()).filter((id) => String(id).startsWith('bx_')).forEach((id) => fixed.add(id));

  const perpendicularDirections = horizontalFront ? ['N', 'S'] : ['E', 'W'];
  const queue = [...fixed];
  while (queue.length > 0) {
    const point = points.get(queue.shift());
    perpendicularDirections.forEach((direction) => {
      const neighborId = point.neighbors[direction];
      if (neighborId && !fixed.has(neighborId)) {
        fixed.add(neighborId);
        queue.push(neighborId);
      }
    });
  }

  if (fixed.has(segB.pointId)) {
    throw new Error('segB is rigidly connected to the fixed face path');
  }

  const farSideCoordinate = horizontalFront ? segB.x : segB.y;
  const moving = new Set(Array.from(points.keys()).filter((id) => {
    if (fixed.has(id)) return false;
    if (id === segB.pointId) return true;
    const point = points.get(id);
    const coordinateOnShiftAxis = horizontalFront ? point.x : point.y;
    return (coordinateOnShiftAxis - farSideCoordinate) * Math.sign(shiftAmount) > 0.5;
  }));

  const movingQueue = [...moving];
  while (movingQueue.length > 0) {
    const point = points.get(movingQueue.shift());
    perpendicularDirections.forEach((direction) => {
      const neighborId = point.neighbors[direction];
      if (!neighborId || moving.has(neighborId)) return;
      if (fixed.has(neighborId)) {
        throw new Error('the segB-side shift is rigidly tied to the fixed face path');
      }
      moving.add(neighborId);
      movingQueue.push(neighborId);
    });
  }

  const movingIds = Array.from(moving);
  const previous = new Map(movingIds.map((id) => {
    const point = points.get(id);
    return [id, { x: point.x, y: point.y }];
  }));
  movingIds.forEach((id) => {
    const point = points.get(id);
    if (horizontalFront) point.x += shiftAmount;
    else point.y += shiftAmount;
  });

  const invalidReason = validatePointGraph(points);
  if (invalidReason) {
    previous.forEach((position, id) => Object.assign(points.get(id), position));
    throw new Error(invalidReason);
  }

  const movedSegB = points.get(segB.pointId);
  return {
    from: { x: segB.x, y: segB.y },
    to: { x: movedSegB.x, y: movedSegB.y },
    shiftAmount: Math.abs(shiftAmount),
    movedCount: movingIds.length,
    moves: movingIds.map((id) => ({
      id,
      from: { x: previous.get(id).x, y: previous.get(id).y },
      to: { x: points.get(id).x, y: points.get(id).y },
    })),
  };
}

function splitFrontAtProjection(points, wallChain, direction, projected, newId) {
  for (let i = 0; i < wallChain.length - 1; i++) {
    const from = points.get(wallChain[i]);
    const to = points.get(wallChain[i + 1]);
    if (samePointish(projected, from, 0.5)) return from.id;
    if (samePointish(projected, to, 0.5)) return to.id;
    if (isPointOnSegment(projected, from, to, 0.5)) {
      splitSegmentAt(points, from.id, direction, { id: newId, x: projected.x, y: projected.y, isDummy: true });
      return newId;
    }
  }
  throw new Error('project(e) does not lie on the repaired front(e) wall');
}

// RECTANGLE COLOURING:- Greedy (first-fit) 
const RECT_PALETTE = [
  { name: 'Blue', fill: '#3b82f6' },
  { name: 'Amber', fill: '#f59e0b' },
  { name: 'Green', fill: '#22c55e' },
  { name: 'Pink', fill: '#ec4899' },
  { name: 'Violet', fill: '#8b5cf6' },
  { name: 'Orange', fill: '#f97316' },
  { name: 'Teal', fill: '#14b8a6' },
  { name: 'Red', fill: '#ef4444' },
];

export function getRectangleColour(index) {
  if (index < RECT_PALETTE.length) return RECT_PALETTE[index];
  return { name: `Colour ${index + 1}`, fill: `hsl(${(index * 47) % 360}, 70%, 50%)` };
}

function faceRectangleInfo(points, fromId, dir) {
  let corners;
  try {
    corners = computeTurns(traceFaceFromSeed(points, fromId, dir));
  } catch (err) {
    return null;
  }
  if (corners.some((c) => c.turn === -1)) return null;
  const convex = corners.filter((c) => c.turn === 1);
  if (convex.length !== 4) return null;
  const ids = corners.map((c) => c.pointId);
  if (new Set(ids).size !== ids.length) return null;
  return { key: convex.map((c) => c.pointId).sort().join('|'), cornerIds: convex.map((c) => c.pointId) };
}

function rectBounds(points, cornerIds) {
  const xs = cornerIds.map((id) => points.get(id).x);
  const ys = cornerIds.map((id) => points.get(id).y);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

function rectsAreAdjacent(a, b, eps = 0.5) {
  const overlapX = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const overlapY = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  const touchX = Math.abs(a.x1 - b.x0) < eps || Math.abs(b.x1 - a.x0) < eps;
  const touchY = Math.abs(a.y1 - b.y0) < eps || Math.abs(b.y1 - a.y0) < eps;
  return (touchX && overlapY > eps) || (touchY && overlapX > eps);
}

// Algorithm

export function runRefinement(vertices, edges) {
  const validation = validateOrthogonalGraph(vertices, edges);
  if (!validation.valid) {
    throw new Error(validation.message);
  }
  const points = validation.points; 
  const originalPositions = new Map(Array.from(points, ([id, p]) => [id, { x: p.x, y: p.y }]));

  const mapSegmentToOriginal = (start, end) => {
    const live = { start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y } };
    const dir = segmentDirection(start, end);
    let from = start.pointId;
    let to = end.pointId;
    for (let guard = 0; !originalPositions.has(from); guard++) {
      from = points.get(from) && points.get(from).neighbors[OPP[dir]];
      if (!from || guard > points.size) return { original: null, live };
    }
    for (let guard = 0; !originalPositions.has(to); guard++) {
      to = points.get(to) && points.get(to).neighbors[dir];
      if (!to || guard > points.size) return { original: null, live };
    }
    return { original: { start: originalPositions.get(from), end: originalPositions.get(to) }, live };
  };

  let rawFaces;
  try {
    rawFaces = traceFaces(points);
  } catch (err) {
    throw new Error('Could not trace faces: ' + err.message);
  }

  const outerIdx = identifyOuterFace(rawFaces);
  const faceOrder = rawFaces.map((_, i) => i).filter((i) => i !== outerIdx).concat([outerIdx]);

  let boxSeed = null;
  let boundingBoxPreview = [];

  const history = [];
  const dummyVertices = [];
  const extendEdges = [];
  let shouldFitCanvas = false;
  let dummyCounter = 0;
  const knownDummyIds = new Set();

  const rectangles = [];
  const rectangleKeys = new Set();

  const registerRectangleFromSeed = (fromId, dir) => {
    const info = faceRectangleInfo(points, fromId, dir);
    if (!info || rectangleKeys.has(info.key)) return null;
    const bounds = rectBounds(points, info.cornerIds);
    const neighbours = rectangles.filter((other) => rectsAreAdjacent(bounds, rectBounds(points, other.cornerIds)));
    const used = new Set(neighbours.map((n) => n.colourIndex));
    let colourIndex = 0;
    while (used.has(colourIndex)) colourIndex++;
    const rect = {
      id: rectangles.length + 1,
      key: info.key,
      cornerIds: info.cornerIds,
      colourIndex,
      neighbourIds: neighbours.map((n) => n.id),
    };
    rectangles.push(rect);
    rectangleKeys.add(info.key);
    return rect;
  };

  const detectRectanglesAroundEdge = (aId, bId) => {
    const dir = segmentDirection(points.get(aId), points.get(bId));
    // The face traversed by the path (walked back from the projected point to e') is named first;
    // the face on the other side of the new extend edge is checked afterwards.
    return [registerRectangleFromSeed(bId, OPP[dir]), registerRectangleFromSeed(aId, dir)].filter(Boolean);
  };

  const buildRectangleSnapshots = () =>
    rectangles.map((r) => ({
      id: r.id,
      colourIndex: r.colourIndex,
      corners: r.cornerIds.map((id) => ({ x: points.get(id).x, y: points.get(id).y })),
    }));

  const describeFormed = (formed) =>
    formed
      .map((r) => {
        const colour = getRectangleColour(r.colourIndex).name;
        const why = r.neighbourIds.length === 0
          ? 'no coloured neighbours yet, so it takes the first colour'
          : `lowest colour not used by neighbour${r.neighbourIds.length > 1 ? 's' : ''} ${r.neighbourIds.map((id) => `R${id}`).join(', ')}`;
        return `R${r.id} → ${colour} (${why})`;
      })
      .join('; ');

  const recordFormedRectangles = (formed, extra = {}, prefix = '') => {
    if (formed.length === 0) return;
    history.push(
      snapshot({
        ...extra,
        newRectangleIds: formed.map((r) => r.id),
        message: `${prefix}${formed.length > 1 ? 'Rectangles' : 'Rectangle'} formed and shaded — ${describeFormed(formed)}.`,
      })
    );
  };

  const registerDummy = (id, x, y, kind) => {
    if (knownDummyIds.has(id)) return;
    knownDummyIds.add(id);
    dummyVertices.push({ id, x, y, kind, label: `d${dummyVertices.length + 1}` });
  };

  const getOriginalPoints = () =>
    Array.from(points.values()).filter((point) => !String(point.id).startsWith('bx_'));
  const refreshBoxPreview = () => {
    boundingBoxPreview = computeBoundingBoxSegments(getOriginalPoints(), []).segments;
  };

  const snapshot = (extra = {}) => {
    const state = {
      dummyVertices: [...dummyVertices],
      extendEdges: [...extendEdges],
      borderEdges: [],
      activeFaceIndex: null,
      activeCorner: null,
      highlightEdge: null,
      traversal: [],
      failureEdges: [],
      rayPreview: null,
      frontRepairEdge: null,
      fitCanvas: shouldFitCanvas,
      pointPositions: getPointPositions(points),
      boundingBoxSegments: boundingBoxPreview,
      showBoundingBox: false,
      rectangles: buildRectangleSnapshots(),
      newRectangleIds: [],
      message: '',
      ...extra,
    };
    state.dummyVertices = state.dummyVertices.map((dummy) => ({
      ...dummy,
      ...(state.pointPositions[dummy.id] || {}),
    }));
    state.extendEdges = state.extendEdges.map((edge) => ({
      from: state.pointPositions[edge.fromId] || edge.from,
      to: state.pointPositions[edge.toId] || edge.to,
    }));
    return state;
  };

  history.push(
    snapshot({
      message: `Starting rectangular refinement. Found ${faceOrder.length} face(s): ${faceOrder.length - 1} inner + 1 outer. Each inner face is walked counterclockwise and the outer face is walked clockwise; for every reflex corner (turn(e) = -1), front(e) is found by summing turn(e) values until they total 1 — then extend(e) is spliced in straight ahead, if the geometry actually lines up.`,
    })
  );

  try {
  faceOrder.forEach((faceIdx, orderPos) => {
    const isOuter = faceIdx === outerIdx;
    const faceLabel = isOuter ? 'outer face f0' : `inner face f${orderPos + 1}`;
    const seed = rawFaces[faceIdx];

    const initialDummyCount = dummyVertices.length;
    const initialExtendCount = extendEdges.length;

    if (isOuter) refreshBoxPreview();

    const originalCorners = computeTurns(traceFaceFromSeed(points, seed.seedFromId, seed.seedDir));
    const n = originalCorners.length;

    history.push(
      snapshot({
        activeFaceIndex: faceIdx,
        showBoundingBox: isOuter,
        message: `Now refining ${faceLabel} — labeling turn(e) for each of its ${n} boundary edge(s).` +
          (isOuter ? ' (Outer face: turn(e) sums to -4 here, so front(e) is undefined for some edges — those fall back to the dashed bounding rectangle.)' : ''),
      })
    );

    // Walk the boundary and label turn(e) for each edge, so we know which edges are reflex.
    originalCorners.forEach((corner) => {
      if (corner.isDummy) registerDummy(corner.pointId, corner.x, corner.y, 'bend');
      const turnText =
        corner.turn === 1
          ? 'a left turn — corner(e) is convex, nothing to do.'
          : corner.turn === -1
          ? 'a right turn — corner(e) is reflex; front(e) will be computed for it.'
          : 'aligned — e and next(e) are collinear, nothing to do.';
      history.push(
        snapshot({
          activeFaceIndex: faceIdx,
          showBoundingBox: isOuter,
          activeCorner: { x: corner.x, y: corner.y },
          highlightEdge: corner.edgeRef || null,
          dummyVertices: [...dummyVertices],
          message: `Edge arriving at (${Math.round(corner.x)}, ${Math.round(corner.y)}): turn(e) = ${corner.turn} — ${turnText}`,
        })
      );
    });

    // For every reflex edge e, find front(e)
    const frontTasks = [];
    const boxFallbacks = [];

    for (let i = 0; i < n; i++) {
      const corner = originalCorners[i];
      if (corner.turn !== -1) continue;

      const frontIdx = findFrontIndex(originalCorners, i);

      if (frontIdx === null) {
        if (!isOuter) {
          throw refinementFailure(
            `Refinement is not possible for this graph: front(e) is undefined for the reflex corner at (${Math.round(corner.x)}, ${Math.round(corner.y)}) — the turn(e) values never sum to 1 while walking this face.`,
            [corner.edgeRef]
          );
        }
        boxFallbacks.push({ corner });
        continue;
      }

      frontTasks.push({ cornerIndex: i, frontIdx });
    }

    for (const { cornerIndex, frontIdx } of frontTasks) {
      let corner = getLiveCorner(originalCorners[cornerIndex], points);
      let segA = getLiveCorner(originalCorners[(frontIdx - 1 + n) % n], points);
      let segB = getLiveCorner(originalCorners[frontIdx % n], points);
      const traversal = buildLiveTraversal(originalCorners, cornerIndex, frontIdx, points);
      const getFailureEdges = () => {
        const source = mapSegmentToOriginal(
          getLiveCorner(originalCorners[(cornerIndex - 1 + n) % n], points),
          corner
        );
        const front = mapSegmentToOriginal(segA, segB);
        return [
          failureEdge(corner.edgeRef, 'source', source.original || source.live, source.live),
          failureEdge(segB.edgeRef, 'front', front.original || front.live, front.live),
        ].map((edge, idx) => (edge && { ...edge, fellBackToLive: !(idx === 0 ? source.original : front.original) }));
      };

      history.push(snapshot({
        activeFaceIndex: faceIdx,
        showBoundingBox: isOuter,
        activeCorner: { x: corner.x, y: corner.y },
        traversal,
        message: `Finding front(e) for the reflex corner at (${Math.round(corner.x)}, ${Math.round(corner.y)}): the highlighted path reaches the wall ending at (${Math.round(segB.x)}, ${Math.round(segB.y)}).`,
      }));

      let projected = projectRayOntoLine(corner, corner.arrivingDir, segA, segB);

      const horizontalFront = Math.abs(segA.y - segB.y) < 0.5;
      const segACoordinate = horizontalFront ? segA.x : segA.y;
      const segBCoordinate = horizontalFront ? segB.x : segB.y;
      const frontDirection = Math.sign(segBCoordinate - segACoordinate);
      const projectionCoordinate = projected ? (horizontalFront ? projected.x : projected.y) : null;
      const distanceFromSegA = projected ? (projectionCoordinate - segACoordinate) * frontDirection : -Infinity;
      const distanceFromSegB = projected ? (segBCoordinate - projectionCoordinate) * frontDirection : -Infinity;

      // Step 1: the normal graph (taken before anything is moved)
      const preShiftState = snapshot({
        activeFaceIndex: faceIdx,
        showBoundingBox: isOuter,
        activeCorner: { x: corner.x, y: corner.y },
        traversal: buildLiveTraversal(originalCorners, cornerIndex, frontIdx, points),
      });

      // Fallback when the local "move the far side" shift cannot work (see OrthoConverse.js):
      // re-space the whole drawing — shape unchanged, no segment shortened — so that e' can reach front(e).
      const attemptStretchRelayout = () => {
        try {
          const wallDir = segB.arrivingDir;
          const chain = getWallChain(points, segA.pointId, segB.pointId, wallDir);
          const layout = stretchLayoutForExtension(points, {
            cornerId: corner.pointId,
            rayDir: corner.arrivingDir,
            wallChain: chain,
            wallDir,
            target: horizontalFront ? corner.x : corner.y,
          });
          if (!layout) return null;
          const moves = [];
          layout.positions.forEach((pos, id) => {
            const p = points.get(id);
            if (Math.abs(p.x - pos.x) > 0.5 || Math.abs(p.y - pos.y) > 0.5) {
              moves.push({ id, from: { x: p.x, y: p.y }, to: { x: pos.x, y: pos.y } });
            }
          });
          if (moves.length === 0) return null;
          moves.forEach((m) => { const p = points.get(m.id); p.x = m.to.x; p.y = m.to.y; });
          if (validatePointGraph(points)) {
            moves.forEach((m) => { const p = points.get(m.id); p.x = m.from.x; p.y = m.from.y; });
            return null;
          }
          const movedSegB = points.get(segB.pointId);
          return {
            from: { x: segB.x, y: segB.y },
            to: { x: movedSegB.x, y: movedSegB.y },
            shiftAmount: Math.max(...moves.map((m) => Math.max(Math.abs(m.to.x - m.from.x), Math.abs(m.to.y - m.from.y)))),
            movedCount: moves.length,
            moves,
            relayout: true,
            wall: layout.wall,
          };
        } catch (err) {
          return null;
        }
      };

      let repair = null;
      if (!projected || distanceFromSegA <= 0.5) {
        repair = attemptStretchRelayout();
        if (!repair) {
          throw refinementFailure(
            !projected
              ? `Refinement is not possible for this graph: no forward orthogonal line from e' reaches front(e).`
              : `Refinement is not possible for this graph: project(e) is at or beyond segA, and only segB can be extended.`,
            getFailureEdges()
          );
        }
      } else if (distanceFromSegB < GRID_SIZE - 0.5) {
        try {
          repair = repairFrontByMovingFarSide(
            points,
            corner,
            originalCorners,
            cornerIndex,
            frontIdx,
            segA,
            segB,
            projected
          );
        } catch (err) {
          repair = attemptStretchRelayout();
          if (!repair) {
            throw refinementFailure(
              `Refinement is not possible for this graph: front(e) could not be extended safely while traversing ${faceLabel} (${err.message}).`,
              getFailureEdges()
            );
          }
        }
      }

      if (repair) {
        shouldFitCanvas = true;
        if (isOuter) refreshBoxPreview();
        const gridUnits = Math.round((repair.shiftAmount / GRID_SIZE) * 100) / 100;
        // Step 3: the graph after the shift
        const postShiftState = snapshot({
          activeFaceIndex: faceIdx,
          showBoundingBox: isOuter,
          activeCorner: { x: corner.x, y: corner.y },
          traversal: buildLiveTraversal(originalCorners, cornerIndex, frontIdx, points),
          frontRepairEdge: repair,
          message: repair.relayout
            ? `The graph was re-spaced (segments only get longer, the shape is unchanged) so that e' can reach front(e): ${repair.movedCount} point(s) moved, by up to ${gridUnits} grid units.`
            : `Extended front(e) by ${Math.round(repair.shiftAmount)} px (${repair.shiftAmount / 40} grid units) and shifted ${repair.movedCount} far-side point(s) by the same amount.`,
        });
        // Step 2: the OLD graph with the NEW graph overlaid on it
        history.push({
          ...preShiftState,
          fitCanvas: true,
          shiftOverlay: {
            pointPositions: postShiftState.pointPositions,
            dummyVertices: postShiftState.dummyVertices,
            extendEdges: postShiftState.extendEdges,
            boundingBoxSegments: isOuter ? postShiftState.boundingBoxSegments : [],
            rectangles: postShiftState.rectangles,
            moves: repair.moves,
          },
          message: repair.relayout
            ? `Re-spacing preview: the purple overlay is the graph after it is stretched so that e' can reach front(e). The ${repair.movedCount} moved point(s) are shown in purple; the shape of the graph does not change.`
            : `Shift preview: the purple overlay is the graph after front(e) is extended by ${Math.round(repair.shiftAmount)} px (${repair.shiftAmount / 40} grid units). The ${repair.movedCount} far-side point(s) move with it.`,
        });
        // After a whole-drawing re-spacing there is no separate "after" step: the next step already shows the new layout.
        if (!repair.relayout) history.push(postShiftState);
      }

      corner = getLiveCorner(originalCorners[cornerIndex], points);
      if (repair && repair.wall) {
        // the re-spacing forced the extension onto one specific arc of the wall (see OrthoConverse.js)
        const pa = points.get(repair.wall.a);
        const pb = points.get(repair.wall.b);
        segA = { ...segA, pointId: pa.id, x: pa.x, y: pa.y };
        segB = { ...segB, pointId: pb.id, x: pb.x, y: pb.y, arrivingDir: repair.wall.dir };
      } else {
        segA = getLiveCorner(originalCorners[(frontIdx - 1 + n) % n], points);
        segB = getLiveCorner(originalCorners[frontIdx % n], points);
      }
      projected = projectRayOntoLine(corner, corner.arrivingDir, segA, segB);
      const wallDirection = segB.arrivingDir;
      const wallChain = getWallChain(points, segA.pointId, segB.pointId, wallDirection);
      const wallStartCoordinate = horizontalFront ? segA.x : segA.y;
      const wallEndCoordinate = horizontalFront ? segB.x : segB.y;
      const liveProjectionCoordinate = horizontalFront ? projected && projected.x : projected && projected.y;
      const distanceFromLiveStart = (liveProjectionCoordinate - wallStartCoordinate) * frontDirection;
      const distanceFromLiveEnd = (wallEndCoordinate - liveProjectionCoordinate) * frontDirection;

      if (!projected || distanceFromLiveStart <= 0.5 || distanceFromLiveEnd < GRID_SIZE - 0.5) {
        throw refinementFailure(
          `Refinement is not possible for this graph: project(e) does not land strictly inside front(e) with the required 40 px segB clearance while traversing ${faceLabel}.`,
          getFailureEdges()
        );
      }

      history.push(snapshot({
        activeFaceIndex: faceIdx,
        showBoundingBox: isOuter,
        activeCorner: { x: corner.x, y: corner.y },
        traversal: buildLiveTraversal(originalCorners, cornerIndex, frontIdx, points),
        rayPreview: { from: { x: corner.x, y: corner.y }, to: projected },
        message: `Extending e' from (${Math.round(corner.x)}, ${Math.round(corner.y)}) to project(e) at (${Math.round(projected.x)}, ${Math.round(projected.y)}) on front(e).`,
      }));

      let targetId;
      try {
        targetId = splitFrontAtProjection(points, wallChain, wallDirection, projected, `ps${dummyCounter++}`);
        if (String(targetId).startsWith('ps')) registerDummy(targetId, projected.x, projected.y, 'projected');
        linkPoints(points, corner.pointId, targetId, { isExtend: true });
        const invalidReason = validatePointGraph(points);
        if (invalidReason) throw new Error(invalidReason);
      } catch (err) {
        throw refinementFailure(
          `Refinement is not possible for this graph: extend(e) could not be added safely while traversing ${faceLabel}.`,
          getFailureEdges()
        );
      }

      extendEdges.push({ fromId: corner.pointId, toId: targetId });
      history.push(snapshot({
        activeFaceIndex: faceIdx,
        showBoundingBox: isOuter,
        traversal: buildLiveTraversal(originalCorners, cornerIndex, frontIdx, points),
        dummyVertices: [...dummyVertices],
        extendEdges: [...extendEdges],
        message: `Added extend(e) to project(e) at (${Math.round(projected.x)}, ${Math.round(projected.y)}).`,
      }));
      recordFormedRectangles(detectRectanglesAroundEdge(corner.pointId, targetId), {
        activeFaceIndex: faceIdx,
        showBoundingBox: isOuter,
        dummyVertices: [...dummyVertices],
        extendEdges: [...extendEdges],
      });
    }

    // Outer face: all front(e) shifts are finished, so build the box from the FINAL coordinates.
    if (isOuter) {
      const { corners: boxCornerCoords, segments } = computeBoundingBoxSegments(getOriginalPoints(), []);
      boundingBoxPreview = segments;
      boxSeed = boxCornerCoords ? addBoundingBoxToGraph(points, boxCornerCoords) : null;
      if (boxSeed) {
        ['bx_tl', 'bx_tr', 'bx_br', 'bx_bl'].forEach((id) => {
          const p = points.get(id);
          registerDummy(id, p.x, p.y, 'boundary');
        });
        history.push(snapshot({
          activeFaceIndex: faceIdx,
          showBoundingBox: true,
          message: 'All front(e) extensions are done. Creating the surrounding rectangle from the final coordinates; edges with no front(e) will be projected onto it.',
        }));
      }
    }

    // The outer-face fallback
    if (boxFallbacks.length) {
      if (!boxSeed) {
        throw new Error('Refinement is not possible for this graph: the outer face has edges with no front(e), but no bounding rectangle is available to fall back to.');
      }
      let boxCorners = traceFaceFromSeed(points, boxSeed.seedFromId, boxSeed.seedDir);

      boxFallbacks.forEach(({ corner }) => {
        const liveCorner = getLiveCorner(corner, points);
        const hit = castRayToSegments(liveCorner, liveCorner.arrivingDir, boxCorners);
        if (!hit) {
          throw refinementFailure(
            `Refinement is not possible for this graph: the reflex corner at (${Math.round(liveCorner.x)}, ${Math.round(liveCorner.y)}) cannot reach the bounding rectangle in a straight line.`,
            [corner.edgeRef]
          );
        }

        history.push(
          snapshot({
            activeFaceIndex: faceIdx,
            showBoundingBox: isOuter,
            activeCorner: { x: liveCorner.x, y: liveCorner.y },
            rayPreview: { from: { x: liveCorner.x, y: liveCorner.y }, to: { x: hit.x, y: hit.y } },
            message: `Total sum = -4, so no front(e) available; Hence extending straight in ${liveCorner.arrivingDir} direction from (${Math.round(liveCorner.x)}, ${Math.round(liveCorner.y)}) onto the bounding rectangle at (${Math.round(hit.x)}, ${Math.round(hit.y)}).`,
          })
        );

        const endA = boxCorners[hit.segIndex];
        const endB = boxCorners[(hit.segIndex + 1) % boxCorners.length];
        let targetId;
        if (samePointish(endA, hit, 1)) {
          targetId = endA.pointId;
        } else if (samePointish(endB, hit, 1)) {
          targetId = endB.pointId;
        } else {
          targetId = `pb${dummyCounter++}`;
          const dir = endB.arrivingDir;
          splitSegmentAt(points, endA.pointId, dir, { id: targetId, x: hit.x, y: hit.y, isDummy: true });
          registerDummy(targetId, hit.x, hit.y, 'projected');
          boxCorners.splice(hit.segIndex + 1, 0, {
            pointId: targetId, x: hit.x, y: hit.y, isDummy: true, arrivingDir: dir,
          });
        }

        try {
          linkPoints(points, liveCorner.pointId, targetId, { isExtend: true });
        } catch (err) {
          throw refinementFailure(
            `Refinement is not possible for this graph: could not connect extend(e) from (${Math.round(liveCorner.x)}, ${Math.round(liveCorner.y)}) to the bounding rectangle while traversing ${faceLabel}.`,
            [corner.edgeRef]
          );
        }
        extendEdges.push({ fromId: liveCorner.pointId, toId: targetId });

        history.push(
          snapshot({
            activeFaceIndex: faceIdx,
            showBoundingBox: isOuter,
            dummyVertices: [...dummyVertices],
            extendEdges: [...extendEdges],
            message: `Added extend(e) to (${Math.round(hit.x)}, ${Math.round(hit.y)}) on the bounding rectangle.`,
          })
        );
        recordFormedRectangles(detectRectanglesAroundEdge(liveCorner.pointId, targetId), {
          activeFaceIndex: faceIdx,
          showBoundingBox: isOuter,
          dummyVertices: [...dummyVertices],
          extendEdges: [...extendEdges],
        });
      });
    }

    if (!isOuter) {
      const alreadyRect = registerRectangleFromSeed(seed.seedFromId, seed.seedDir);
      recordFormedRectangles(alreadyRect ? [alreadyRect] : [], {
        activeFaceIndex: faceIdx,
        dummyVertices: [...dummyVertices],
        extendEdges: [...extendEdges],
      }, `${faceLabel} needed no extension — it is already a rectangle. `);
    }

    const addedDummies = dummyVertices.length - initialDummyCount;
    const addedExtends = extendEdges.length - initialExtendCount;

    history.push(
      snapshot({
        activeFaceIndex: faceIdx,
        showBoundingBox: isOuter,
        dummyVertices: [...dummyVertices],
        extendEdges: [...extendEdges],
        message: `Finished refining ${faceLabel} — ${addedDummies} vertices added and ${addedExtends} edge(s) extended.`,
      })
    );
  });

  } catch (err) {
    if (err.failureType === 'projection') {
      const edgesWithSegments = (err.failureEdges || []).filter((e) => e && e.segment);
      if (edgesWithSegments.some((e) => e.fellBackToLive)) {
        err.failureEdges = edgesWithSegments.map((e) => ({ ...e, segment: e.liveSegment }));
        err.failureState = snapshot({ failureEdges: err.failureEdges, showBoundingBox: false, message: err.message });
      }
    }
    throw err;
  }

  try {
    const stragglers = [];
    traceFaces(points).forEach((f) => {
      const r = registerRectangleFromSeed(f.seedFromId, f.seedDir);
      if (r) stragglers.push(r);
    });
    recordFormedRectangles(stragglers, {
      dummyVertices: [...dummyVertices],
      extendEdges: [...extendEdges],
    });
  } catch (err) {
  }

  let borderEdges = [];
  if (boxSeed) {
    const finalBoxCorners = traceFaceFromSeed(points, boxSeed.seedFromId, boxSeed.seedDir);
    let prev = points.get(boxSeed.seedFromId);
    finalBoxCorners.forEach((c) => {
      borderEdges.push({ from: { x: prev.x, y: prev.y }, to: { x: c.x, y: c.y } });
      prev = c;
    });
  }

  history.push(
    snapshot({
      dummyVertices: [...dummyVertices],
      extendEdges: [...extendEdges],
      borderEdges,
      showBoundingBox: false,
      message: `Refinement complete — ${dummyVertices.length} vertices added and ${extendEdges.length} edge(s) extended. Now every face is a rectangle — ${rectangles.length} rectangle(s) shaded using ${new Set(rectangles.map((r) => r.colourIndex)).size} colour(s).`,
    })
  );

  return { history, faces: rawFaces.map((f) => f.corners), outerFaceIndex: outerIdx };
}

// New Graph Copy Back logic
export function flattenRefinedGraph(vertices, edges, state) {
  const positions = state.pointPositions || {};
  const newVertices = vertices.map((v) => ({ ...v, ...(positions[String(v.id)] || {}) }));
  const dummyIdToVertexId = {};
  let nextId = Math.max(0, ...vertices.map((v) => v.id)) + 1;

  state.dummyVertices.forEach((d) => {
    const id = nextId++;
    dummyIdToVertexId[d.id] = id;
    newVertices.push({ id, x: d.x, y: d.y });
  });

  const findVertexIdAt = (pt) => {
    const dv = state.dummyVertices.find((d) => Math.abs(d.x - pt.x) < 0.5 && Math.abs(d.y - pt.y) < 0.5);
    if (dv) return dummyIdToVertexId[dv.id];
    const rv = newVertices.find((v) => Math.abs(v.x - pt.x) < 0.5 && Math.abs(v.y - pt.y) < 0.5);
    return rv ? rv.id : null;
  };

  const dummiesOnOpenSegment = (p1, p2) => {
    const hits = state.dummyVertices.filter((d) => {
      if (Math.abs(d.x - p1.x) < 0.5 && Math.abs(d.y - p1.y) < 0.5) return false;
      if (Math.abs(d.x - p2.x) < 0.5 && Math.abs(d.y - p2.y) < 0.5) return false;
      return isPointOnSegment(d, p1, p2, 0.75);
    });
    hits.sort((a, b) => Math.hypot(a.x - p1.x, a.y - p1.y) - Math.hypot(b.x - p1.x, b.y - p1.y));
    return hits;
  };

  const newEdges = [];
  const emitChain = (p1, p2, weight) => {
    const full = [p1, ...dummiesOnOpenSegment(p1, p2), p2];
    for (let i = 0; i < full.length - 1; i++) {
      const a = findVertexIdAt(full[i]);
      const b = findVertexIdAt(full[i + 1]);
      if (a != null && b != null) newEdges.push({ source: a, target: b, weight });
    }
  };

  edges.forEach((edge, edgeIdx) => {
    const src = newVertices.find((v) => v.id === edge.source);
    const tgt = newVertices.find((v) => v.id === edge.target);
    if (!src || !tgt) return;
    const shiftedBends = (edge.bends || []).map((bend, bendIdx) => ({
      ...bend,
      ...(positions[`d${edgeIdx}_${bendIdx}`] || {}),
    }));
    const coordChain = [src, ...shiftedBends, tgt];
    for (let i = 0; i < coordChain.length - 1; i++) {
      emitChain(coordChain[i], coordChain[i + 1], edge.weight);
    }
  });

  (state.extendEdges || []).forEach((e) => {
    const a = findVertexIdAt(e.from);
    const b = findVertexIdAt(e.to);
    if (a != null && b != null) newEdges.push({ source: a, target: b, weight: 1 });
  });

  (state.borderEdges || []).forEach((e) => {
    const a = findVertexIdAt(e.from);
    const b = findVertexIdAt(e.to);
    if (a != null && b != null) newEdges.push({ source: a, target: b, weight: 1 });
  });

  return { vertices: newVertices, edges: newEdges };
}

// RENDERING

function drawFormedRectangles(ctx, state) {
  const newIds = state.newRectangleIds || [];
  (state.rectangles || []).forEach((rect) => {
    const colour = getRectangleColour(rect.colourIndex);
    const trace = () => {
      ctx.beginPath();
      rect.corners.forEach((c, i) => (i === 0 ? ctx.moveTo(c.x, c.y) : ctx.lineTo(c.x, c.y)));
      ctx.closePath();
    };
    ctx.save();
    trace();
    ctx.globalAlpha = 0.4;
    ctx.fillStyle = colour.fill;
    ctx.fill();
    ctx.restore();
    if (newIds.includes(rect.id)) {
      ctx.save();
      trace();
      ctx.setLineDash([8, 5]);
      ctx.strokeStyle = colour.fill;
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.restore();
    }
  });
}

export function drawPaintedRectangleFills(ctx, rectangles) {
  drawFormedRectangles(ctx, { rectangles, newRectangleIds: [] });
}

export function drawPaintedRectangleLabels(ctx, rectangles, vertices = []) {
  drawRectangleLabels(ctx, { rectangles }, vertices.map((v) => ({ x: v.x, y: v.y, r: VERTEX_RADIUS })));
}

// Puts each "R#" label at its rectangle's centre; if that spot would overlap a vertex / dummy
// name (or an earlier rectangle label), it slides to the nearest free spot inside the rectangle.
function drawRectangleLabels(ctx, state, extraObstacles = []) {
  ctx.save();
  ctx.font = 'bold 13px "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#0f172a';

  const circles = [
    ...extraObstacles,
    ...(state.dummyVertices || []).map((d) => ({ x: d.x, y: d.y, r: DUMMY_RADIUS })),
  ];
  const placedBoxes = [];
  const PAD = 3;
  const STEP = 6;

  // Overlap depth between a label box centred at (x, y) and everything already on the canvas.
  const collision = (x, y, halfW, halfH) => {
    let total = 0;
    circles.forEach((c) => {
      const nx = Math.max(x - halfW, Math.min(c.x, x + halfW));
      const ny = Math.max(y - halfH, Math.min(c.y, y + halfH));
      const dist = Math.hypot(c.x - nx, c.y - ny);
      if (dist < c.r + PAD) total += c.r + PAD - dist;
    });
    placedBoxes.forEach((b) => {
      const ox = Math.min(x + halfW, b.x + b.hw) - Math.max(x - halfW, b.x - b.hw);
      const oy = Math.min(y + halfH, b.y + b.hh) - Math.max(y - halfH, b.y - b.hh);
      if (ox > -PAD && oy > -PAD) total += Math.min(ox + PAD, oy + PAD);
    });
    return total;
  };

  (state.rectangles || []).forEach((rect) => {
    const xs = rect.corners.map((c) => c.x);
    const ys = rect.corners.map((c) => c.y);
    const x0 = Math.min(...xs);
    const x1 = Math.max(...xs);
    const y0 = Math.min(...ys);
    const y1 = Math.max(...ys);
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const text = `R${rect.id}`;
    const halfW = ctx.measureText(text).width / 2 + 2;
    const halfH = 8;

    let best = { x: cx, y: cy, score: collision(cx, cy, halfW, halfH) };
    if (best.score > 0) {
      // Candidate spots on a grid inside the rectangle, nearest to the centre first.
      const candidates = [];
      for (let x = x0 + halfW + 2; x <= x1 - halfW - 2; x += STEP) {
        for (let y = y0 + halfH + 2; y <= y1 - halfH - 2; y += STEP) {
          candidates.push({ x, y, d: Math.hypot(x - cx, y - cy) });
        }
      }
      candidates.sort((a, b) => a.d - b.d);
      for (const cand of candidates) {
        const score = collision(cand.x, cand.y, halfW, halfH);
        if (score === 0) { best = { x: cand.x, y: cand.y, score: 0 }; break; }
        if (score < best.score) best = { x: cand.x, y: cand.y, score };
      }
    }

    ctx.fillText(text, best.x, best.y);
    placedBoxes.push({ x: best.x, y: best.y, hw: halfW, hh: halfH });
  });
  ctx.restore();
}

const SHIFT_COLOUR = '#a855f7';
const samePos = (a, b) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5;

function buildShiftOverlay(state, vertices, edges, renderVertices, renderEdges) {
  const overlay = state.shiftOverlay;
  const pos = overlay.pointPositions || {};
  const afterVertices = vertices.map((v) => ({ ...v, ...(pos[String(v.id)] || {}) }));

  const lines = [];
  edges.forEach((edge, edgeIdx) => {
    const beforeSource = renderVertices.find((v) => v.id === edge.source);
    const beforeTarget = renderVertices.find((v) => v.id === edge.target);
    const afterSource = afterVertices.find((v) => v.id === edge.source);
    const afterTarget = afterVertices.find((v) => v.id === edge.target);
    if (!beforeSource || !beforeTarget || !afterSource || !afterTarget) return;
    const beforeChain = [beforeSource, ...(renderEdges[edgeIdx].bends || []), beforeTarget];
    const afterChain = [
      afterSource,
      ...(edge.bends || []).map((bend, bendIdx) => ({ ...bend, ...(pos[`d${edgeIdx}_${bendIdx}`] || {}) })),
      afterTarget,
    ];
    for (let i = 0; i < afterChain.length - 1; i++) {
      const unchanged = samePos(beforeChain[i], afterChain[i]) && samePos(beforeChain[i + 1], afterChain[i + 1]);
      if (!unchanged) lines.push({ a: afterChain[i], b: afterChain[i + 1] });
    }
  });

  (overlay.extendEdges || []).forEach((edge, i) => {
    const before = (state.extendEdges || [])[i];
    if (!before || !samePos(before.from, edge.from) || !samePos(before.to, edge.to)) lines.push({ a: edge.from, b: edge.to });
  });

  if (state.showBoundingBox) {
    (overlay.boundingBoxSegments || []).forEach((seg, i) => {
      const before = (state.boundingBoxSegments || [])[i];
      if (!before || !samePos(before.a, seg.a) || !samePos(before.b, seg.b)) lines.push({ a: seg.a, b: seg.b });
    });
  }

  const ghostVertices = afterVertices.filter((after) => {
    const before = renderVertices.find((v) => v.id === after.id);
    return before && !samePos(before, after);
  });

  return { lines, ghostVertices, moves: overlay.moves || [], dummyVertices: overlay.dummyVertices || [] };
}

function drawShiftOverlayLines(ctx, overlay) {
  ctx.save();
  ctx.strokeStyle = SHIFT_COLOUR;
  ctx.lineWidth = 4;
  ctx.setLineDash([9, 5]);
  overlay.lines.forEach(({ a, b }) => {
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  });
  ctx.restore();
}

function drawShiftOverlayMarkers(ctx, overlay) {
  ctx.save();
  ctx.setLineDash([]);

  overlay.ghostVertices.forEach((v) => {
    ctx.beginPath();
    ctx.arc(v.x, v.y, VERTEX_RADIUS, 0, 2 * Math.PI);
    ctx.fillStyle = 'rgba(168, 85, 247, 0.55)';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = SHIFT_COLOUR;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 14px "Segoe UI", sans-serif';
    ctx.fillText(v.id, v.x, v.y);
  });

  ctx.strokeStyle = SHIFT_COLOUR;
  ctx.fillStyle = SHIFT_COLOUR;
  ctx.lineWidth = 2.5;
  overlay.moves.forEach((move) => {
    const movedDummy = (overlay.dummyVertices || []).find((d) => d.id === move.id);
    if (movedDummy) {
      ctx.save();
      ctx.globalAlpha = 0.85;
      drawDummyVertex(ctx, movedDummy, move.to.x, move.to.y);
      ctx.restore();
      ctx.strokeStyle = SHIFT_COLOUR;
      ctx.beginPath();
      ctx.arc(move.to.x, move.to.y, DUMMY_RADIUS + 2, 0, 2 * Math.PI);
      ctx.stroke();
    } else if (!overlay.ghostVertices.some((g) => samePos(g, move.to))) {
      ctx.beginPath();
      ctx.arc(move.to.x, move.to.y, 5, 0, 2 * Math.PI);
      ctx.fill();
    }
  });
  ctx.restore();
}

const DUMMY_RADIUS = 12;

function drawDummyVertex(ctx, d, x = d.x, y = d.y) {
  ctx.save();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(x, y, DUMMY_RADIUS, 0, 2 * Math.PI);
  ctx.fillStyle = d.kind === 'projected' ? '#f43f5e' : d.kind === 'boundary' ? '#38bdf8' : '#0f172a';
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  if (d.label) {
    ctx.fillStyle = d.kind === 'boundary' ? '#0f172a' : '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 9px "Segoe UI", sans-serif';
    ctx.fillText(d.label, x, y);
  }
  ctx.restore();
}

export function drawRefinementMainCanvas(ctx, vertices, edges, state) {
  const positions = state && state.pointPositions ? state.pointPositions : {};
  const renderVertices = vertices.map((vertex) => ({
    ...vertex,
    ...(positions[String(vertex.id)] || {}),
  }));
  const renderEdges = edges.map((edge, edgeIdx) => ({
    ...edge,
    bends: (edge.bends || []).map((bend, bendIdx) => ({
      ...bend,
      ...(positions[`d${edgeIdx}_${bendIdx}`] || {}),
    })),
  }));
  if (state) drawFormedRectangles(ctx, state);
  drawGraph(ctx, renderVertices, renderEdges, {});
  if (!state) return;
  drawRectangleLabels(ctx, state, renderVertices.map((v) => ({ x: v.x, y: v.y, r: VERTEX_RADIUS })));

  (state.traversal || []).forEach((item) => {
    const previous = item.previous;
    ctx.save();
    ctx.strokeStyle = item.isFront ? '#f43f5e' : item.isStart ? '#ff9f0a' : '#38bdf8';
    ctx.lineWidth = item.isFront || item.isStart ? 6 : 4;
    ctx.beginPath();
    ctx.moveTo(previous.x, previous.y);
    ctx.lineTo(item.x, item.y);
    ctx.stroke();
    ctx.restore();
  });

  if (state.showBoundingBox && state.boundingBoxSegments && state.boundingBoxSegments.length > 0) {
    ctx.save();
    ctx.setLineDash([6, 6]);
    ctx.strokeStyle = 'rgba(244, 63, 94, 0.5)';
    ctx.lineWidth = 2;
    state.boundingBoxSegments.forEach((seg) => {
      ctx.beginPath();
      ctx.moveTo(seg.a.x, seg.a.y);
      ctx.lineTo(seg.b.x, seg.b.y);
      ctx.stroke();
    });
    ctx.restore();
  }

  (state.extendEdges || []).forEach((e) => {
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = '#ff9f0a';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(e.from.x, e.from.y);
    ctx.lineTo(e.to.x, e.to.y);
    ctx.stroke();
    ctx.restore();
  });

  (state.borderEdges || []).forEach((e) => {
    ctx.save();
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(e.from.x, e.from.y);
    ctx.lineTo(e.to.x, e.to.y);
    ctx.stroke();
    ctx.restore();
  });

  if (state.rayPreview) {
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(state.rayPreview.from.x, state.rayPreview.from.y);
    ctx.lineTo(state.rayPreview.to.x, state.rayPreview.to.y);
    ctx.stroke();
    ctx.restore();
  }

  if (state.frontRepairEdge) {
    ctx.save();
    ctx.strokeStyle = '#a855f7';
    ctx.lineWidth = 5;
    ctx.setLineDash([7, 4]);
    ctx.beginPath();
    ctx.moveTo(state.frontRepairEdge.from.x, state.frontRepairEdge.from.y);
    ctx.lineTo(state.frontRepairEdge.to.x, state.frontRepairEdge.to.y);
    ctx.stroke();
    ctx.restore();
  }

  if (state.highlightEdge) {
    const src = renderVertices.find((v) => v.id === state.highlightEdge.source);
    const tgt = renderVertices.find((v) => v.id === state.highlightEdge.target);
    if (src && tgt) {
      const edgeIndex = edges.indexOf(state.highlightEdge);
      const positionedEdge = edgeIndex >= 0 ? renderEdges[edgeIndex] : state.highlightEdge;
      const chain = [src, ...(positionedEdge.bends || []), tgt];
      ctx.save();
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 5;
      for (let i = 0; i < chain.length - 1; i++) {
        ctx.beginPath();
        ctx.moveTo(chain[i].x, chain[i].y);
        ctx.lineTo(chain[i + 1].x, chain[i + 1].y);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  (state.failureEdges || []).forEach((edge) => {
    const segment = edge.segment;
    if (!segment) return;
    ctx.save();
    ctx.strokeStyle = edge.role === 'front' ? '#dc2626' : '#f59e0b';
    ctx.lineWidth = 8;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(segment.start.x, segment.start.y);
    ctx.lineTo(segment.end.x, segment.end.y);
    ctx.stroke();
    ctx.restore();
  });

  const shiftOverlay = state.shiftOverlay ? buildShiftOverlay(state, vertices, edges, renderVertices, renderEdges) : null;
  if (shiftOverlay) drawShiftOverlayLines(ctx, shiftOverlay);

  (state.traversal || []).forEach((item) => {
    ctx.beginPath();
    ctx.arc(item.x, item.y, item.isFront ? 9 : 6, 0, 2 * Math.PI);
    ctx.fillStyle = item.isFront ? '#f43f5e' : item.isStart ? '#ff9f0a' : '#38bdf8';
    ctx.fill();
  });

  renderVertices.forEach((vertex) => {
    drawVertexShape(ctx, vertex.x, vertex.y, vertex.id, '#0a84ff', false);
  });

  (state.dummyVertices || []).forEach((d) => drawDummyVertex(ctx, d));

  if (state.activeCorner) {
    ctx.beginPath();
    ctx.arc(state.activeCorner.x, state.activeCorner.y, VERTEX_RADIUS + 6, 0, 2 * Math.PI);
    ctx.strokeStyle = '#ff9f0a';
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  if (shiftOverlay) drawShiftOverlayMarkers(ctx, shiftOverlay);
}

export function drawRefinementOriginalCanvas(ctx, vertices, edges) {
  drawGraph(ctx, vertices, edges, {});
}

// Download Step Image

export function renderRefinementStepImage({ vertices, edges, state, dimensions, options, hoverPoint }) {
  const canvas = document.createElement('canvas');
  canvas.width = dimensions.width;
  canvas.height = dimensions.height;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.save();
  ctx.translate(dimensions.offsetX, dimensions.offsetY);

  const bounds = {
    minX: -dimensions.offsetX,
    minY: -dimensions.offsetY,
    maxX: canvas.width - dimensions.offsetX,
    maxY: canvas.height - dimensions.offsetY,
  };
  const labelScale = canvas.width / CANVAS_WIDTH;

  if (options.grid || options.axis) {
    drawGrid(ctx, canvas.width, canvas.height, GRID_SIZE, bounds, labelScale, {
      showGrid: options.grid,
      showAxis: options.axis,
    });
  }

  drawRefinementMainCanvas(ctx, vertices, edges, state);

  if (options.hover && hoverPoint) {
    drawGridHover(ctx, hoverPoint, bounds, labelScale);
  }

  ctx.restore();
  return canvas;
}

export function downloadCanvasAsPng(canvas, filename) {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 'image/png');
}

// PLAYBACK / UI

export function useRefinementPlayback(mode, history, setStep, setMode) {
  useEffect(() => {
    let timer;
    if (mode === 'running') {
      timer = setInterval(() => {
        setStep((prev) => {
          if (prev >= history.length - 1) {
            setMode('finished');
            return prev;
          }
          return prev + 1;
        });
      }, 1200);
    }
    return () => clearInterval(timer);
  }, [mode, history, setStep, setMode]);
}

export function RefinementControls({
  refinementAlgoMode,
  setRefinementAlgoMode,
  refinementStep,
  setRefinementStep,
  refinementHistory,
  onLaunch,
  onExit,
  onDownload,
  styles,
}) {
  return (
    <>
      <button
        onClick={onLaunch}
        style={{
          ...styles.btnPrimary,
          backgroundColor: refinementAlgoMode !== 'idle' ? '#f43f5e' : '#0a84ff',
          marginTop: '10px',
        }}
      >
        Refinement Algo
      </button>

      {refinementAlgoMode !== 'idle' && (
        <div style={styles.algoPanel}>
          <h3 style={{ margin: '0 0 10px 0', fontSize: '15px', color: '#f43f5e', textAlign: 'center' }}>
            Refinement Playback
          </h3>
          <div style={{ textAlign: 'center', fontSize: '12px', color: '#fff', marginBottom: '5px' }}>
            Step: {refinementStep} / {Math.max(0, refinementHistory.length - 1)}
          </div>
          <div style={{ display: 'flex', gap: '5px' }}>
            <button onClick={() => setRefinementAlgoMode('running')} style={{ ...styles.btnAction, backgroundColor: refinementAlgoMode === 'running' ? '#34c759' : '#334155', flex: 1 }}>▶️ Play</button>
            <button onClick={() => setRefinementAlgoMode('paused')} style={{ ...styles.btnAction, backgroundColor: refinementAlgoMode === 'paused' ? '#ff9f0a' : '#334155', flex: 1 }}>⏸️ Pause</button>
          </div>
          <div style={{ display: 'flex', gap: '5px', marginTop: '8px' }}>
            <button onClick={() => setRefinementStep(Math.max(0, refinementStep - 1))} disabled={refinementStep === 0} style={{ ...styles.btnAction, opacity: refinementStep === 0 ? 0.5 : 1 }}>⏮️ Prev</button>
            <button onClick={() => setRefinementStep(Math.min(refinementHistory.length - 1, refinementStep + 1))} disabled={refinementStep === refinementHistory.length - 1} style={{ ...styles.btnAction, opacity: refinementStep === refinementHistory.length - 1 ? 0.5 : 1 }}>Next ⏭️</button>
          </div>
          <button onClick={() => { setRefinementStep(refinementHistory.length - 1); setRefinementAlgoMode('finished'); }} style={{ ...styles.btnAction, marginTop: '8px' }}>⏭️ Skip to End</button>
          <button onClick={onDownload} style={{ ...styles.btnAction, backgroundColor: '#0a84ff', borderColor: '#0a84ff', marginTop: '8px' }}>🖼️ Download This Step</button>
          <button onClick={onExit} style={{ ...styles.btnAction, backgroundColor: '#ff3b30', borderColor: '#ff3b30', marginTop: '10px' }}>⏹️ Exit Refinement</button>
        </div>
      )}
    </>
  );
}

export function RefinementStatusBox({ refinementAlgoMode, currentState, styles }) {
  if (!(refinementAlgoMode !== 'idle' && currentState)) return null;
  return (
    <div style={styles.statusBox}>
      <div style={{ color: '#fff', fontSize: '15px', minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'normal' }}>{currentState.message}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px 20px', fontSize: '13px', color: '#94a3b8' }}>
        <span>Dummy vertices so far: <strong style={{ color: '#fff' }}>{currentState.dummyVertices.length}</strong></span>
        <span>Extend edges so far: <strong style={{ color: '#fff' }}>{currentState.extendEdges.length}</strong></span>
      </div>
      {currentState.traversal && currentState.traversal.length > 0 && (
        <div style={{ fontSize: '13px', color: '#cbd5e1' }}>
          <div style={{ marginBottom: '6px' }}>Front traversal running sums:</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
            {currentState.traversal.map((item, index) => (
              <span key={`${item.x}-${item.y}-${index}`} style={{
                color: '#fff',
                backgroundColor: item.isFront ? '#f43f5e' : item.isStart ? '#ff9f0a' : '#0ea5e9',
                padding: '3px 6px',
                borderRadius: '4px',
              }}>
                {item.isStart ? 'e' : item.isFront ? 'front(e)' : `b${index}`} : {item.cumulative > 0 ? '+' : ''}{item.cumulative}
              </span>
            ))}
          </div>
        </div>
      )}
      {currentState.rectangles && currentState.rectangles.length > 0 && (
        <div style={{ fontSize: '13px', color: '#cbd5e1' }}>
          <div style={{ marginBottom: '6px' }}>
            Rectangles formed: <strong style={{ color: '#fff' }}>{currentState.rectangles.length}</strong>
            {' · '}Colours used: <strong style={{ color: '#fff' }}>{new Set(currentState.rectangles.map((r) => r.colourIndex)).size}</strong>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
            {currentState.rectangles.map((r) => (
              <span
                key={r.id}
                title={getRectangleColour(r.colourIndex).name}
                style={{
                  backgroundColor: getRectangleColour(r.colourIndex).fill,
                  color: '#0f172a',
                  fontWeight: 'bold',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  outline: (currentState.newRectangleIds || []).includes(r.id) ? '2px solid #fff' : 'none',
                }}
              >
                R{r.id}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function resolveDownloadHover(options, bounds) {
  if (!options.hover) return { hoverPoint: null };
  const xText = String(options.hoverX ?? '').trim();
  const yText = String(options.hoverY ?? '').trim();
  if (xText === '' || yText === '') {
    return { error: 'Grid Hover is selected, so please enter both the X and Y coordinates of the point to highlight (or untick Grid Hover).' };
  }
  const x = Number(xText);
  const y = Number(yText);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { error: 'X and Y must be valid numbers.' };
  }
  const point = snapToGrid(x, y);
  if (point.x < bounds.minX || point.x > bounds.maxX || point.y < bounds.minY || point.y > bounds.maxY) {
    return {
      error: `(${point.x}, ${point.y}) is outside the graph area. X must be between ${Math.ceil(bounds.minX)} and ${Math.floor(bounds.maxX)}, and Y between ${Math.ceil(bounds.minY)} and ${Math.floor(bounds.maxY)}.`,
    };
  }
  return { hoverPoint: point };
}

export function RefinementDownloadDialog({ options, setOptions, step, totalSteps, bounds, onConfirm, onCancel, styles }) {
  const [error, setError] = useState('');

  const update = (patch) => {
    setError('');
    setOptions({ ...options, ...patch });
  };

  const handleOk = () => {
    const result = resolveDownloadHover(options, bounds);
    if (result.error) {
      setError(result.error);
      return;
    }
    onConfirm(result.hoverPoint);
  };

  const rows = [
    { key: 'grid', label: 'Background Grid', hint: 'Dashed grid lines and intersection dots.' },
    { key: 'hover', label: 'Grid Hover', hint: 'Crosshair and X/Y tags at a grid point that you choose below.' },
    { key: 'axis', label: 'XY-Axis', hint: 'The X / Y coordinate labels along the top and left edges.' },
  ];
  const coordInput = (field, label) => (
    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: '#cbd5e1' }}>
      {label}
      <input
        type="number"
        step={GRID_SIZE}
        value={options[field] ?? ''}
        onChange={(e) => update({ [field]: e.target.value })}
        onKeyDown={(e) => e.key === 'Enter' && handleOk()}
        placeholder={label}
        style={{
          width: '90px',
          padding: '6px 8px',
          fontSize: '14px',
          textAlign: 'center',
          borderRadius: '6px',
          border: `1px solid ${error && String(options[field] ?? '').trim() === '' ? '#ff453a' : '#475569'}`,
          backgroundColor: '#1e293b',
          color: '#fff',
        }}
      />
    </label>
  );

  return (
    <div style={styles.modalOverlay} onClick={onCancel}>
      <div style={{ ...styles.weightBox, textAlign: 'left', minWidth: '360px', maxWidth: '440px' }} onClick={(e) => e.stopPropagation()}>
        <h3 style={{ ...styles.modalTitle, textAlign: 'center', marginBottom: '5px' }}>Download Graph Image</h3>
        <p style={{ margin: '0 0 18px 0', color: '#94a3b8', fontSize: '13px', textAlign: 'center' }}>
          Step {step} / {totalSteps} — choose what to include.
        </p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '16px' }}>
          {rows.map((row) => (
            <div
              key={row.key}
              style={{
                padding: '10px 12px',
                backgroundColor: '#0f172a',
                border: `1px solid ${options[row.key] ? '#0a84ff' : '#334155'}`,
                borderRadius: '8px',
              }}
            >
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={!!options[row.key]}
                  onChange={(e) => update({ [row.key]: e.target.checked })}
                  style={{ marginTop: '3px', width: '16px', height: '16px', accentColor: '#0a84ff' }}
                />
                <span>
                  <span style={{ display: 'block', fontWeight: 'bold', fontSize: '15px', color: '#fff' }}>{row.label}</span>
                  <span style={{ display: 'block', fontSize: '12px', color: '#94a3b8', marginTop: '2px' }}>{row.hint}</span>
                </span>
              </label>

              {row.key === 'hover' && options.hover && (
                <div style={{ marginTop: '10px', paddingLeft: '28px' }}>
                  <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap' }}>
                    {coordInput('hoverX', 'X')}
                    {coordInput('hoverY', 'Y')}
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '6px' }}>
                    Use the same X / Y values shown on the grid axis. Values snap to the nearest grid point (multiples of {GRID_SIZE}).
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>

        {error && (
          <div style={{ marginBottom: '16px', padding: '10px 12px', backgroundColor: 'rgba(255, 59, 48, 0.15)', border: '1px solid #ff453a', borderRadius: '8px', color: '#fecaca', fontSize: '13px', lineHeight: '1.5' }}>
            ⚠️ {error}
          </div>
        )}

        <div style={{ display: 'flex', gap: '10px' }}>
          <button onClick={handleOk} style={{ ...styles.btnPrimary, flex: 1 }}>OK</button>
          <button onClick={onCancel} style={{ ...styles.btnAction, flex: 1, padding: '12px', fontSize: '15px' }}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

export function RefinementFailurePanel({ failure, styles }) {
  if (!failure) return null;

  return (
    <div style={{ ...styles.panel, border: '2px solid #dc2626' }}>
      <h3 style={{ ...styles.panelTitle, color: '#f87171' }}>Refinement Not Possible</h3>
      <p style={{ color: '#fecaca', lineHeight: '1.5', margin: '12px 0' }}>{failure.message}</p>
      {failure.edges.length > 0 && (
        <div style={{ color: '#cbd5e1', fontSize: '13px' }}>
          <strong style={{ color: '#fff' }}>Highlighted cause:</strong> red dashed edge(s) on the canvas show the edge being extended and the front(e) edge that could not be reached.
        </div>
      )}
    </div>
  );
}

export function RefinementOriginalGraphPanel({ rightCanvasRef, canvasWidth, canvasHeight, refinementAlgoMode, currentState, styles }) {
  return (
    <div style={{ ...styles.panel, display: 'flex', flexDirection: 'column', height: '100%', padding: '15px' }}>
      <h3 style={{ ...styles.panelTitle, fontSize: '20px', marginBottom: '10px' }}>Original Graph</h3>
      <p style={{ color: '#94a3b8', fontSize: '14px', margin: '0 0 15px 0' }}>Unchanged reference — compare against the refined graph on the left.</p>
      <div style={{ flex: 1, backgroundColor: '#0f172a', borderRadius: '8px', overflow: 'hidden', position: 'relative' }}>
        <canvas ref={rightCanvasRef} width={canvasWidth} height={canvasHeight} style={{ width: '100%', height: 'auto', display: 'block' }} />
      </div>
      <RefinementStatusBox refinementAlgoMode={refinementAlgoMode} currentState={currentState} styles={styles} />
    </div>
  );
}
// Colour / symbol legend — shown under the main (refined) canvas.
export function RefinementLegend({ refinementAlgoMode, styles }) {
  if (refinementAlgoMode === 'idle') return null;
  return (
    <div style={{ ...styles.statusBox, fontSize: '15px', color: '#cbd5e1', gap: '10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}><div style={{ width: '14px', height: '14px', borderRadius: '50%', backgroundColor: '#0f172a', border: '2px solid #fff' }}></div> <strong>Dummy (bend):</strong> existing bend point.</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}><div style={{ width: '14px', height: '14px', borderRadius: '50%', backgroundColor: '#38bdf8', border: '2px solid #fff' }}></div> <strong>Dummy (boundary):</strong> a corner of the surrounding rectangle.</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}><div style={{ width: '14px', height: '14px', borderRadius: '50%', backgroundColor: '#f43f5e', border: '2px solid #fff' }}></div> <strong>Dummy (projected):</strong> project(e) — either a T-junction splitting an existing wall (or the rectangle) in two, or a landing exactly on an existing vertex.</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}><div style={{ width: '16px', height: '4px', backgroundColor: '#ff9f0a' }}></div> <strong>Extend edge</strong> — extend(e).</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}><div style={{ width: '16px', height: '4px', backgroundColor: '#f43f5e' }}></div> <strong>Border edge</strong> — the surrounding rectangle, once it's a real part of the graph.</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}><div style={{ display: 'flex', flexShrink: 0 }}><div style={{ width: '10px', height: '14px', backgroundColor: '#3b82f6', opacity: 0.6 }}></div><div style={{ width: '10px', height: '14px', backgroundColor: '#f59e0b', opacity: 0.6 }}></div><div style={{ width: '10px', height: '14px', backgroundColor: '#22c55e', opacity: 0.6 }}></div></div> <strong>Shaded rectangle (R1, R2, …)</strong> — a face that has become a rectangle. Neighbouring rectangles never share a colour (greedy colouring).</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}><div style={{ width: '16px', height: '0px', borderTop: '4px dashed #a855f7', flexShrink: 0 }}></div> <strong>Shift preview (purple)</strong> — how the graph will look after front(e) is extended, drawn over the current graph.</div>
    </div>
  );
}
