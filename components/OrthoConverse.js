import React, { useEffect, useRef, useState } from 'react';
import { GRID_SIZE, CANVAS_WIDTH, CANVAS_HEIGHT, drawGraph } from './Shared';
import { validateOrthogonalGraph } from './RefinementGeometry';

// ================================================================
// OrthoConverse — turns an ORTHOGONAL REPRESENTATION
//     H(f) = ((edge, bends, angle), ...)
// into a concrete orthogonal DRAWING (vertices + edges with bends)
// in the same {vertices, edges} format GraphCanvas uses.
//
// Nothing in the original files is modified; this file only imports
// GRID_SIZE / drawGraph (Shared) and validateOrthogonalGraph (RefinementGeometry).
//
// Conventions (as in the lecture example):
//   * every face is walked with the face on its RIGHT
//     (inner faces clockwise, outer face f0 counter-clockwise);
//   * bend 1 = left turn, 0 = right turn;
//   * the angle is the angle inside the face at the END vertex of the edge,
//     in units of π/2  (π/2 -> 1, π -> 2, 3π/2 -> 3, 2π -> 4);
//   * the turn taken after an edge is (angle - 2) quarter turns.
//
// Pipeline (no lengths are guessed, so no "shifting" is ever needed):
//   1. parse + validate H
//   2. derive the compass direction of every segment (E=0, N=1, W=2, S=3)
//   3. build the point graph (vertices, bend points) from the directions
//   4. combinatorial rectangular refinement: surround the drawing with a
//      box and extend reflex corners (front(e) = cumulative turn sum)
//      until every face is a rectangle
//   5. compaction: x / y coordinates by longest path (every segment >= MIN_SEGMENT grid units)
//   6. the finished drawing is centred on the canvas
// ================================================================

// Shortest allowed segment, in grid units (2 units = 80px with the 40px grid).
export const MIN_SEGMENT = 2;

const mod4 = (n) => ((n % 4) + 4) % 4;
const turnOf = (fromDir, toDir) => [0, 1, 2, -1][mod4(toDir - fromDir)]; // -1 right, +1 left, 2 u-turn

// ----------------------------------------------------------------
// 1. PARSING
// ----------------------------------------------------------------

function parseAngle(raw) {
  // Accepts π-form (π/2, pi/2, 3π/2, 3*pi/2, 1.5π, π, 2π) or degrees (90, 90°, 90deg, 180, 270, 360).
  let s = String(raw).toLowerCase().replace(/\s+/g, '');
  s = s.replace(/\\frac\{([\d.]*)\\?(?:pi|π)\}\{([\d.]+)\}/g, '$1pi/$2').replace(/π/g, 'pi').replace(/\\pi/g, 'pi').replace(/[{}]/g, '');
  let m = s.match(/^([\d.]*)\*?pi(?:\/([\d.]+))?(?:rad)?$/);
  if (m) {
    const coef = m[1] === '' ? 1 : Number(m[1]);
    const den = m[2] ? Number(m[2]) : 1;
    const a = (2 * coef) / den; // quarter turns (π/2 = 1)
    if (Number.isFinite(a) && Math.abs(a - Math.round(a)) < 1e-9 && Math.round(a) >= 1 && Math.round(a) <= 4) return Math.round(a);
  } else {
    m = s.match(/^(\d+(?:\.\d+)?)(?:°|deg|degrees?)?$/);
    if (m) {
      const a = Number(m[1]) / 90;
      if (Math.abs(a - Math.round(a)) < 1e-9 && Math.round(a) >= 1 && Math.round(a) <= 4) return Math.round(a);
    }
  }
  throw new Error(`Cannot read the angle "${raw}". Use π/2 (or 90), π (or 180), 3π/2 (or 270), 2π (or 360).`);
}

function parseBends(raw, where) {
  const s = String(raw).replace(/\s+/g, '');
  if (s === '' || /^(∅|ø|-|–|null|nil|empty|none|ε|e)$/i.test(s)) return '';
  if (/^[01]+$/.test(s)) return s;
  throw new Error(`Bend string "${raw}" in ${where} must consist of 0/1 only (or ∅ / null for no bends).`);
}

