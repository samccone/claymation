// Dedicated Web Worker for WebAssembly SIMD128 SDF sculpting (avoids Chrome's 4 KB main-thread sync compile cap
// and keeps touch input, 60 fps orbit/pinch-zoom, and 12 fps stop-motion playback completely unblocked).
import { sd, op, sculpt, handmade } from './claykit-worker.js';

function strokeToShape(st, pts) {
  const r = st.radius || 0.12;
  if (!pts || pts.length === 0) return null;
  if (pts.length === 1) {
    const [x, y, z] = pts[0];
    return sd.sphere(x, y, z, r * 1.15);
  }
  if (st.tool === 'blob') {
    const step = Math.max(1, Math.floor(pts.length / 16));
    const sampled = [];
    for (let i = 0; i < pts.length; i += step) sampled.push(pts[i]);
    if (sampled[sampled.length - 1] !== pts[pts.length - 1]) sampled.push(pts[pts.length - 1]);
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const [x, y, z] of sampled) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
    const dx = (maxX - minX) * 0.5, dy = (maxY - minY) * 0.5, dz = (maxZ - minZ) * 0.5;
    const span = Math.max(dx, dy, dz);
    const spheres = sampled.map(([x, y, z]) => sd.sphere(x, y, z, r * 1.15));
    const endDist = Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1], pts[0][2] - pts[pts.length - 1][2]);
    if (span > r * 1.2 && endDist < span * 1.6) {
      spheres.push(sd.ellipsoid(cx, cy, cz, Math.max(r, dx * 0.85), Math.max(r, dy * 0.85), Math.max(r * 1.1, Math.min(dx, dy) * 0.65)));
    }
    return spheres.length === 1 ? spheres[0] : op.blend(r * 0.85, ...spheres);
  }
  return sd.coil(pts, r, r * 0.92);
}

