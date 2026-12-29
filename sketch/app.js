import * as THREE from 'three';
import { clay, claySet, setupRenderer, boil, hop, squash } from '../lib/claykit.js';
import { clayLens } from '../lib/claypost.js';

const COLORS = [
  ['#d9654b', 0xd9654b],
  ['#7ab855', 0x7ab855],
  ['#f3e3c3', 0xf3e3c3],
  ['#f0bc42', 0xf0bc42],
  ['#5fa8d3', 0x5fa8d3],
  ['#f28ca6', 0xf28ca6],
  ['#8a5a3c', 0x8a5a3c],
  ['#2b2930', 0x2b2930],
];

const HOME_DIST = 5.4;
const state = {
  strokes: [],
  redoStack: [],
  tool: 'coil',
  color: 0xd9654b,
  radius: 0.13,
  depth: 0,
  sky: true,
  animate: false,
  yaw: 0,
  pitch: 0.12,
  dist: HOME_DIST,
  tx: 0,
  ty: 1.0,
  tz: 0,
};

const canvasBox = document.getElementById('canvasBox');
const glCanvas = document.getElementById('glCanvas');
const inkCanvas = document.getElementById('inkCanvas');
const ctx = inkCanvas.getContext('2d');
const hint = document.getElementById('hint');
const latText = document.getElementById('latText');
const zoomBtn = document.getElementById('zoomBtn');
const undoBtn = document.getElementById('undoBtn');
const redoBtn = document.getElementById('redoBtn');
const skyBtn = document.getElementById('skyBtn');
const playBtn = document.getElementById('playBtn');
const sizeSlider = document.getElementById('sizeSlider');
const sizePreview = document.getElementById('sizePreview');

// --- Real-time Three.js + claySet + clayLens right in the browser! ---
const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: false, alpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(34, 1, 0.2, 80);
const set = claySet(scene, { backdrop: 0x9fd3ea, size: 8, back: 2.8, shadowSize: 4.5, light: 'morning' });
set.key.intensity = 2.35;
set.fill.intensity = 1.45;
set.rim.intensity = 1.05;
set.key.shadow.radius = 6;
set.key.shadow.normalBias = 0.035;
setupRenderer(renderer, set);
renderer.shadowMap.autoUpdate = false;
renderer.shadowMap.needsUpdate = true;

const world = new THREE.Group();
scene.add(world);
const rig = new THREE.Group();
world.add(rig);

let lens = null;
const backdropMeshes = set.root.children.filter((c) => c.isMesh);

function rebuildLens() {
  lens?.composer?.dispose?.();
  lens = clayLens(renderer, scene, camera, {
    focus: 0.5,
    band: 0.35,
    blur: 1.6,
    vignette: state.sky ? 0.16 : 0,
    grain: state.animate ? 0.008 : 0.015,
    clear: !state.sky,
    samples: 4,
  });
}

function applySkyState() {
  for (const m of backdropMeshes) m.visible = state.sky;
  if (state.sky) {
    renderer.setClearColor(0x9fd3ea, 1);
    scene.background = new THREE.Color(0x9fd3ea);
  } else {
    renderer.setClearColor(0x000000, 0);
    scene.background = null;
  }
  rebuildLens();
  renderer.shadowMap.needsUpdate = true;
}

function updateCamera() {
  const cp = Math.cos(state.pitch), sp = Math.sin(state.pitch);
  camera.position.set(
    state.tx + Math.sin(state.yaw) * cp * state.dist,
    state.ty + sp * state.dist,
    state.tz + Math.cos(state.yaw) * cp * state.dist,
  );
  camera.lookAt(state.tx, state.ty, state.tz);
  camera.updateMatrixWorld();
}

let dirtyRender = true;
let animFrame = 0;
let basePivot = { x: 0, y: 0, z: 0, hasGeo: false };