export function parseOrthogonalRepresentation(text) {
  const src = String(text || '');
  const chunks = [];
  const re = /H\s*\(\s*f\s*_?\s*(\d+)\s*\)\s*=?/gi;
  const marks = [];
  let m;
  while ((m = re.exec(src))) marks.push({ idx: m.index, end: re.lastIndex, num: Number(m[1]) });
  if (marks.length) {
    marks.forEach((mk, i) => chunks.push({ num: mk.num, body: src.slice(mk.end, i + 1 < marks.length ? marks[i + 1].idx : src.length) }));
  } else {
    src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).forEach((line, i) => {
      const lm = line.match(/^f\s*_?\s*(\d+)\s*[:=]\s*(.*)$/i);
      chunks.push(lm ? { num: Number(lm[1]), body: lm[2] } : { num: i, body: line });
    });
  }
  if (chunks.length === 0) throw new Error('Nothing to convert — enter H(f0), H(f1), … first.');

  const tupleRe = /\(\s*([^(),\s]+)\s*,\s*([^(),]*)\s*,\s*([^()]*?)\s*\)/g;
  const faces = chunks.map((chunk) => {
    const label = `f${chunk.num}`;
    const occ = [];
    let t;
    tupleRe.lastIndex = 0;
    while ((t = tupleRe.exec(chunk.body))) {
      occ.push({ edge: t[1], bends: parseBends(t[2], label), a: parseAngle(t[3]) });
    }
    if (occ.length === 0) throw new Error(`Face ${label} has no (edge, bends, angle) entries.`);
    return { num: chunk.num, label, occ };
  });
  return faces;
}

// ----------------------------------------------------------------
// small union-find
// ----------------------------------------------------------------
function makeUF() {
  const parent = new Map();
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    let c = x;
    while (parent.get(c) !== r) { const n = parent.get(c); parent.set(c, r); c = n; }
    return r;
  };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  return { find, union };
}

// ----------------------------------------------------------------
// PLANAR KIT — shared by the converter and by the Refinement tool.
// A "node graph" is a Map id -> { id, kind, nb: [E, N, W, S] } where nb[d]
// is the neighbour in compass direction d (E=0, N=1, W=2, S=3), so the
// embedding is implied by the directions.
// ----------------------------------------------------------------

const ownerKey = (a, b) => (String(a) < String(b) ? `${a}|${b}` : `${b}|${a}`);

function createKit(nodes, owner, chains) {
  let counter = 0;
  const mkNode = (id, kind) => { const n = { id, kind, nb: [null, null, null, null] }; nodes.set(id, n); return n; };
  const link = (a, b, d) => {
    if (nodes.get(a).nb[d] !== null || nodes.get(b).nb[mod4(d + 2)] !== null) {
      throw new Error('Two edges leave a vertex in the same direction — the angles in the representation are inconsistent.');
    }
    nodes.get(a).nb[d] = b;
    nodes.get(b).nb[mod4(d + 2)] = a;
  };
  const nextHeading = (v, d) => {
    for (const r of [mod4(d - 1), d, mod4(d + 1), mod4(d + 2)]) if (nodes.get(v).nb[r] !== null) return r;
    return null;
  };
  const traceAllFaces = () => {
    const seen = new Set();
    const out = [];
    nodes.forEach((n, u) => {
      for (let d = 0; d < 4; d++) {
        if (n.nb[d] === null || seen.has(`${u}|${d}`)) continue;
        const darts = [];
        let cu = u; let cd = d;
        for (let guard = 0; ; guard++) {
          if (guard > 400000) throw new Error('Face tracing did not terminate.');
          seen.add(`${cu}|${cd}`);
          darts.push({ u: cu, d: cd });
          const v = nodes.get(cu).nb[cd];
          const r = nextHeading(v, cd);
          cu = v; cd = r;
          if (cu === u && cd === d) break;
        }
        const turns = darts.map((dt, i) => turnOf(dt.d, darts[(i + 1) % darts.length].d));
        out.push({ darts, turns, total: turns.reduce((sum, t) => sum + t, 0) });
      }
    });
    return out;
  };
  const splitArc = (a, b, d, kind) => {
    const id = `§${kind}${counter++}`;
    const L = mkNode(id, kind);
    nodes.get(a).nb[d] = id; L.nb[mod4(d + 2)] = a;
    L.nb[d] = b; nodes.get(b).nb[mod4(d + 2)] = id;
    const who = owner.get(ownerKey(a, b));
    owner.delete(ownerKey(a, b));
    owner.set(ownerKey(a, id), who);
    owner.set(ownerKey(id, b), who);
    if (chains && chains.has(who)) {
      const ch = chains.get(who);
      for (let i = 0; i < ch.length - 1; i++) {
        if ((ch[i] === a && ch[i + 1] === b) || (ch[i] === b && ch[i + 1] === a)) { ch.splice(i + 1, 0, id); break; }
      }
    }
    return L;
  };
  return { mkNode, link, nextHeading, traceAllFaces, splitArc };
}

