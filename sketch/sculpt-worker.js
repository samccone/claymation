// Dedicated Web Worker for WebAssembly SIMD128 SDF sculpting (avoids Chrome's 4 KB main-thread sync compile cap
// and keeps touch input, 60 fps orbit/pinch-zoom, and 12 fps stop-motion playback completely unblocked).
import { sd, op, sculpt, handmade } from './claykit-worker.js';

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexToLinearRGB(hex) {
  return [
    srgbToLinear(((hex >> 16) & 255) / 255),
    srgbToLinear(((hex >> 8) & 255) / 255),
    srgbToLinear((hex & 255) / 255),
  ];
}

// Smooth 3D stroke path (Laplacian filter + uniform resampling) so snapped coils never kink or form sausage-link rings.
function smoothAndResamplePath(pts, targetStep, maxPts = 22) {
  if (!pts || pts.length <= 2) return pts;
  let cur = pts.map((p) => [p[0], p[1], p[2]]);
  for (let pass = 0; pass < 3; pass++) {
    const next = [cur[0]];
    for (let i = 1; i < cur.length - 1; i++) {
      next.push([
        cur[i - 1][0] * 0.25 + cur[i][0] * 0.5 + cur[i + 1][0] * 0.25,
        cur[i - 1][1] * 0.25 + cur[i][1] * 0.5 + cur[i + 1][1] * 0.25,
        cur[i - 1][2] * 0.25 + cur[i][2] * 0.5 + cur[i + 1][2] * 0.25,
      ]);
    }
    next.push(cur[cur.length - 1]);
    cur = next;
  }

  const arc = [0];
  for (let i = 1; i < cur.length; i++) {
    arc.push(arc[i - 1] + Math.hypot(cur[i][0] - cur[i - 1][0], cur[i][1] - cur[i - 1][1], cur[i][2] - cur[i - 1][2]));
  }
  const total = arc[arc.length - 1];
  if (total < 1e-4) return [cur[0]];

  const segs = Math.max(1, Math.min(maxPts - 1, Math.round(total / Math.max(0.03, targetStep))));
  const out = [];
  let j = 0;
  for (let s = 0; s <= segs; s++) {
    const d = (s / segs) * total;
    while (j < arc.length - 2 && arc[j + 1] < d) j++;
    const span = arc[j + 1] - arc[j];
    const t = span > 1e-6 ? Math.max(0, Math.min(1, (d - arc[j]) / span)) : 0;
    out.push([
      +(cur[j][0] + (cur[j + 1][0] - cur[j][0]) * t).toFixed(4),
      +(cur[j][1] + (cur[j + 1][1] - cur[j][1]) * t).toFixed(4),
      +(cur[j][2] + (cur[j + 1][2] - cur[j][2]) * t).toFixed(4),
    ]);
  }
  return out;
}

function strokeToShape(st, pts) {
  const r = st.radius || 0.12;
  if (!pts || pts.length === 0) return null;
  if (pts.length === 1) {
    const [x, y, z] = pts[0];
    return sd.sphere(x, y, z, r * 1.15);
  }
  if (st.tool === 'blob') {
    const sampled = smoothAndResamplePath(pts, r * 0.75, 16);
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const [x, y, z] of sampled) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
    const dx = (maxX - minX) * 0.5, dy = (maxY - minY) * 0.5, dz = (maxZ - minZ) * 0.5;
    const span = Math.max(dx, dy, dz);
    const parts = [];
    for (let i = 0; i < sampled.length - 1; i++) {
      parts.push(sd.capsule(sampled[i], sampled[i + 1], r * 1.05, r * 1.05));
    }
    if (!parts.length) parts.push(sd.sphere(sampled[0][0], sampled[0][1], sampled[0][2], r * 1.15));
    const endDist = Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1], pts[0][2] - pts[pts.length - 1][2]);
    if (span > r * 1.1 && endDist < span * 1.7) {
      parts.push(sd.ellipsoid(cx, cy, cz, Math.max(r, dx * 0.88), Math.max(r, dy * 0.88), Math.max(r * 1.1, Math.min(dx, dy) * 0.65)));
    }
    return parts.length === 1 ? parts[0] : op.blend(r * 0.95, ...parts);
  }
  if (st.tool === 'carve') {
    return sd.coil(pts, r, r * 0.92);
  }
  // Smooth-blended coil: resampled capsules joined with a soft plasticine fillet so hairpin turns
  // and self-overlapping squiggles melt together organically instead of forming hard sausage-link creases.
  const clean = smoothAndResamplePath(pts, r * 0.72, 22);
  if (clean.length === 1) return sd.sphere(clean[0][0], clean[0][1], clean[0][2], r * 1.05);
  const segs = [];
  const n = clean.length - 1;
  for (let i = 0; i < n; i++) {
    const ra = r * (1 - 0.08 * (i / n));
    const rb = r * (1 - 0.08 * ((i + 1) / n));
    segs.push(sd.capsule(clean[i], clean[i + 1], ra, rb));
  }
  return segs.length === 1 ? segs[0] : op.blend(r * 0.16, ...segs);
}

