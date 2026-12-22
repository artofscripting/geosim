// The 3D globe (SPEC §5.3): renderer, camera + orbit controls, displaced terrain mesh built on
// the shared geodesic grid, translucent water, atmosphere rim, starfield, picking, camera
// flights, screenshots and WebGL context-loss handling. Overlays live in overlays.js and are
// attached to `globe.overlayGroup`.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EARTH_RADIUS_KM, latLonToVec } from '../sim/grid.js';
import { seaIceFraction } from './colormaps.js';
import { mulberry32 } from '../sim/rng.js';
import {
  terrainVertex, terrainFragment, waterVertex, waterFragment, atmosphereVertex, atmosphereFragment,
  starsVertex, starsFragment, backgroundVertex, backgroundFragment,
} from './shaders.js';

const MIN_DISTANCE = 1.25;
const MAX_DISTANCE = 8;
const INITIAL_DISTANCE = 3.4;
/** Gap kept between land / sea-floor vertices and the water surface (avoids z-fighting). */
const WATER_GAP = 0.00028;
const ATMOSPHERE_SHELL = 1.075;
/** Field of view (degrees) across the smaller viewport dimension. */
const BASE_FOV = 35;

/** Thrown when no WebGL2 context can be created. */
export class WebGLUnavailableError extends Error {}

/** Returns true when the browser can create a WebGL2 context. */
export function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGL2RenderingContext && c.getContext('webgl2'));
  } catch {
    return false;
  }
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

/** Area-weighted vertex normals of an indexed triangle mesh (allocation-free). */
function computeNormals(pos, tris, out) {
  out.fill(0);
  for (let t = 0, n = tris.length; t < n; t += 3) {
    const a = tris[t] * 3, b = tris[t + 1] * 3, c = tris[t + 2] * 3;
    const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
    const e1x = pos[b] - ax, e1y = pos[b + 1] - ay, e1z = pos[b + 2] - az;
    const e2x = pos[c] - ax, e2y = pos[c + 1] - ay, e2z = pos[c + 2] - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    out[a] += nx; out[a + 1] += ny; out[a + 2] += nz;
    out[b] += nx; out[b + 1] += ny; out[b + 2] += nz;
    out[c] += nx; out[c + 1] += ny; out[c + 2] += nz;
  }
  for (let i = 0, n = out.length; i < n; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    out[i] /= l; out[i + 1] /= l; out[i + 2] /= l;
  }
}

function linearColor(hex) {
  return new THREE.Color(hex); // THREE.Color stores linear components for sRGB hex input
}