// front(e): first dart whose heading is (h - 1), counting turns from the corner.
function frontOf(face, i) {
  const L = face.darts.length;
  let cum = face.turns[i];
  for (let k = 1; k < L; k++) {
    const j = (i + k) % L;
    if (cum === -1) return j;
    cum += face.turns[j];
  }
  return null;
}

// Surround the drawing with a box, attached at a corner of the outer face whose ray escapes.
function attachBox(kit, nodes, owner) {
  const faces = kit.traceAllFaces();
  const outer = faces.find((f) => f.total === 4);
  if (!outer) throw new Error('Could not find the outer face of the drawing.');
  let anchor = null;
  for (let i = 0; i < outer.darts.length && !anchor; i++) {
    if (outer.turns[i] > 0 && frontOf(outer, i) === null) {
      anchor = { node: nodes.get(outer.darts[i].u).nb[outer.darts[i].d], dir: outer.darts[i].d };
    }
  }
  if (!anchor) throw new Error('Could not attach a bounding box to the outer face.');
  ['TL', 'TR', 'BR', 'BL'].forEach((k) => kit.mkNode(`§box${k}`, 'box'));
  [['§boxTL', '§boxTR', 0], ['§boxTR', '§boxBR', 3], ['§boxBR', '§boxBL', 2], ['§boxBL', '§boxTL', 1]].forEach(([a, b, d]) => {
    kit.link(a, b, d); owner.set(ownerKey(a, b), 'box');
  });
  const side = { 1: ['§boxTL', '§boxTR', 0], 0: ['§boxTR', '§boxBR', 3], 2: ['§boxBL', '§boxTL', 1], 3: ['§boxBR', '§boxBL', 2] }[anchor.dir];
  const landing = kit.splitArc(side[0], side[1], side[2], 'p');
  kit.link(anchor.node, landing.id, anchor.dir);
  owner.set(ownerKey(anchor.node, landing.id), 'ext');
}

// Extend reflex corners (front(e) rule) until every face is a rectangle.
function refineToRectangles(kit, nodes, owner) {
  let extensions = 0;
  for (let guard = 0; guard < 20000; guard++) {
    const fs = kit.traceAllFaces();
    let done = true;
    for (const f of fs) {
      if (f.total === 4) continue; // the face outside the box
      const i = f.turns.findIndex((t) => t > 0);
      if (i < 0) continue;
      const j = frontOf(f, i);
      if (j === null) throw new Error('Refinement failed: front(e) is undefined for a reflex corner.');
      const v = nodes.get(f.darts[i].u).nb[f.darts[i].d];
      const dir = f.darts[i].d;
      const { u: a, d: dj } = f.darts[j];
      const b = nodes.get(a).nb[dj];
      if (a === v || b === v) throw new Error('Refinement failed: an extension would land on a wall that touches its own corner.');
      const L = kit.splitArc(a, b, dj, 'p');
      kit.link(v, L.id, dir);
      owner.set(ownerKey(v, L.id), 'ext');
      extensions++;
      done = false;
      break;
    }
    if (done) break;
  }
  kit.traceAllFaces().forEach((f) => {
    if (f.total !== 4 && f.turns.some((t) => t > 0 || t === 2)) throw new Error('Refinement did not finish: some face is still not a rectangle.');
  });
  return extensions;
}