function renderOnce() {
  dirtyRender = false;
  updateCamera();
  if (state.animate && basePivot.hasGeo) {
    const t = (animFrame % 24) / 12;
    const a = ((t % 2) / 2) * Math.PI * 2;
    const h = hop(t, 2, 0.22);
    const breathe = 1 + 0.035 * Math.sin(a * 2);
    squash(world, h.s * breathe);
    world.position.set(basePivot.x + 0.04 * Math.sin(a), basePivot.y + h.y, basePivot.z);
    world.rotation.set(0.04 * Math.sin(a * 2 + 0.4), 0.16 * Math.sin(a), 0.07 * Math.sin(a + 0.6));
    boil(animFrame);
    renderer.shadowMap.needsUpdate = true;
  } else if (basePivot.hasGeo) {
    world.scale.set(1, 1, 1);
    world.position.set(basePivot.x, basePivot.y, basePivot.z);
    world.rotation.set(0, 0, 0);
  }
  if (lens) lens.render(animFrame);
  else renderer.render(scene, camera);
}

function scheduleDraw() {
  if (dirtyRender) return;
  dirtyRender = true;
  requestAnimationFrame(() => { if (dirtyRender) renderOnce(); });
}

function resizeCanvas() {
  const r = canvasBox.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width));
  const h = Math.max(1, Math.round(r.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  inkCanvas.width = Math.round(w * dpr);
  inkCanvas.height = Math.round(h * dpr);
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  if (!lens) applySkyState();
  else lens.setSize();
  renderOnce();
}

// --- Web Worker (WASM SIMD128) bridge with single-flight coalescing ---
const worker = new Worker('./sketch/sculpt-worker.js?v=3', { type: 'module' });
let workerBusy = false, workerPending = false, activeStroke = null, reqSeq = 0;

function clearRig() {
  while (rig.children.length) {
    const o = rig.children.pop();
    if (o.geometry) o.geometry.dispose();
    if (o.material) o.material.dispose();
  }
}

worker.onmessage = (e) => {
  const { ms, meshes } = e.data;
  workerBusy = false;

  clearRig();
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const m of meshes) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(m.pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(m.nrm, 3));
    if (m.col) g.setAttribute('color', new THREE.BufferAttribute(m.col, 3));
    g.setIndex(new THREE.BufferAttribute(m.idx, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    if (g.boundingBox && m.pos.length > 0) {
      const b = g.boundingBox;
      if (b.min.x < minX) minX = b.min.x; if (b.max.x > maxX) maxX = b.max.x;
      if (b.min.y < minY) minY = b.min.y; if (b.max.y > maxY) maxY = b.max.y;
      if (b.min.z < minZ) minZ = b.min.z; if (b.max.z > maxZ) maxZ = b.max.z;
    }
    const mat = clay(m.color, { scale: 3.5, vertexColors: Boolean(m.col) });
    const mesh = new THREE.Mesh(g, mat);
    mesh.castShadow = mesh.receiveShadow = true;
    rig.add(mesh);
  }

  if (Number.isFinite(minY)) {
    const cx = (minX + maxX) * 0.5, cz = (minZ + maxZ) * 0.5;
    basePivot = { x: cx, y: minY, z: cz, hasGeo: true };
    world.position.set(cx, minY, cz);
    rig.position.set(-cx, -minY, -cz);
  } else {
    basePivot = { x: 0, y: 0, z: 0, hasGeo: false };
    world.position.set(0, 0, 0);
    rig.position.set(0, 0, 0);
  }

  renderer.shadowMap.needsUpdate = true;
  renderOnce();
  latText.innerHTML = `<strong>${Math.round(ms)} ms</strong>`;

  if (!activeStroke && !workerPending) {
    activeInkPts = [];
    ctx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  }
  if (workerPending) requestSculpt();
};

function requestSculpt() {
  if (workerBusy) { workerPending = true; return; }
  workerBusy = true;
  workerPending = false;
  worker.postMessage({ reqId: ++reqSeq, strokes: state.strokes, sky: state.sky });
}

// --- Swatches & Controls ---
const pal = document.getElementById('palette');
COLORS.forEach(([hex, num], idx) => {
  const b = document.createElement('button');
  b.className = 'swatch' + (idx === 0 ? ' on' : '');
  b.style.background = hex;
  b.onclick = () => {
    state.color = num;
    pal.querySelectorAll('.swatch').forEach((el) => el.classList.remove('on'));
    b.classList.add('on');
    if (state.tool === 'orbit' || state.tool === 'carve') selectTool('coil');
  };
  pal.appendChild(b);
});

function selectTool(t) {
  state.tool = t;
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
}
document.querySelectorAll('[data-tool]').forEach((b) => { b.onclick = () => selectTool(b.dataset.tool); });

document.querySelectorAll('[data-depth]').forEach((b) => {
  b.onclick = () => {
    state.depth = Number(b.dataset.depth);
    document.querySelectorAll('[data-depth]').forEach((el) => el.classList.remove('on'));
    b.classList.add('on');
  };
});

let previewHide = null;
function showSizePreview() {
  const r = canvasBox.getBoundingClientRect();
  const fovRad = (34 * Math.PI) / 180;
  const pxPerUnit = r.height / (2 * Math.tan(fovRad * 0.5) * state.dist);
  const dia = Math.max(8, Math.min(r.width * 0.6, state.radius * 2 * pxPerUnit));
  sizePreview.style.width = `${dia}px`;
  sizePreview.style.height = `${dia}px`;
  sizePreview.classList.add('show');
  clearTimeout(previewHide);
  previewHide = setTimeout(() => sizePreview.classList.remove('show'), 450);
}
sizeSlider.addEventListener('input', () => {
  state.radius = Number(sizeSlider.value);
  showSizePreview();
});

function updateZoomLabel() {
  const z = HOME_DIST / state.dist;
  zoomBtn.textContent = `${z.toFixed(1)}×`;
  const moved = Math.abs(z - 1) > 0.05 || Math.abs(state.yaw) > 0.04 || Math.abs(state.pitch - 0.12) > 0.04 || Math.abs(state.tx) > 0.04 || Math.abs(state.ty - 1.0) > 0.04;
  zoomBtn.classList.toggle('moved', moved);
}
zoomBtn.onclick = () => {
  state.dist = HOME_DIST; state.yaw = 0; state.pitch = 0.12; state.tx = 0; state.ty = 1.0; state.tz = 0;
  updateZoomLabel();
  scheduleDraw();
};

skyBtn.onclick = () => {
  state.sky = !state.sky;
  skyBtn.classList.toggle('on', state.sky);
  hint.classList.toggle('on-sky', state.sky);
  applySkyState();
  renderer.shadowMap.needsUpdate = true;
  renderOnce();
  if (state.strokes.length) requestSculpt();
};

let playTimer = null;
function stopPlay() {
  if (!state.animate) return;
  state.animate = false;
  animFrame = 0;
  playBtn.classList.remove('on');
  playBtn.textContent = 'play';
  clearInterval(playTimer); playTimer = null;
  lens?.set({ grain: 0.015 });
  boil(0);
  renderer.shadowMap.needsUpdate = true;
  scheduleDraw();
}
playBtn.onclick = () => {
  if (state.animate) { stopPlay(); return; }
  state.animate = true;
  playBtn.classList.add('on');
  playBtn.textContent = 'stop';
  lens?.set({ grain: 0.008 });
  playTimer = setInterval(() => {
    animFrame = (animFrame + 1) % 24;
    renderOnce();
  }, 83);
  renderOnce();
};

function doUndo() {
  if (!state.strokes.length) return;
  state.redoStack.push(state.strokes.pop());
  updateMeta();
  requestSculpt();
}
function doRedo() {
  if (!state.redoStack.length) return;
  state.strokes.push(state.redoStack.pop());
  updateMeta();
  requestSculpt();
}
undoBtn.onclick = doUndo;
redoBtn.onclick = doRedo;

document.getElementById('clearBtn').onclick = () => {
  stopPlay();
  state.strokes = []; state.redoStack = [];
  state.dist = HOME_DIST; state.yaw = 0; state.pitch = 0.12; state.tx = 0; state.ty = 1.0; state.tz = 0;
  ctx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  hint.classList.remove('gone');
  updateZoomLabel();
  updateMeta();
  clearRig();
  basePivot = { x: 0, y: 0, z: 0, hasGeo: false };
  renderer.shadowMap.needsUpdate = true;
  renderOnce();
};

document.getElementById('saveBtn').onclick = () => {
  renderOnce();
  const a = document.createElement('a');
  a.href = glCanvas.toDataURL('image/png');
  a.download = 'clay-sketch.png';
  a.click();
};

function updateMeta() {
  undoBtn.disabled = state.strokes.length === 0;
  redoBtn.disabled = state.redoStack.length === 0;
  if (state.strokes.length > 0) hint.classList.add('gone');
}

// --- Camera Unprojection & Multi-Touch Gestures ---
function camBasis() {
  const sy = Math.sin(state.yaw), cy = Math.cos(state.yaw);
  const sp = Math.sin(state.pitch), cp = Math.cos(state.pitch);
  return {
    rx: cy, ry: 0, rz: -sy,
    ux: -sy * sp, uy: cp, uz: -cy * sp,
    fx: sy * cp, fy: sp, fz: cy * cp,
  };
}

function screenToWorld(u, v) {
  const aspect = camera.aspect;
  const fovRad = (34 * Math.PI) / 180;
  const depthFromCam = Math.max(1.0, state.dist - state.depth);
  const halfH = Math.tan(fovRad * 0.5) * depthFromCam;
  const halfW = halfH * aspect;
  const lx = (u * 2 - 1) * halfW;
  const ly = (1 - v * 2) * halfH;
  const b = camBasis();
  const zOff = state.depth;
  return [
    +(state.tx + lx * b.rx + ly * b.ux + b.fx * zOff).toFixed(4),
    +(state.ty + lx * b.ry + ly * b.uy + b.fy * zOff).toFixed(4),
    +(state.tz + lx * b.rz + ly * b.uz + b.fz * zOff).toFixed(4),
  ];
}

let activeInkPts = [];
function drawInkOverlay() {
  const dpr = inkCanvas.width / Math.max(1, inkCanvas.clientWidth);
  ctx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  if (activeInkPts.length === 0) return;
  ctx.save();
  ctx.strokeStyle = state.tool === 'carve' ? 'rgba(255,255,255,0.65)' : '#ffffff';
  ctx.lineWidth = 2.2 * dpr;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (state.tool === 'carve') ctx.setLineDash([5 * dpr, 5 * dpr]);
  ctx.beginPath();
  for (let i = 0; i < activeInkPts.length; i++) {
    const [u, v] = activeInkPts[i];
    const x = u * inkCanvas.width, y = v * inkCanvas.height;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
  const [lu, lv] = activeInkPts[activeInkPts.length - 1];
  const px = lu * inkCanvas.width, py = lv * inkCanvas.height;
  ctx.setLineDash([]);
  ctx.lineWidth = 1.2 * dpr;
  ctx.strokeStyle = '#ffffff';
  ctx.beginPath(); ctx.arc(px, py, 5 * dpr, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();
}

const pointers = new Map();
let pinch = null, orbitStart = null, strokeStartedAt = 0, lastLiveFire = 0;

function getUV(clientX, clientY) {
  const r = inkCanvas.getBoundingClientRect();
  return [
    Math.max(0, Math.min(1, (clientX - r.left) / r.width)),
    Math.max(0, Math.min(1, (clientY - r.top) / r.height)),
  ];
}

function startPinch() {
  if (activeStroke && (performance.now() - strokeStartedAt < 220 || activeStroke.pts.length <= 3)) {
    const idx = state.strokes.lastIndexOf(activeStroke);
    if (idx >= 0) state.strokes.splice(idx, 1);
    activeStroke = null;
    activeInkPts = [];
    ctx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
    updateMeta();
    requestSculpt();
  } else if (activeStroke) {
    activeStroke.active = false;
    activeStroke = null;
  }
  orbitStart = null;
  const [p1, p2] = [...pointers.values()];
  const span = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
  const midX = (p1.x + p2.x) * 0.5, midY = (p1.y + p2.y) * 0.5;
  pinch = {
    t0: performance.now(), moved: 0, span, midX, midY,
    dist: state.dist, tx: state.tx, ty: state.ty, tz: state.tz,
  };
}

inkCanvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  inkCanvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2) { startPinch(); return; }
  if (pointers.size > 2) return;

  if (state.tool === 'orbit') {
    orbitStart = { x: e.clientX, y: e.clientY, yaw: state.yaw, pitch: state.pitch };
    return;
  }
  const [u, v] = getUV(e.clientX, e.clientY);
  const wpt = screenToWorld(u, v);
  const b = camBasis();
  const cam = [
    +(state.tx + b.fx * state.dist).toFixed(4),
    +(state.ty + b.fy * state.dist).toFixed(4),
    +(state.tz + b.fz * state.dist).toFixed(4),
  ];
  const zoomScale = Math.max(0.65, Math.min(2.4, state.dist / HOME_DIST));
  activeInkPts = [[u, v]];
  activeStroke = {
    tool: state.tool,
    color: state.color,
    radius: +(state.radius * zoomScale).toFixed(4),
    cam,
    pts: [wpt],
    active: true,
  };
  strokeStartedAt = performance.now();
  state.redoStack = [];
  state.strokes.push(activeStroke);
  updateMeta();
  drawInkOverlay();
  lastLiveFire = performance.now();
  requestSculpt();
});