export class Globe {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{onContextLost?: () => void, onContextRestored?: () => void}} [hooks]
   */
  constructor(canvas, hooks = {}) {
    if (!webglAvailable()) throw new WebGLUnavailableError('WebGL2 is not available');
    this.canvas = canvas;
    this.hooks = hooks;
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    } catch (err) {
      throw new WebGLUnavailableError(err?.message || 'WebGL context creation failed');
    }
    this.renderer = renderer;
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.setClearColor(0x05080f, 1);
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(BASE_FOV, 1, 0.05, 300);
    const start = latLonToVec(20, 0);
    this.camera.position.set(start[0], start[1], start[2]).multiplyScalar(INITIAL_DISTANCE);
    this.camera.lookAt(0, 0, 0);
    this.scene.add(this.camera);

    const controls = new OrbitControls(this.camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.085;
    controls.enablePan = false;
    controls.minDistance = MIN_DISTANCE;
    controls.maxDistance = MAX_DISTANCE;
    controls.zoomSpeed = 0.9;
    controls.minPolarAngle = 0.06;
    controls.maxPolarAngle = Math.PI - 0.06;
    controls.autoRotateSpeed = 0.55;
    controls.addEventListener('change', () => this.requestRender());
    controls.addEventListener('start', () => { this._flight = null; }); // user input cancels a flight
    this.controls = controls;

    this.globeGroup = new THREE.Group();
    this.scene.add(this.globeGroup);
    /** Overlays (boundaries, arrows, markers...) are added here by overlays.js. */
    this.overlayGroup = new THREE.Group();
    this.overlayGroup.renderOrder = 10;
    this.scene.add(this.overlayGroup);

    this.exaggeration = 20;
    this.waterOpacity = 0.85;
    this.waterEnabled = true;
    this.waterAllowed = true;
    this.waterRadius = 1;
    this.grid = null;

    this._lighting = {
      uKeyDir: { value: new THREE.Vector3(-0.48, 0.5, 0.72).normalize() },
      uKeyIntensity: { value: 0.9 },
      uFillDir: { value: new THREE.Vector3(0.15, 0.35, 1).normalize() },
      uSkyColor: { value: linearColor('#5a6270') },
      uGroundColor: { value: linearColor('#1a2030') },
    };
    this._createBackground();
    this._createTerrainMaterial();
    this._createWaterMaterial();
    this._createAtmosphere();
    this._createStars();

    this._raycaster = new THREE.Raycaster();
    this._ndc = new THREE.Vector2();
    this._tmpV = new THREE.Vector3();
    this._tmpQ = new THREE.Quaternion();
    this._identityQ = new THREE.Quaternion();
    this._flight = null;
    this._dirty = true;
    this._continuous = 0;
    this._frameHooks = [];
    this._raf = 0;
    this._lastTime = 0;
    this._lost = false;
    this._pickHint = -1;
    this.time = 0;

    this._onResize = this._onResize.bind(this);
    this._resizeObserver = new ResizeObserver(this._onResize);
    this._resizeObserver.observe(canvas.parentElement || canvas);
    window.addEventListener('resize', this._onResize);
    this._onResize();
    this.camera.position.setLength(this.fitDistance());

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this._lost = true;
      this.hooks.onContextLost?.();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this._lost = false;
      this._markAllAttributesDirty();
      this.requestRender();
      this.hooks.onContextRestored?.();
    });

    this._frame = this._frame.bind(this);
    this._raf = requestAnimationFrame(this._frame);
  }

  // ------------------------------------------------------------------ setup

  _createBackground() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.background = new THREE.Mesh(geo, new THREE.ShaderMaterial({
      vertexShader: backgroundVertex,
      fragmentShader: backgroundFragment,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uResolution: { value: new THREE.Vector2(1, 1) },
        uC0: { value: linearColor('#142443') },
        uC1: { value: linearColor('#0b1528') },
        uC2: { value: linearColor('#070c18') },
        uC3: { value: linearColor('#05080f') },
      },
    }));
    this.background.frustumCulled = false;
    this.background.renderOrder = -100;
    this.scene.add(this.background);
  }

  _createTerrainMaterial() {
    this.terrainMaterial = new THREE.ShaderMaterial({
      vertexShader: terrainVertex,
      fragmentShader: terrainFragment,
      uniforms: {
        ...this._lighting,
        uHazeColor: { value: linearColor('#6fa8f0') },
        uHaze: { value: 0.34 },
      },
    });
  }

  _createWaterMaterial() {
    this.waterMaterial = new THREE.ShaderMaterial({
      vertexShader: waterVertex,
      fragmentShader: waterFragment,
      transparent: true,
      depthWrite: true,
      uniforms: {
        uRadius: { value: 1 },
        uOpacity: { value: this.waterOpacity },
        uIce: { value: 1 },
        uShallow: { value: linearColor('#2a88b2') },
        uDeep: { value: linearColor('#0b2a5c') },
        uRimColor: { value: linearColor('#9fd0ff') },
        uIceColor: { value: linearColor('#eef4fa') },
        uKeyDir: this._lighting.uKeyDir,
      },
    });
  }

  _createAtmosphere() {
    const geo = new THREE.SphereGeometry(ATMOSPHERE_SHELL, 96, 64);
    const mat = new THREE.ShaderMaterial({
      vertexShader: atmosphereVertex,
      fragmentShader: atmosphereFragment,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uShell: { value: ATMOSPHERE_SHELL },
        uIntensity: { value: 0.9 },
        uInner: { value: linearColor('#7ab4f5') },
        uOuter: { value: linearColor('#1c46a8') },
      },
    });
    this.atmosphere = new THREE.Mesh(geo, mat);
    this.atmosphere.renderOrder = 2;
    this.globeGroup.add(this.atmosphere);
  }

  _createStars() {
    const N = 2800;
    const rnd = mulberry32(0x5eed5);
    const pos = new Float32Array(N * 3);
    const size = new Float32Array(N);
    const col = new Float32Array(N * 3);
    const tints = ['#9bb8ff', '#c9d7ff', '#ffffff', '#fff3df', '#ffd9a8'].map((h) => new THREE.Color(h));
    for (let i = 0; i < N; i++) {
      const z = rnd() * 2 - 1, t = rnd() * Math.PI * 2, r = Math.sqrt(1 - z * z);
      pos[i * 3] = r * Math.cos(t) * 120; pos[i * 3 + 1] = z * 120; pos[i * 3 + 2] = r * Math.sin(t) * 120;
      const m = Math.pow(rnd(), 7); // most stars faint, a few bright
      size[i] = 1.1 + 3.4 * m;
      const b = 0.18 + 0.82 * Math.pow(rnd(), 2.5) * (0.5 + m);
      const c = tints[Math.min(tints.length - 1, Math.floor(rnd() * tints.length))];
      col[i * 3] = c.r * b; col[i * 3 + 1] = c.g * b; col[i * 3 + 2] = c.b * b;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    const mat = new THREE.ShaderMaterial({
      vertexShader: starsVertex,
      fragmentShader: starsFragment,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: { uPixelRatio: { value: this.renderer.getPixelRatio() }, uOpacity: { value: 1 } },
    });
    this.stars = new THREE.Points(geo, mat);
    this.stars.frustumCulled = false;
    this.stars.renderOrder = -10;
    this.scene.add(this.stars);
  }

  /**
   * (Re)build the terrain and water meshes for a grid.
   * @param {ReturnType<import('../sim/grid.js').createGrid>} grid
   */
  setGrid(grid) {
    if (this.grid === grid) return;
    this.grid = grid;
    const V = grid.count;
    this.positions = new Float32Array(V * 3);
    this.normals = new Float32Array(V * 3);
    this.colors = new Float32Array(V * 3).fill(0.05);
    this.emissive = new Float32Array(V * 3);
    /** Displayed radius of the top surface (terrain or water) per cell, for overlays. */
    this.cellRadius = new Float32Array(V).fill(1);
    this.waterAttr = new Float32Array(V * 2);
    this.positions.set(grid.pos);
    this.normals.set(grid.pos);
    this.seaIce = new Float32Array(V);
    for (let i = 0; i < V; i++) {
      const y = grid.pos[i * 3 + 1];
      this.seaIce[i] = seaIceFraction((Math.asin(Math.max(-1, Math.min(1, y))) * 180) / Math.PI);
    }

    if (this.terrain) {
      this.globeGroup.remove(this.terrain, this.water);
      this.terrain.geometry.dispose();
      this.water.geometry.dispose();
    }
    const index = new THREE.BufferAttribute(grid.tris, 1);
    const sphere = new THREE.Sphere(new THREE.Vector3(), 1.2);

    const tg = new THREE.BufferGeometry();
    tg.setIndex(index);
    this._posAttr = new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage);
    this._nrmAttr = new THREE.BufferAttribute(this.normals, 3).setUsage(THREE.DynamicDrawUsage);
    this._colAttr = new THREE.BufferAttribute(this.colors, 3).setUsage(THREE.DynamicDrawUsage);
    this._emiAttr = new THREE.BufferAttribute(this.emissive, 3).setUsage(THREE.DynamicDrawUsage);
    tg.setAttribute('position', this._posAttr);
    tg.setAttribute('normal', this._nrmAttr);
    tg.setAttribute('aColor', this._colAttr);
    tg.setAttribute('aEmissive', this._emiAttr);
    tg.boundingSphere = sphere;
    this.terrain = new THREE.Mesh(tg, this.terrainMaterial);
    this.terrain.renderOrder = 0;

    const wg = new THREE.BufferGeometry();
    wg.setIndex(index);
    wg.setAttribute('position', new THREE.BufferAttribute(grid.pos, 3));
    this._waterAttr = new THREE.BufferAttribute(this.waterAttr, 2).setUsage(THREE.DynamicDrawUsage);
    wg.setAttribute('aWater', this._waterAttr);
    wg.boundingSphere = sphere.clone();
    this.water = new THREE.Mesh(wg, this.waterMaterial);
    this.water.renderOrder = 1;
    this.water.visible = false;
    this._hasSurface = false; // water stays hidden until the terrain has been displaced once

    this.globeGroup.add(this.terrain, this.water);
    this._pickHint = -1;
    this.requestRender();
  }

  // ------------------------------------------------------------------ surface updates

  /**
   * Displace the terrain from the world's elevations and refresh the water attributes.
   * @param {import('./world.js').World} world
   */
  updateSurface(world) {
    if (!this.grid || world.count !== this.grid.count) return;
    const V = world.count;
    const pos = this.grid.pos;
    const P = this.positions;
    const elev = world.elev;
    const sea = world.seaLevel;
    const k = this.exaggeration / EARTH_RADIUS_KM;
    const rW = 1 + k * sea;
    const lo = rW - WATER_GAP, hi = rW + WATER_GAP;
    const showWater = this.waterEnabled && this.waterAllowed;
    const R = this.cellRadius;
    const W = this.waterAttr;
    const ice = this.seaIce;
    for (let i = 0; i < V; i++) {
      const e = elev[i];
      let r = 1 + k * e;
      if (e > sea) { if (r < hi) r = hi; } else if (r > lo) r = lo;
      const o = i * 3;
      P[o] = pos[o] * r; P[o + 1] = pos[o + 1] * r; P[o + 2] = pos[o + 2] * r;
      R[i] = showWater && r < rW ? rW : r;
      W[i * 2] = sea - e;
      W[i * 2 + 1] = ice[i];
    }
    computeNormals(P, this.grid.tris, this.normals);
    if (!this._hasSurface) {
      this._hasSurface = true;
      this.water.visible = this.waterEnabled && this.waterAllowed;
    }
    this.waterRadius = rW;
    this.waterMaterial.uniforms.uRadius.value = rW;
    this._posAttr.needsUpdate = true;
    this._nrmAttr.needsUpdate = true;
    this._waterAttr.needsUpdate = true;
    this.requestRender();
  }

  /** Call after writing `globe.colors` / `globe.emissive`. */
  colorsChanged() {
    this._colAttr.needsUpdate = true;
    this._emiAttr.needsUpdate = true;
    this.requestRender();
  }

  _markAllAttributesDirty() {
    for (const mesh of [this.terrain, this.water, this.stars, this.atmosphere]) {
      if (!mesh) continue;
      for (const attr of Object.values(mesh.geometry.attributes)) attr.needsUpdate = true;
      if (mesh.geometry.index) mesh.geometry.index.needsUpdate = true;
    }
  }

  // ------------------------------------------------------------------ settings

  setExaggeration(x) {
    this.exaggeration = Math.max(0, Math.min(80, +x || 0));
  }

  setWaterOpacity(a) {
    this.waterOpacity = Math.max(0, Math.min(1, +a));
    this.waterMaterial.uniforms.uOpacity.value = this.waterOpacity;
    this.requestRender();
  }

  /**
   * Water is drawn when enabled by the user and allowed by the view mode
   * (Terrain / Elevation). Sea ice is drawn in Terrain mode only.
   */
  setWater({ enabled = this.waterEnabled, allowed = this.waterAllowed, seaIce } = {}) {
    this.waterEnabled = !!enabled;
    this.waterAllowed = !!allowed;
    if (this.water) this.water.visible = this.waterEnabled && this.waterAllowed && this._hasSurface;
    if (seaIce !== undefined) this.waterMaterial.uniforms.uIce.value = seaIce ? 1 : 0;
    this.requestRender();
  }

  get waterVisible() {
    return !!this.water?.visible;
  }

  setAtmosphere(on) {
    this.atmosphere.visible = !!on;
    this.terrainMaterial.uniforms.uHaze.value = on ? 0.34 : 0;
    this.requestRender();
  }

  setStars(on) {
    this.stars.visible = !!on;
    this.requestRender();
  }

  setAutoRotate(on) {
    this.controls.autoRotate = !!on;
    this.requestRender();
  }

  // ------------------------------------------------------------------ frame loop

  /** Register a callback run every animation frame before rendering: (timeMs, dtSec) => void. */
  onFrame(fn) {
    this._frameHooks.push(fn);
  }

  /** Ask for a redraw on the next animation frame. */
  requestRender() {
    this._dirty = true;
  }

  /** Keep rendering every frame while `n > 0` holders want continuous animation. */
  setContinuous(key, on) {
    this._contKeys ??= new Set();
    if (on) this._contKeys.add(key); else this._contKeys.delete(key);
    this._continuous = this._contKeys.size;
    this.requestRender();
  }

  _frame(now) {
    this._raf = requestAnimationFrame(this._frame);
    const dt = this._lastTime ? Math.min(0.1, (now - this._lastTime) / 1000) : 0.016;
    this._lastTime = now;
    this.time = now / 1000;
    for (const fn of this._frameHooks) fn(now, dt);
    if (this._lost || !this.grid) return;

    if (this._flight) this._updateFlight(now);
    const dist = this.camera.position.length();
    this.controls.rotateSpeed = Math.max(0.12, Math.min(1.1, 0.42 * (dist - 1)));
    const moved = this.controls.update(dt);
    if (moved) this._dirty = true;
    if (this.controls.autoRotate || this._flight) this._dirty = true;

    if (!this._dirty && !this._continuous) return;
    this._dirty = false;
    this._render();
  }

  _render() {
    const dist = this.camera.position.length();
    const near = Math.max(0.004, (dist - 1.12) * 0.55);
    if (Math.abs(near - this.camera.near) > 1e-4) {
      this.camera.near = near;
      this.camera.updateProjectionMatrix();
    }
    this.onBeforeRender?.();
    this.renderer.render(this.scene, this.camera);
    this.onAfterRender?.();
  }

  _onResize() {
    const el = this.canvas.parentElement || this.canvas;
    const w = Math.max(1, el.clientWidth), h = Math.max(1, el.clientHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (this.renderer.getPixelRatio() !== dpr) {
      this.renderer.setPixelRatio(dpr);
      this.stars.material.uniforms.uPixelRatio.value = dpr;
    }
    this.renderer.setSize(w, h, false);
    this.background.material.uniforms.uResolution.value.set(w * dpr, h * dpr);
    this.camera.aspect = w / h;
    // The 35° field of view applies to the smaller viewport dimension, so the globe keeps the
    // same apparent size in portrait viewports (narrow screens, open drawer) as in landscape.
    this.camera.fov = this.camera.aspect >= 1
      ? BASE_FOV
      : (2 * Math.atan(Math.tan((BASE_FOV * Math.PI) / 360) / this.camera.aspect) * 180) / Math.PI;
    this.camera.updateProjectionMatrix();
    this.width = w;
    this.height = h;
    this.requestRender();
  }

  // ------------------------------------------------------------------ camera

  /**
   * Animate the camera to look at a point on the sphere (~0.8 s, eased).
   * @param {ArrayLike<number>} vec point (any length)
   * @param {{distance?: number, duration?: number, easeOut?: boolean}} [opts]
   */
  flyTo(vec, opts = {}) {
    const len = Math.hypot(vec[0], vec[1], vec[2]);
    if (!(len > 0)) return;
    const to = new THREE.Vector3(vec[0] / len, vec[1] / len, vec[2] / len);
    // Keep the camera off the exact poles (orbit controls use +Y as up).
    const maxY = Math.sin((82 * Math.PI) / 180);
    if (Math.abs(to.y) > maxY) {
      const h = Math.hypot(to.x, to.z);
      const ring = Math.sqrt(1 - maxY * maxY);
      const y = Math.sign(to.y) * maxY;
      if (h < 1e-9) to.set(ring, y, 0);
      else to.set((to.x / h) * ring, y, (to.z / h) * ring);
    }
    const fromDist = this.camera.position.length();
    const toDist = Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, opts.distance ?? fromDist));
    const from = this.camera.position.clone().normalize();
    this.controls._sphericalDelta?.set(0, 0, 0);
    this._flight = {
      t0: performance.now(),
      duration: opts.duration ?? 800,
      from,
      q: new THREE.Quaternion().setFromUnitVectors(from, to),
      fromDist,
      toDist,
      ease: opts.easeOut ? easeOutCubic : easeInOutCubic,
    };
    this.requestRender();
  }

  _updateFlight(now) {
    const f = this._flight;
    const t = Math.min(1, (now - f.t0) / f.duration);
    const e = f.ease(t);
    this._tmpQ.slerpQuaternions(this._identityQ, f.q, e);
    const d = f.fromDist + (f.toDist - f.fromDist) * e;
    this.camera.position.copy(f.from).applyQuaternion(this._tmpQ).multiplyScalar(d);
    this.camera.lookAt(0, 0, 0);
    if (t >= 1) this._flight = null;
  }

  /**
   * Camera distance at which the globe (with its atmosphere) fits the viewport with a margin:
   * about 3.4-3.7 on landscape viewports, farther on narrow ones.
   */
  fitDistance() {
    const halfV = (this.camera.fov * Math.PI) / 360;
    const halfH = Math.atan(Math.tan(halfV) * this.camera.aspect);
    const fit = 1 / Math.sin(0.9 * Math.min(halfV, halfH));
    return Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, Math.max(INITIAL_DISTANCE, fit)));
  }

  /** Short fly-in from afar to the initial view (used when the first world appears). */
  intro() {
    const from = latLonToVec(6, -42);
    this.camera.position.set(from[0], from[1], from[2]).multiplyScalar(Math.min(MAX_DISTANCE, this.fitDistance() * 1.8));
    this.camera.lookAt(0, 0, 0);
    this.flyTo(latLonToVec(20, 0), { distance: this.fitDistance(), duration: 2000, easeOut: true });
  }

  /** Reset to the initial view (lon 0, lat 20°N). */
  resetView() {
    this.flyTo(latLonToVec(20, 0), { distance: this.fitDistance(), duration: 900 });
  }

  /** Rotate the view by small latitude / longitude steps (keyboard navigation), animated. */
  nudge(dLatDeg, dLonDeg) {
    const p = this.camera.position;
    const len = p.length();
    const lat = Math.asin(Math.max(-1, Math.min(1, p.y / len))) * (180 / Math.PI);
    const lon = Math.atan2(-p.z, p.x) * (180 / Math.PI);
    const nextLat = Math.max(-80, Math.min(80, lat + dLatDeg));
    this.flyTo(latLonToVec(nextLat, lon + dLonDeg), { duration: 260, easeOut: true });
  }

  /** Zoom by a factor (<1 zooms in), animated. */
  zoomBy(factor) {
    const dir = this.camera.position.clone().normalize();
    this.flyTo([dir.x, dir.y, dir.z], { distance: this.camera.position.length() * factor, duration: 350 });
  }

  // ------------------------------------------------------------------ picking & projection

  /**
   * Analytic ray / unit-sphere intersection under a client-space point.
   * @returns {{cell:number, point:[number, number, number]}|null}
   */
  pick(clientX, clientY) {
    if (!this.grid) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    this._ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this._raycaster.setFromCamera(this._ndc, this.camera);
    const { origin: o, direction: d } = this._raycaster.ray;
    const b = o.dot(d);
    const c = o.lengthSq() - 1;
    const disc = b * b - c;
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    if (t < 0) return null;
    const x = o.x + d.x * t, y = o.y + d.y * t, z = o.z + d.z * t;
    const l = Math.hypot(x, y, z) || 1;
    const point = [x / l, y / l, z / l];
    const cell = this.grid.nearest(point[0], point[1], point[2], this._pickHint);
    this._pickHint = cell;
    return { cell, point };
  }

  /**
   * Project a world point to canvas CSS pixels. `facing` is p̂·C (>= 1 on the visible side).
   * @param {ArrayLike<number>} p world position
   * @param {{x:number, y:number, visible:boolean, facing?:number}} out
   */
  project(p, out) {
    const v = this._tmpV.set(p[0], p[1], p[2]);
    const cam = this.camera.position;
    const len = v.length() || 1;
    // Horizon test against the unit sphere: visible iff p̂ · C >= 1 (small tolerance).
    const facing = (v.x * cam.x + v.y * cam.y + v.z * cam.z) / len;
    v.project(this.camera);
    out.x = (v.x * 0.5 + 0.5) * this.width;
    out.y = (-v.y * 0.5 + 0.5) * this.height;
    out.facing = facing;
    out.visible = facing > 0.995 && v.z < 1;
    return out;
  }

  /** Top-surface radius (terrain or water) at a unit-sphere point, from the nearest cell. */
  surfaceRadiusAt(x, y, z) {
    if (!this.grid) return 1;
    const cell = this.grid.nearest(x, y, z);
    return this.cellRadius[cell];
  }

  // ------------------------------------------------------------------ screenshot

  /**
   * Render the current view supersampled (at least 2x) and return it as a PNG blob.
   * @param {{caption?: string, decorate?: (ctx: CanvasRenderingContext2D, scale: number) => void}} [opts]
   *   `decorate` draws extra 2D content (e.g. DOM labels) in CSS-pixel units times `scale`.
   * @returns {Promise<Blob>}
   */
  screenshot(opts = {}) {
    const renderer = this.renderer;
    const dpr = renderer.getPixelRatio();
    const maxSize = renderer.capabilities.maxTextureSize || 4096;
    const scale = Math.min(3, Math.max(2, dpr), maxSize / Math.max(this.width, this.height));
    renderer.setPixelRatio(scale);
    renderer.setSize(this.width, this.height, false);
    this.stars.material.uniforms.uPixelRatio.value = scale;
    this.background.material.uniforms.uResolution.value.set(this.width * scale, this.height * scale);
    let out;
    try {
      this._render();
      const src = this.canvas;
      out = document.createElement('canvas');
      out.width = src.width;
      out.height = src.height;
      const g = out.getContext('2d');
      g.drawImage(src, 0, 0);
      if (opts.decorate) {
        g.save();
        opts.decorate(g, scale);
        g.restore();
      }
      if (opts.caption) {
        g.textAlign = 'left';
        g.font = `500 ${Math.round(13 * scale)}px "Inter", system-ui, "Segoe UI", sans-serif`;
        g.fillStyle = 'rgba(226, 232, 240, 0.82)';
        g.textBaseline = 'bottom';
        g.fillText(opts.caption, Math.round(16 * scale), out.height - Math.round(14 * scale));
      }
    } catch (err) {
      return Promise.reject(err);
    } finally {
      renderer.setPixelRatio(dpr);
      this.stars.material.uniforms.uPixelRatio.value = dpr;
      this._onResize();
      this.requestRender();
    }
    return new Promise((resolve, reject) => {
      out.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Screenshot failed'))), 'image/png');
    });
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this._resizeObserver.disconnect();
    window.removeEventListener('resize', this._onResize);
    this.controls.dispose();
    this.renderer.dispose();
  }
}