// Longest-path compaction. weightOf(u, v) = minimum length of the arc u -> v (px);
// extras = additional minimum-length constraints [{ u, v, d, w }] (d = 0: v east of u, d = 1: v north of u).
// Returns X (to the east) and Y (to the north), in px, starting at 0.
function solveCoordinates(nodes, weightOf, extras = []) {
  const ufx = makeUF();
  const ufy = makeUF();
  nodes.forEach((n, id) => { ufx.find(id); ufy.find(id); });
  nodes.forEach((n, id) => {
    for (let d = 0; d < 4; d++) {
      if (n.nb[d] === null) continue;
      if (d % 2 === 1) ufx.union(id, n.nb[d]); else ufy.union(id, n.nb[d]);
    }
  });
  const longest = (find, heading) => {
    const cls = new Set();
    nodes.forEach((n, id) => cls.add(find(id)));
    const out = new Map();
    const indeg = new Map();
    cls.forEach((c) => { out.set(c, []); indeg.set(c, 0); });
    const addArc = (from, to, w) => {
      out.get(find(from)).push({ to: find(to), w });
      indeg.set(find(to), indeg.get(find(to)) + 1);
    };
    nodes.forEach((n, id) => { if (n.nb[heading] !== null) addArc(id, n.nb[heading], weightOf(id, n.nb[heading])); });
    extras.filter((x) => x.d === heading).forEach((x) => addArc(x.u, x.v, x.w));
    const pos = new Map();
    cls.forEach((c) => pos.set(c, 0));
    const stack = [...cls].filter((c) => indeg.get(c) === 0);
    let processed = 0;
    while (stack.length) {
      const c = stack.pop();
      processed++;
      out.get(c).forEach(({ to, w }) => {
        pos.set(to, Math.max(pos.get(to), pos.get(c) + w));
        indeg.set(to, indeg.get(to) - 1);
        if (indeg.get(to) === 0) stack.push(to);
      });
    }
    if (processed !== cls.size) throw new Error('Compaction failed: the length constraints contain a cycle.');
    return pos;
  };
  const gx = longest(ufx.find, 0);
  const gy = longest(ufy.find, 1);
  const X = new Map();
  const Y = new Map();
  nodes.forEach((n, id) => { X.set(id, gx.get(ufx.find(id))); Y.set(id, gy.get(ufy.find(id))); });
  return { X, Y };
}