function ptsBounds(pts, r, pad = 0.22) {
  const m = r * 1.5 + pad;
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

function boxesOverlap(a, b) {
  if (!a || !b) return false;
  return a[0] <= b[3] && a[3] >= b[0] && a[1] <= b[4] && a[4] >= b[1] && a[2] <= b[5] && a[5] >= b[2];
}

function smoothCarve(d1, rawB, k) {
  const d2 = -rawB;
  if (k === 0) return d1 > d2 ? d1 : d2;
  const h = Math.max(k - Math.abs(d1 - d2), 0) / k;
  return Math.max(d1, d2) + h * h * k * 0.25;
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

// Per-color-group LRU cache inside the worker so untouched colors take 0 ms when drawing new colors.
const groupCache = new Map();
const MAX_CACHE = 48;

self.onmessage = (e) => {
  const { reqId, strokes, sky } = e.data;
  const t0 = performance.now();

  const colorGroups = [];
  const colorMap = new Map();
  const surfaceOps = [];

  const evalSurface = (excludeColor = null) => {
    let hasAdd = false;
    for (let i = 0; i < surfaceOps.length; i++) {
      if (surfaceOps[i].type === 'add' && (excludeColor == null || surfaceOps[i].color !== excludeColor)) {
        hasAdd = true;
        break;
      }
    }
    if (!hasAdd) return null;
    const ops = surfaceOps.slice();
    return (x, y, z) => {
      let d = Infinity;
      for (let i = 0; i < ops.length; i++) {
        const item = ops[i], b = item.bb;
        if (item.type === 'add') {
          if (excludeColor != null && item.color === excludeColor) continue;
          if (d > 0 && (x < b[0] - d || x > b[3] + d || y < b[1] - d || y > b[4] + d || z < b[2] - d || z > b[5] + d)) continue;
          const v = item.shape(x, y, z);
          if (v < d) d = v;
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

  let seedBase = 1;
  for (const st of strokes) {
    if (!st || !Array.isArray(st.pts) || !st.pts.length) continue;
    const r = st.radius || 0.12;
    const camP = Array.isArray(st.cam) && st.cam.length === 3 ? st.cam : [0, 1.65, 5.36];

    if (st.tool === 'carve') {
      const baseSdf = evalSurface(null);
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
      for (const grp of colorGroups) {
        if (boxesOverlap(grp.bb, bb)) { grp.ops.push({ type: 'carve', shape, k }); grp.sig.push(sig); }
      }
      surfaceOps.push({ type: 'carve', shape, bb, k });
      continue;
    }

    const col = st.color ?? 0xd9654b;
    let pts = st.pts;
    let hitEarlierOtherColor = false;

    if (st.tool === 'coil' && surfaceOps.length > 0) {
      const sdfAll = evalSurface(null);
      const sdfOther = evalSurface(col);
      let hitsOther = 0;
      pts = st.pts.map((p) => {
        const res = snapPointToSurface(camP, p, sdfAll, r * 0.32);
        if (res.hit && sdfOther && sdfOther(res.pt[0], res.pt[1], res.pt[2]) < r * 1.4) hitsOther++;
        return res.pt;
      });
      hitEarlierOtherColor = hitsOther > 0;
    }

    const shape = strokeToShape(st, pts);
    if (!shape) continue;
    const bb = ptsBounds(pts, r, st.tool === 'blob' ? 0.25 : 0.16);

    if (hitEarlierOtherColor || st.tool === 'coil') {
      const sig = ['i', r, pts];
      const inlayK = Math.min(0.015, r * 0.15);
      for (const grp of colorGroups) {
        if (grp.color !== col && boxesOverlap(grp.bb, bb)) {
          grp.ops.push({ type: 'carve', shape, k: inlayK });
          grp.sig.push(sig);
        }
      }
    }

    let grp = colorMap.get(col);
    if (!grp) {
      grp = { color: col, ops: [], sig: [col, sky ? 1 : 0], bb: null, seed: seedBase++, detail: st.active ? 28 : 40 };
      colorMap.set(col, grp);
      colorGroups.push(grp);
    }
    grp.ops.push({ type: 'add', shape, r });
    grp.sig.push([st.tool, r, pts]);
    grp.bb = unionBounds(grp.bb, bb);
    if (st.active) grp.detail = 28;

    surfaceOps.push({ type: 'add', shape, bb, color: col });
  }

  const meshes = [];
  const transfer = [];
  for (const grp of colorGroups) {
    const bb = grp.bb;
    const span = Math.max(bb[3] - bb[0], bb[4] - bb[1], bb[5] - bb[2]);
    const dynDetail = Math.max(16, Math.min(grp.detail, Math.round(115 / Math.max(1.5, span))));
    const key = JSON.stringify([grp.sig, dynDetail, grp.seed]);

    let cached = groupCache.get(key);
    if (!cached) {
      let f = null;
      for (const item of grp.ops) {
        if (item.type === 'add') {
          f = f ? op.blend(Math.min(0.12, item.r * 0.55), f, item.shape) : item.shape;
        } else if (f) {
          f = op.carve(item.k, f, item.shape);
        }
      }
      if (!f) continue;
      const lumpy = handmade(f, { seed: grp.seed, size: 0.35, amount: 0.012 * 0.65, dents: 2, dentSize: 0.12, bounds: bb });
      const g = sculpt(lumpy, bb, { detail: dynDetail, maxSamples: 6e5, ao: 1, floor: sky ? 0 : null });
      cached = {
        pos: g.attributes.position.array,
        nrm: g.attributes.normal.array,
        col: g.attributes.color ? g.attributes.color.array : null,
        idx: g.index.array,
      };
      if (groupCache.size >= MAX_CACHE) groupCache.delete(groupCache.keys().next().value);
      groupCache.set(key, cached);
    } else {
      groupCache.delete(key);
      groupCache.set(key, cached);
    }

    if (cached.pos.length === 0) continue;

    // Clone copies for zero-copy transfer back to main thread while keeping cache intact
    const pos = cached.pos.slice();
    const nrm = cached.nrm.slice();
    const col = cached.col ? cached.col.slice() : null;
    const idx = cached.idx.slice();
    transfer.push(pos.buffer, nrm.buffer, idx.buffer);
    if (col) transfer.push(col.buffer);
    meshes.push({ color: grp.color, pos, nrm, col, idx });
  }

  self.postMessage({ reqId, ms: +(performance.now() - t0).toFixed(1), meshes }, transfer);
};