inkCanvas.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pinch && pointers.size >= 2) {
    e.preventDefault();
    const [p1, p2] = [...pointers.values()];
    const curSpan = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    const curMidX = (p1.x + p2.x) * 0.5, curMidY = (p1.y + p2.y) * 0.5;
    pinch.moved = Math.max(pinch.moved, Math.abs(curSpan - pinch.span), Math.hypot(curMidX - pinch.midX, curMidY - pinch.midY));

    state.dist = Math.max(2.2, Math.min(16.0, pinch.dist * (pinch.span / curSpan)));

    const r = inkCanvas.getBoundingClientRect();
    const fovRad = (34 * Math.PI) / 180;
    const worldPerPx = (2 * Math.tan(fovRad * 0.5) * state.dist) / Math.max(1, r.height);
    const dxW = -(curMidX - pinch.midX) * worldPerPx;
    const dyW = (curMidY - pinch.midY) * worldPerPx;
    const b = camBasis();
    state.tx = Math.max(-6, Math.min(6, pinch.tx + dxW * b.rx + dyW * b.ux));
    state.ty = Math.max(-2, Math.min(6, pinch.ty + dxW * b.ry + dyW * b.uy));
    state.tz = Math.max(-6, Math.min(6, pinch.tz + dxW * b.rz + dyW * b.uz));

    updateZoomLabel();
    scheduleDraw();
    return;
  }

  if (orbitStart && pointers.size === 1) {
    e.preventDefault();
    const dx = e.clientX - orbitStart.x, dy = e.clientY - orbitStart.y;
    state.yaw = orbitStart.yaw - dx * 0.011;
    state.pitch = Math.max(-0.65, Math.min(1.15, orbitStart.pitch + dy * 0.008));
    updateZoomLabel();
    scheduleDraw();
    return;
  }

  if (!activeStroke || pointers.size !== 1) return;
  e.preventDefault();
  const [u, v] = getUV(e.clientX, e.clientY);
  const last = activeInkPts[activeInkPts.length - 1];
  if (Math.hypot(u - last[0], v - last[1]) < 0.014) return;
  activeInkPts.push([u, v]);
  activeStroke.pts.push(screenToWorld(u, v));
  drawInkOverlay();
  if (performance.now() - lastLiveFire > 45) {
    lastLiveFire = performance.now();
    requestSculpt();
  }
});

function endPointer(e) {
  pointers.delete(e.pointerId);
  if (pinch && pointers.size < 2) {
    const wasTap = pinch.moved < 12 && (performance.now() - pinch.t0) < 260;
    pinch = null;
    if (wasTap) doUndo();
    return;
  }
  if (orbitStart && pointers.size === 0) { orbitStart = null; return; }
  if (activeStroke && pointers.size === 0) {
    activeStroke.active = false;
    activeStroke = null;
    requestSculpt();
  }
}
inkCanvas.addEventListener('pointerup', endPointer);
inkCanvas.addEventListener('pointercancel', endPointer);

inkCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  state.dist = Math.max(2.2, Math.min(16.0, state.dist * (1 + e.deltaY * 0.0015)));
  updateZoomLabel();
  scheduleDraw();
}, { passive: false });

document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('gesturechange', (e) => e.preventDefault());

resizeCanvas();
window.addEventListener('resize', resizeCanvas);