// ----------------------------------------------------------------
// STRETCH-ONLY RE-LAYOUT (used by the Refinement tool as a fallback)
//
// When the tool's local "move the far side" shift cannot make the ray from
// a reflex corner reach front(e), this re-spaces the WHOLE current drawing:
// the shape is untouched, no segment gets shorter than it is now, and the
// extension from `cornerId` is forced to land on a wall arc. It works by
// completing the refinement combinatorially (box + all other extensions) and
// compacting with the current lengths as lower bounds.
//
// The wall is first taken from the tool's own front(e) chain. If that wall is no
// longer reachable (earlier extensions may have split the face), front(e) is
// recomputed in the live face with the same turn-sum rule.
//
// points : the tool's point graph (Map id -> { x, y, neighbors: {N,E,S,W} })
// returns: { positions: Map id -> {x, y}, wall: { a, b, dir } } or null.
// The tool walks EVERY face with the face on its left (inner: counter-clockwise,
// outer: clockwise); the kit keeps it on the right, so darts are reversed here.
// ----------------------------------------------------------------
export function stretchLayoutForExtension(points, { cornerId, rayDir, wallChain, wallDir, target }) {
  try {
    const DIRN = { E: 0, N: 1, W: 2, S: 3 };
    const LETTER = ['E', 'N', 'W', 'S'];
    const rd = DIRN[rayDir];

    const build = () => {
      const nodes = new Map();
      const owner = new Map();
      points.forEach((p, id) => {
        nodes.set(id, { id, kind: 'vertex', nb: [p.neighbors.E || null, p.neighbors.N || null, p.neighbors.W || null, p.neighbors.S || null] });
      });
      const kit = createKit(nodes, owner, null);
      const faces = kit.traceAllFaces();
      const faceOfDart = new Map();
      faces.forEach((f, fi) => f.darts.forEach((dt) => faceOfDart.set(`${dt.u}|${dt.d}`, fi)));
      return { nodes, owner, kit, faces, faceOfDart };
    };

    // A: the wall chain the tool computed (arcs that lie in the corner's own face)
    const chooseFromToolChain = (ctx) => {
      const horizontal = wallDir === 'E' || wallDir === 'W';
      const along = (id) => (horizontal ? points.get(id).x : points.get(id).y);
      const dj = DIRN[wallDir];
      const cornerFace = ctx.faceOfDart.get(`${cornerId}|${mod4(rd + 2)}`);
      let idx = -1;
      for (let i = 0; i < wallChain.length - 1; i++) {
        if (ctx.nodes.get(wallChain[i]).nb[dj] !== wallChain[i + 1]) continue;
        if (ctx.faceOfDart.get(`${wallChain[i + 1]}|${mod4(dj + 2)}`) !== cornerFace) continue;
        const lo = Math.min(along(wallChain[i]), along(wallChain[i + 1]));
        const hi = Math.max(along(wallChain[i]), along(wallChain[i + 1]));
        if (idx < 0) idx = i;
        if (target >= lo - 0.5 && target <= hi + 0.5) { idx = i; break; }
      }
      return idx < 0 ? null : { a: wallChain[idx], b: wallChain[idx + 1], dj };
    };

    // B: front(e) recomputed in the live face (face-on-left walk = reversed darts)
    const chooseFromLiveFace = (ctx) => {
      const fi = ctx.faceOfDart.get(`${cornerId}|${mod4(rd + 2)}`);
      if (fi === undefined) return null;
      const R = ctx.faces[fi].darts.slice().reverse().map((dt) => ({ u: ctx.nodes.get(dt.u).nb[dt.d], d: mod4(dt.d + 2) }));
      const turns = R.map((dt, i) => turnOf(dt.d, R[(i + 1) % R.length].d));
      const i = R.findIndex((dt) => dt.d === rd && ctx.nodes.get(dt.u).nb[dt.d] === cornerId);
      if (i < 0 || turns[i] !== -1) return null;
      let cum = turns[i];
      for (let k = 1; k < R.length; k++) {
        const j = (i + k) % R.length;
        if (cum === 1) {
          const a = R[j].u;
          const b = ctx.nodes.get(a).nb[R[j].d];
          if (!points.has(a) || !points.has(b)) return null; // the helper box does not exist in the tool's graph
          return { a, b, dj: R[j].d };
        }
        cum += turns[j];
      }
      return null;
    };

    for (const choose of [chooseFromToolChain, chooseFromLiveFace]) {
      const ctx = build();
      const arc = choose(ctx);
      if (!arc || ctx.nodes.get(arc.a).nb[arc.dj] !== arc.b) continue;
      const L = ctx.kit.splitArc(arc.a, arc.b, arc.dj, 'p');
      ctx.kit.link(cornerId, L.id, rd);
      ctx.owner.set(ownerKey(cornerId, L.id), 'ext');
      const check = ctx.kit.traceAllFaces();
      if (check.filter((f) => f.total === 4).length !== 1 || check.some((f) => f.total !== 4 && f.total !== -4)) continue;

      // the extension is in place; now close the outer face with the helper box and finish the refinement
      attachBox(ctx.kit, ctx.nodes, ctx.owner);
      refineToRectangles(ctx.kit, ctx.nodes, ctx.owner);

      // current lengths are lower bounds; everything new needs one grid unit
      const originalArcs = new Set();
      const extras = [];
      const dist = (u, v) => Math.abs(points.get(u).x - points.get(v).x) + Math.abs(points.get(u).y - points.get(v).y);
      points.forEach((p, id) => {
        if (p.neighbors.E) { originalArcs.add(ownerKey(id, p.neighbors.E)); extras.push({ u: id, v: p.neighbors.E, d: 0, w: dist(id, p.neighbors.E) }); }
        if (p.neighbors.N) { originalArcs.add(ownerKey(id, p.neighbors.N)); extras.push({ u: id, v: p.neighbors.N, d: 1, w: dist(id, p.neighbors.N) }); }
      });
      const weightOf = (u, v) => (originalArcs.has(ownerKey(u, v)) ? dist(u, v) : GRID_SIZE);
      const { X, Y } = solveCoordinates(ctx.nodes, weightOf, extras);

      const c = points.get(cornerId);
      const ox = c.x - X.get(cornerId);
      const oy = c.y + Y.get(cornerId);
      const positions = new Map();
      points.forEach((p, id) => positions.set(id, { x: X.get(id) + ox, y: oy - Y.get(id) }));
      return { positions, wall: { a: arc.a, b: arc.b, dir: LETTER[arc.dj] } };
    }
    return null;
  } catch (err) {
    return null;
  }
}

// ----------------------------------------------------------------
// MAIN CONVERSION
// ----------------------------------------------------------------