function ptsBounds(pts, r, pad = 0.24) {
  const m = r * 1.6 + pad;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const [x, y, z] of pts) {
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  return [x0 - m, y0 - m, z0 - m, x1 + m, y1 + m, z1 + m];
}

function unionBounds(a, b) {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3]), Math.max(a[4], b[4]), Math.max(a[5], b[5])];
}

function boxesOverlap(a, b, margin = 0) {
  if (!a || !b) return false;
  return a[0] - margin <= b[3] && a[3] + margin >= b[0]
    && a[1] - margin <= b[4] && a[4] + margin >= b[1]
    && a[2] - margin <= b[5] && a[5] + margin >= b[2];
}

function smoothCarve(d1, rawB, k) {
  const d2 = -rawB;
  if (k === 0) return d1 > d2 ? d1 : d2;
  const h = Math.max(k - Math.abs(d1 - d2), 0) / k;
  return Math.max(d1, d2) + h * h * k * 0.25;
}

function smoothUnion(d1, d2, k) {
  if (k === 0) return d1 < d2 ? d1 : d2;
  const h = Math.max(k - Math.abs(d1 - d2), 0) / k;
  return Math.min(d1, d2) - h * h * k * 0.25;
}

function capsuleDist(px, py, pz, a, b, r) {
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2];
  const bb2 = bax * bax + bay * bay + baz * baz;
  const pax = px - a[0], pay = py - a[1], paz = pz - a[2];
  const h = bb2 > 0 ? Math.max(0, Math.min(1, (pax * bax + pay * bay + paz * baz) / bb2)) : 0;
  const dx = pax - bax * h, dy = pay - bay * h, dz = paz - baz * h;
  return Math.sqrt(dx * dx + dy * dy + dz * dz) - r;
}

function snapPointToSurface(camPos, pt, earlierSdf, pushOut) {
  if (!earlierSdf) return { pt, hit: false, t: 0 };
  const dx = pt[0] - camPos[0], dy = pt[1] - camPos[1], dz = pt[2] - camPos[2];
  const rayLen = Math.hypot(dx, dy, dz);
  if (rayLen < 1e-4) return { pt, hit: false, t: 0 };
  const rx = dx / rayLen, ry = dy / rayLen, rz = dz / rayLen;
  let t = 0.25;
  const maxT = rayLen + 2.5;
  for (let i = 0; i < 64; i++) {
    const px = camPos[0] + rx * t, py = camPos[1] + ry * t, pz = camPos[2] + rz * t;
    const d = earlierSdf(px, py, pz);
    if (d < 0.008) {
      const ts = Math.max(0.25, t - pushOut);
      return {
        pt: [
          +(camPos[0] + rx * ts).toFixed(4),
          +(camPos[1] + ry * ts).toFixed(4),
          +(camPos[2] + rz * ts).toFixed(4),
        ],
        hit: true,
        t,
      };
    }
    t += Math.max(0.01, d * 0.75);
    if (t > maxT) break;
  }
  return { pt, hit: false, t: rayLen };
}