export function convertOrthogonalRepresentation(input, options = {}) {
  const canvasW = options.canvasWidth || CANVAS_WIDTH;
  const canvasH = options.canvasHeight || CANVAS_HEIGHT;
  const faces = typeof input === 'string' ? parseOrthogonalRepresentation(input) : input;

  // ---------- 1. occurrences + twins + sums ----------
  const occs = [];
  faces.forEach((face, fi) => {
    face.occIds = [];
    face.occ.forEach((o, pos) => {
      const id = occs.length;
      occs.push({ id, face: fi, pos, edge: o.edge, bends: o.bends, a: o.a });
      face.occIds.push(id);
    });
  });

  const byEdge = new Map();
  occs.forEach((o) => { if (!byEdge.has(o.edge)) byEdge.set(o.edge, []); byEdge.get(o.edge).push(o.id); });
  const twin = new Array(occs.length);
  byEdge.forEach((ids, name) => {
    if (ids.length !== 2) {
      throw new Error(`Edge ${name} appears ${ids.length} time(s); every edge must appear exactly twice (once for each of its two sides).`);
    }
    const [p, q] = ids;
    const rc = occs[p].bends.split('').reverse().map((c) => (c === '1' ? '0' : '1')).join('');
    if (rc !== occs[q].bends) {
      throw new Error(`Edge ${name}: the bend strings "${occs[p].bends || '∅'}" and "${occs[q].bends || '∅'}" are not reverse-complements of each other.`);
    }
    twin[p] = q; twin[q] = p;
  });
  const nextOcc = (o) => { const f = faces[occs[o].face]; return f.occIds[(occs[o].pos + 1) % f.occIds.length]; };

  const outerIdx = Math.max(0, faces.findIndex((f) => f.num === 0));
  faces.forEach((face, fi) => {
    let total = 0;
    face.occ.forEach((o) => {
      for (const c of o.bends) total += c === '1' ? 1 : -1;
      total += o.a - 2;
    });
    const want = fi === outerIdx ? 4 : -4;
    if (total !== want) {
      throw new Error(`Face ${face.label}: the turns add up to ${total}, but ${fi === outerIdx ? 'the outer face' : 'an inner face'} must add up to ${want} (left bend = +1, right bend = −1, angle π/2 → −1, π → 0, 3π/2 → +1).`);
    }
  });

  // ---------- 2. vertices (union-find on edge ends) ----------
  const uf = makeUF();
  occs.forEach((o) => {
    uf.union(`E${o.id}`, `S${nextOcc(o.id)}`);
    uf.union(`S${o.id}`, `E${twin[o.id]}`);
    uf.union(`E${o.id}`, `S${twin[o.id]}`);
  });
  const vertexOfEnd = (o) => `v${uf.find(`E${o}`)}`;
  const vertexOfStart = (o) => `v${uf.find(`S${o}`)}`;
  const deg = new Map();
  const angleSum = new Map();
  occs.forEach((o) => {
    const v = vertexOfEnd(o.id);
    deg.set(v, (deg.get(v) || 0) + 1);
    angleSum.set(v, (angleSum.get(v) || 0) + o.a);
  });
  deg.forEach((d, v) => {
    if (d > 4) throw new Error('A vertex has degree > 4; orthogonal drawings need degree ≤ 4.');
    if (angleSum.get(v) !== 4) throw new Error('The angles around a vertex do not add up to 2π — check the angle values.');
  });

  // ---------- 3. compass direction of every segment ----------
  // E=0, N=1, W=2, S=3. A left turn is +1.
  const startH = new Array(occs.length).fill(null);
  const segH = new Array(occs.length);
  const seed = new Array(faces.length).fill(null);
  seed[outerIdx] = faces[outerIdx].occIds[0];
  startH[seed[outerIdx]] = 0;
  const queue = [outerIdx];
  const walked = new Array(faces.length).fill(false);
  while (queue.length) {
    const fi = queue.shift();
    if (walked[fi]) continue;
    walked[fi] = true;
    const ids = faces[fi].occIds;
    const p0 = occs[seed[fi]].pos;
    let h = startH[seed[fi]];
    for (let k = 0; k < ids.length; k++) {
      const o = ids[(p0 + k) % ids.length];
      if (k > 0) startH[o] = h;
      const hs = [h];
      for (const c of occs[o].bends) { h = mod4(h + (c === '1' ? 1 : -1)); hs.push(h); }
      segH[o] = hs;
      h = mod4(h + occs[o].a - 2);
    }
    if (h !== startH[seed[fi]]) throw new Error(`Face ${faces[fi].label} does not close up — its turns are inconsistent.`);
    ids.forEach((o) => {
      const t = twin[o];
      const tf = occs[t].face;
      if (seed[tf] === null) { seed[tf] = t; startH[t] = mod4(segH[o][segH[o].length - 1] + 2); queue.push(tf); }
    });
  }
  if (walked.some((w) => !w)) throw new Error('The faces are not connected through shared edges — the graph must be connected.');
  occs.forEach((o) => {
    const t = twin[o.id];
    const mine = segH[o.id];
    const theirs = segH[t];
    const ok = mine.length === theirs.length && mine.every((hh, i) => mod4(hh + 2) === theirs[theirs.length - 1 - i]);
    if (!ok) throw new Error(`Edge ${o.edge} gets different shapes from its two faces — the representation is inconsistent.`);
  });

  // ---------- 4. point graph ----------
  const nodes = new Map();
  const owner = new Map();
  const chains = new Map();
  const kit = createKit(nodes, owner, chains);
  const edgeOrder = [];
  const vertexOrder = [];

  occs.forEach((o) => {
    const vs = vertexOfStart(o.id);
    const ve = vertexOfEnd(o.id);
    [vs, ve].forEach((v) => { if (!nodes.has(v)) { kit.mkNode(v, 'vertex'); vertexOrder.push(v); } });
    if (o.id > twin[o.id]) return; // only the first occurrence defines the edge
    const chain = [vs];
    for (let i = 0; i < o.bends.length; i++) { const bid = `b_${o.edge}_${i}`; kit.mkNode(bid, 'bend'); chain.push(bid); }
    chain.push(ve);
    for (let i = 0; i < chain.length - 1; i++) { kit.link(chain[i], chain[i + 1], segH[o.id][i]); owner.set(ownerKey(chain[i], chain[i + 1]), o.edge); }
    chains.set(o.edge, chain);
    edgeOrder.push(o.edge);
  });

  // sanity: the traced faces must reproduce the given representation
  occs.forEach((o) => {
    const end = vertexOfEnd(o.id);
    const arrive = segH[o.id][segH[o.id].length - 1];
    if (kit.nextHeading(end, arrive) !== startH[nextOcc(o.id)]) {
      throw new Error(`The angle after edge ${o.edge} in ${faces[o.face].label} does not match the edges that actually meet at that vertex.`);
    }
  });
  const first = kit.traceAllFaces();
  if (first.length !== faces.length) throw new Error(`The representation describes ${faces.length} faces, but the drawing it forms has ${first.length}.`);

  // ---------- 5. box + rectangular refinement ----------
  attachBox(kit, nodes, owner);
  const extensions = refineToRectangles(kit, nodes, owner);

  // ---------- 6. compaction (longest path, every segment >= MIN_SEGMENT grid units) ----------
  const { X, Y } = solveCoordinates(nodes, () => MIN_SEGMENT * GRID_SIZE);
  let maxY = 0;
  nodes.forEach((n, id) => { maxY = Math.max(maxY, Y.get(id)); });
  const MARGIN = GRID_SIZE * 2; // keeps every point on the 40px grid used by orthogonal mode
  const coord = (id) => ({ x: MARGIN + X.get(id), y: MARGIN + (maxY - Y.get(id)) }); // north is up on screen

  // ---------- 7. build the output graph ----------
  const idOf = new Map();
  vertexOrder.forEach((v, i) => idOf.set(v, i + 1));
  const vertices = vertexOrder.map((v) => ({ id: idOf.get(v), ...coord(v) }));
  const edges = edgeOrder.map((name) => {
    const ch = chains.get(name);
    const pts = ch.map(coord);
    const bends = [];
    for (let i = 1; i < pts.length - 1; i++) {
      const a = pts[i - 1]; const b = pts[i]; const c = pts[i + 1];
      const straight = (a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y);
      if (!straight) bends.push({ x: b.x, y: b.y });
    }
    return { source: idOf.get(ch[0]), target: idOf.get(ch[ch.length - 1]), bends, name };
  });

  // ---------- 8. centre the drawing (on the grid) ----------
  // Only the real vertices and bends count — the helper box used during refinement does not.
  const allPts = [...vertices, ...edges.flatMap((e) => e.bends)];
  const minX = Math.min(...allPts.map((p) => p.x));
  const maxX = Math.max(...allPts.map((p) => p.x));
  const minY = Math.min(...allPts.map((p) => p.y));
  const maxYp = Math.max(...allPts.map((p) => p.y));
  const snap = (n) => Math.round(n / GRID_SIZE) * GRID_SIZE;
  let dx = MARGIN - minX; // too big for the default canvas: keep a margin, the canvas grows around it
  let dy = MARGIN - minY;
  if (maxX - minX <= canvasW - 2 * GRID_SIZE && maxYp - minY <= canvasH - 2 * GRID_SIZE) {
    dx = snap((canvasW - (maxX - minX)) / 2) - minX;
    dy = snap((canvasH - (maxYp - minY)) / 2) - minY;
  }
  vertices.forEach((v) => { v.x += dx; v.y += dy; });
  edges.forEach((e) => e.bends.forEach((b) => { b.x += dx; b.y += dy; }));

  let check = { valid: true, message: '' };
  try { check = validateOrthogonalGraph(vertices, edges); } catch (err) { check = { valid: false, message: err.message }; }

  return {
    vertices,
    edges,
    info: {
      faces: faces.length,
      vertexCount: vertices.length,
      edgeCount: edges.length,
      extensions,
      valid: check.valid,
      message: check.message || '',
    },
  };
}

// ================================================================
// UI — standalone panel. Mount it anywhere (e.g. a new route or tab);
// pass onApply({vertices, edges}) to load the result into GraphCanvas.
// ================================================================

export const ORTHO_SAMPLE = `H(f0) = ((e1,11,π/2),(e5,111,3π/2),(e4,∅,π),(e3,∅,π),(e2,∅,π/2))
H(f1) = ((e1,00,3π/2),(e2,∅,π/2),(e6,00,π))
H(f2) = ((e5,000,π/2),(e6,11,π/2),(e3,∅,π),(e4,∅,π/2))`;

const ui = {
  wrap: { display: 'flex', gap: '20px', alignItems: 'flex-start', color: '#e2e8f0', fontFamily: '"Segoe UI", sans-serif' },
  left: { width: '420px', display: 'flex', flexDirection: 'column', gap: '10px' },
  area: { width: '100%', height: '170px', boxSizing: 'border-box', backgroundColor: '#0f172a', color: '#fff', border: '1px solid #475569', borderRadius: '8px', padding: '10px', fontFamily: 'Consolas, monospace', fontSize: '13px' },
  btn: { padding: '10px 14px', borderRadius: '8px', border: '1px solid #475569', backgroundColor: '#334155', color: '#fff', cursor: 'pointer', fontWeight: 'bold' },
  primary: { padding: '10px 14px', borderRadius: '8px', border: 'none', backgroundColor: '#0a84ff', color: '#fff', cursor: 'pointer', fontWeight: 'bold' },
  right: { flex: 1, backgroundColor: '#0f172a', borderRadius: '8px', overflow: 'auto', border: '1px solid #334155' },
};