function rayPointAt(camPos, pt, targetT) {
  const dx = pt[0] - camPos[0], dy = pt[1] - camPos[1], dz = pt[2] - camPos[2];
  const rayLen = Math.hypot(dx, dy, dz);
  if (rayLen < 1e-4) return pt;
  const s = targetT / rayLen;
  return [
    +(camPos[0] + dx * s).toFixed(4),
    +(camPos[1] + dy * s).toFixed(4),
    +(camPos[2] + dz * s).toFixed(4),
  ];
}

// Smoothly snap a coil across existing clay without sudden Z cliff-jumps when crossing tiny gaps.
function snapCoilSmoothly(camP, rawPts, sdf, pushOut) {
  if (!sdf) return rawPts;
  const hits = rawPts.map((p) => {
    const res = snapPointToSurface(camP, p, sdf, pushOut);
    const rayLen = Math.hypot(p[0] - camP[0], p[1] - camP[1], p[2] - camP[2]);
    return { hit: res.hit, t: res.hit ? Math.max(0.25, res.t - pushOut) : rayLen, rawT: rayLen, p };
  });
  const anyHit = hits.some((h) => h.hit);
  if (!anyHit) return rawPts;

  // Fill short misses between hits smoothly along depth `t` instead of snapping abruptly to z = 0
  const n = hits.length;
  const tVals = hits.map((h) => h.t);
  for (let i = 0; i < n; i++) {
    if (hits[i].hit) continue;
    let l = i - 1;
    while (l >= 0 && !hits[l].hit) l--;
    let r = i + 1;
    while (r < n && !hits[r].hit) r++;
    if (l >= 0 && r < n) {
      const f = (i - l) / (r - l);
      tVals[i] = tVals[l] + (tVals[r] - tVals[l]) * f;
    } else if (l >= 0) {
      const decay = Math.min(1, (i - l) / 4);
      tVals[i] = tVals[l] + (hits[i].rawT - tVals[l]) * decay;
    } else if (r < n) {
      const decay = Math.min(1, (r - i) / 4);
      tVals[i] = tVals[r] + (hits[i].rawT - tVals[r]) * decay;
    }
  }
  // Gently smooth depth profile along the stroke so uneven underlying clay never causes Z-kinks
  for (let pass = 0; pass < 2; pass++) {
    const next = tVals.slice();
    for (let i = 1; i < n - 1; i++) next[i] = tVals[i - 1] * 0.25 + tVals[i] * 0.5 + tVals[i + 1] * 0.25;
    for (let i = 1; i < n - 1; i++) tVals[i] = next[i];
  }
  return hits.map((h, i) => rayPointAt(camP, h.p, tVals[i]));
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// Per-island LRU cache so untouched sculptures take 0 ms when adding new separate pieces.
const islandCache = new Map();
const MAX_CACHE = 48;

self.onmessage = (e) => {
  const { reqId, strokes, sky } = e.data;
  const t0 = performance.now();

  const surfaceOps = [];

  const evalSurface = () => {
    let hasAdd = false;
    for (let i = 0; i < surfaceOps.length; i++) {
      if (surfaceOps[i].type === 'add') { hasAdd = true; break; }
    }
    if (!hasAdd) return null;
    const ops = surfaceOps.slice();
    return (x, y, z) => {
      let d = Infinity;
      for (let i = 0; i < ops.length; i++) {
        const item = ops[i], b = item.bb;
        if (item.type === 'add') {
          if (d > 0 && (x < b[0] - d || x > b[3] + d || y < b[1] - d || y > b[4] + d || z < b[2] - d || z > b[5] + d)) continue;
          const v = item.shape(x, y, z);
          d = d === Infinity ? v : smoothUnion(d, v, item.blendK);
        } else {
          if (d === Infinity) continue;
          const pad = item.k;
          if (x < b[0] - pad || x > b[3] + pad || y < b[1] - pad || y > b[4] + pad || z < b[2] - pad || z > b[5] + pad) continue;
          d = smoothCarve(d, item.shape(x, y, z), item.k);
        }
      }
      return d;
    };
  };

  // Connected clay islands: touching pieces (even of different colors!) merge into one smooth-blended
  // sculpture with organic pressed-clay junctions and smooth per-vertex color transitions.
  const islands = [];
  let seedBase = 1;

  for (const st of strokes) {
    if (!st || !Array.isArray(st.pts) || !st.pts.length) continue;
    const r = st.radius || 0.12;
    const camP = Array.isArray(st.cam) && st.cam.length === 3 ? st.cam : [0, 1.65, 5.36];

    if (st.tool === 'carve') {
      const baseSdf = evalSurface();
      const k = r * 0.32;
      const snapped = [];
      const arc = [0];
      let lastHitT = null;
      for (let i = 0; i < st.pts.length; i++) {
        const p = st.pts[i];
        if (i > 0) {
          const prev = st.pts[i - 1];
          arc.push(arc[i - 1] + Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]));
        }
        let cutIdx = -1;
        for (let j = i - 1; j >= 0; j--) {
          if (arc[i] - arc[j] >= r * 2.5) { cutIdx = j; break; }
        }
        let sdfForPt = baseSdf;
        if (baseSdf && cutIdx >= 1) {
          const segCount = cutIdx;
          sdfForPt = (x, y, z) => {
            let d = baseSdf(x, y, z);
            if (d === Infinity) return d;
            let selfD = Infinity;
            for (let m = 0; m < segCount; m++) {
              const v = capsuleDist(x, y, z, snapped[m], snapped[m + 1], r);
              if (v < selfD) selfD = v;
            }
            return smoothCarve(d, selfD, k);
          };
        }
        const res = snapPointToSurface(camP, p, sdfForPt, -r * 0.35);
        if (res.hit) {
          snapped.push(res.pt);
          lastHitT = res.t;
        } else if (lastHitT != null) {
          snapped.push(rayPointAt(camP, p, lastHitT + r * 0.35));
        } else {
          snapped.push(p);
        }
      }
      const shape = strokeToShape(st, snapped);
      if (!shape) continue;
      const bb = ptsBounds(snapped, r, 0.16);
      const sig = ['c', r, snapped];
      for (const isl of islands) {
        if (boxesOverlap(isl.bb, bb)) {
          isl.ops.push({ type: 'carve', shape, k });
          isl.sig.push(sig);
        }
      }
      surfaceOps.push({ type: 'carve', shape, bb, k });
      continue;
    }

    const col = st.color ?? 0xd9654b;
    let pts = st.pts;
    if (st.tool === 'coil' && surfaceOps.length > 0) {
      const sdfAll = evalSurface();
      pts = snapCoilSmoothly(camP, st.pts, sdfAll, r * 0.28);
    }

    const shape = strokeToShape(st, pts);
    if (!shape) continue;
    const bb = ptsBounds(pts, r, st.tool === 'blob' ? 0.28 : 0.18);
    const sameBlendK = Math.min(0.14, r * 0.7);
    const crossBlendK = Math.min(0.055, r * 0.36);
    const addOp = { type: 'add', shape, bb, color: col, rgb: hexToLinearRGB(col), r, sameBlendK, crossBlendK };
    const addSig = [st.tool, col, r, pts];

    // Merge all existing islands whose bounding boxes touch this stroke
    const touchIdx = [];
    for (let i = 0; i < islands.length; i++) {
      if (boxesOverlap(islands[i].bb, bb, crossBlendK)) touchIdx.push(i);
    }

    let target;
    if (touchIdx.length === 0) {
      target = { ops: [], sig: [sky ? 1 : 0], bb: null, seed: seedBase++, detail: st.active ? 28 : 44, colors: new Set() };
      islands.push(target);
    } else {
      target = islands[touchIdx[0]];
      for (let k = touchIdx.length - 1; k >= 1; k--) {
        const other = islands.splice(touchIdx[k], 1)[0];
        target.ops.push(...other.ops);
        target.sig.push(...other.sig.slice(1));
        target.bb = unionBounds(target.bb, other.bb);
        target.detail = Math.min(target.detail, other.detail);
        for (const c of other.colors) target.colors.add(c);
      }
    }

    target.ops.push(addOp);
    target.sig.push(addSig);
    target.bb = unionBounds(target.bb, bb);
    target.colors.add(col);
    if (st.active) target.detail = 28;

    surfaceOps.push({ type: 'add', shape, bb, color: col, blendK: crossBlendK });
  }

  const meshes = [];
  const transfer = [];

  for (const isl of islands) {
    const bb = isl.bb;
    const span = Math.max(bb[3] - bb[0], bb[4] - bb[1], bb[5] - bb[2]);
    const dynDetail = Math.max(18, Math.min(isl.detail, Math.round(125 / Math.max(1.4, span))));
    const key = JSON.stringify([isl.sig, dynDetail, isl.seed]);

    let cached = islandCache.get(key);
    if (!cached) {
      let f = null;
      let prevColor = null;
      const addOps = [];
      for (const item of isl.ops) {
        if (item.type === 'add') {
          if (!f) {
            f = item.shape;
          } else {
            const bk = item.color === prevColor ? item.sameBlendK : item.crossBlendK;
            f = op.blend(bk, f, item.shape);
          }
          prevColor = item.color;
          addOps.push(item);
        } else if (f) {
          f = op.carve(item.k, f, item.shape);
        }
      }
      if (!f) continue;

      const lumpy = handmade(f, { seed: isl.seed, size: 0.35, amount: 0.012 * 0.55, dents: 2, dentSize: 0.12, bounds: bb });
      // Gentle studio AO (0.42) keeps concave clay junctions warm and soft instead of black cracks
      const g = sculpt(lumpy, bb, { detail: dynDetail, maxSamples: 6.5e5, ao: 0.42, aoReach: 0.18, floor: sky ? 0 : null });
      const posArr = g.attributes.position.array;
      const nrmArr = g.attributes.normal.array;
      const idxArr = g.index.array;
      const colArr = g.attributes.color ? g.attributes.color.array : new Float32Array(posArr.length).fill(1);

      const singleColor = isl.colors.size === 1 ? addOps[0].color : null;
      if (singleColor === null && posArr.length > 0) {
        // Multi-color unified clay mesh: smoothly paint each vertex in chronological stroke order
        // so clay colors transition cleanly across the soft pressed-clay fillet with zero black seams!
        const cell = span / dynDetail;
        const band = Math.max(0.008, cell * 0.55);
        const vCount = posArr.length / 3;
        const firstRgb = addOps[0].rgb;
        for (let vi = 0; vi < vCount; vi++) {
          const i3 = vi * 3;
          const x = posArr[i3], y = posArr[i3 + 1], z = posArr[i3 + 2];
          let cr = firstRgb[0], cg = firstRgb[1], cb = firstRgb[2];
          let dPrev = addOps[0].shape(x, y, z);
          for (let oi = 1; oi < addOps.length; oi++) {
            const opItem = addOps[oi];
            const b = opItem.bb;
            let dCur;
            if (x < b[0] - band || x > b[3] + band || y < b[1] - band || y > b[4] + band || z < b[2] - band || z > b[5] + band) {
              dCur = 1e6;
            } else {
              dCur = opItem.shape(x, y, z);
            }
            if (dCur < dPrev + band + 0.012) {
              const w = smoothstep(band, -band, dCur - dPrev - 0.01);
              if (w > 0) {
                const rgb = opItem.rgb;
                cr += (rgb[0] - cr) * w;
                cg += (rgb[1] - cg) * w;
                cb += (rgb[2] - cb) * w;
              }
            }
            if (dCur < dPrev) dPrev = dCur;
          }
          colArr[i3] *= cr;
          colArr[i3 + 1] *= cg;
          colArr[i3 + 2] *= cb;
        }
      }

      cached = {
        color: singleColor ?? 0xffffff,
        pos: posArr,
        nrm: nrmArr,
        col: colArr,
        idx: idxArr,
      };
      if (islandCache.size >= MAX_CACHE) islandCache.delete(islandCache.keys().next().value);
      islandCache.set(key, cached);
    } else {
      islandCache.delete(key);
      islandCache.set(key, cached);
    }

    if (cached.pos.length === 0) continue;

    const pos = cached.pos.slice();
    const nrm = cached.nrm.slice();
    const col = cached.col ? cached.col.slice() : null;
    const idx = cached.idx.slice();
    transfer.push(pos.buffer, nrm.buffer, idx.buffer);
    if (col) transfer.push(col.buffer);
    meshes.push({ color: cached.color, pos, nrm, col, idx });
  }

  self.postMessage({ reqId, ms: +(performance.now() - t0).toFixed(1), meshes }, transfer);
};