export default function OrthoConverse({ onApply }) {
  const [text, setText] = useState(ORTHO_SAMPLE);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const canvasRef = useRef(null);

  const run = () => {
    try { setResult(convertOrthogonalRepresentation(text)); setError(''); }
    catch (err) { setResult(null); setError(err.message); }
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !result) return;
    const w = Math.max(...result.vertices.map((v) => v.x)) + 60;
    const h = Math.max(...result.vertices.map((v) => v.y)) + 60;
    canvas.width = Math.max(w, 300);
    canvas.height = Math.max(h, 200);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    drawGraph(ctx, result.vertices, result.edges, {});
  }, [result]);

  return (
    <div style={ui.wrap}>
      <div style={ui.left}>
        <h3 style={{ margin: 0, color: '#0a84ff' }}>Orthogonal Representation → Drawing</h3>
        <div style={{ fontSize: '12px', color: '#94a3b8' }}>
          One line per face: H(f0) is the outer face. Bends: 1 = left, 0 = right, ∅ / null = none. Angle: π/2 or 90, π or 180, 3π/2 or 270, 2π or 360.
        </div>
        <textarea value={text} onChange={(e) => setText(e.target.value)} style={ui.area} spellCheck={false} />
        <div style={{ display: 'flex', gap: '8px' }}>
          <button style={ui.primary} onClick={run}>Draw</button>
          <button style={ui.btn} onClick={() => setText(ORTHO_SAMPLE)}>Load example</button>
          {onApply && result && <button style={ui.btn} onClick={() => onApply({ vertices: result.vertices, edges: result.edges })}>Send to canvas</button>}
        </div>
        {error && <div style={{ color: '#ff453a', fontSize: '13px' }}>{error}</div>}
        {result && (
          <div style={{ fontSize: '13px', color: '#cbd5e1' }}>
            {result.info.vertexCount} vertices, {result.info.edgeCount} edges, {result.info.extensions} refinement extensions.
            {' '}{result.info.valid ? 'Passes the orthogonal-graph check.' : `Check failed: ${result.info.message}`}
          </div>
        )}
      </div>
      <div style={ui.right}>
        <canvas ref={canvasRef} style={{ display: 'block', maxWidth: '100%', height: 'auto' }} />
      </div>
    </div>
  );
}
