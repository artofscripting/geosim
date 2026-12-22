// Globe overlays (SPEC §5.3): plate boundaries along Voronoi edges, velocity arrows,
// graticule, pulsing hotspot glows, the cross-section path with A/B labels, markers and the
// rift-tool preview.
//
// Every overlay is drawn without depth testing on top of the terrain and fades out at the
// horizon in its shader (a point p on the unit sphere is visible from camera C iff p̂·C >= 1),
// which keeps thin lines crisp over relief and water. Positions are lifted to the displayed
// surface radius (`globe.cellRadius`) so they follow the exaggerated relief.

import * as THREE from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { BOUNDARY, classifyBoundary } from '../sim/kinematics.js';
import { latLonToVec } from '../sim/grid.js';
import { hexToRgb, plateRgb, srgbToLinear } from './palette.js';

const HORIZON_GLSL = /* glsl */ `
float horizonFade(vec3 p) {
  float d = length(cameraPosition);
  return smoothstep(0.0, 0.035, dot(normalize(p), cameraPosition) / d - 1.0 / d);
}
`;

function linearRgb(hex) {
  const c = hexToRgb(hex);
  return [srgbToLinear(c[0]), srgbToLinear(c[1]), srgbToLinear(c[2])];
}

/** Boundary colours (the --convergent / --divergent / --transform variables of SPEC §5.2) by BOUNDARY type. */
export const BOUNDARY_COLORS = {
  [BOUNDARY.CONVERGENT]: '#f43f5e',
  [BOUNDARY.DIVERGENT]: '#22d3ee',
  [BOUNDARY.TRANSFORM]: '#a3e635',
};
const BOUNDARY_LIN = {
  [BOUNDARY.CONVERGENT]: linearRgb(BOUNDARY_COLORS[BOUNDARY.CONVERGENT]),
  [BOUNDARY.DIVERGENT]: linearRgb(BOUNDARY_COLORS[BOUNDARY.DIVERGENT]),
  [BOUNDARY.TRANSFORM]: linearRgb(BOUNDARY_COLORS[BOUNDARY.TRANSFORM]),
};

// ------------------------------------------------------------------ fat line layer

/** LineMaterial with per-segment alpha (`instanceAlpha`) and horizon fade, drawn on top. */
function createLineMaterial(linewidth, opacity = 1) {
  const material = new LineMaterial({
    linewidth, vertexColors: true, transparent: true, depthTest: false, depthWrite: false, opacity,
  });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace(
      'void main() {',
      `attribute float instanceAlpha;
varying float vAlphaMul;
${HORIZON_GLSL}
void main() {
  vAlphaMul = instanceAlpha * horizonFade( ( position.y < 0.5 ) ? instanceStart : instanceEnd );`,
    );
    shader.fragmentShader = shader.fragmentShader
      .replace('uniform float linewidth;', 'uniform float linewidth;\nvarying float vAlphaMul;')
      .replace('gl_FragColor = vec4( diffuseColor.rgb, alpha );', 'gl_FragColor = vec4( diffuseColor.rgb, alpha * vAlphaMul );');
  };
  material.customProgramCacheKey = () => 'geosim-overlay-line';
  return material;
}

/** A growable set of screen-space-width line segments with per-segment colour and alpha. */
class SegmentLayer {
  constructor(parent, { linewidth = 2, renderOrder = 10, capacity = 1024, opacity = 1 } = {}) {
    this.material = createLineMaterial(linewidth, opacity);
    this.count = 0;
    this.enabled = true;
    this.mesh = null;
    this.parent = parent;
    this.renderOrder = renderOrder;
    this._alloc(capacity);
  }

  _alloc(capacity) {
    const pos = new Float32Array(capacity * 6);
    const col = new Float32Array(capacity * 6);
    const alpha = new Float32Array(capacity);
    if (this.pos) {
      pos.set(this.pos.subarray(0, this.count * 6));
      col.set(this.col.subarray(0, this.count * 6));
      alpha.set(this.alpha.subarray(0, this.count));
    }
    this.capacity = capacity;
    this.pos = pos; this.col = col; this.alpha = alpha;
    const geo = new LineSegmentsGeometry();
    this.posBuf = new THREE.InstancedInterleavedBuffer(pos, 6, 1).setUsage(THREE.DynamicDrawUsage);
    this.colBuf = new THREE.InstancedInterleavedBuffer(col, 6, 1).setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr = new THREE.InstancedBufferAttribute(alpha, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('instanceStart', new THREE.InterleavedBufferAttribute(this.posBuf, 3, 0));
    geo.setAttribute('instanceEnd', new THREE.InterleavedBufferAttribute(this.posBuf, 3, 3));
    geo.setAttribute('instanceColorStart', new THREE.InterleavedBufferAttribute(this.colBuf, 3, 0));
    geo.setAttribute('instanceColorEnd', new THREE.InterleavedBufferAttribute(this.colBuf, 3, 3));
    geo.setAttribute('instanceAlpha', this.alphaAttr);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.5);
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(-1.5, -1.5, -1.5), new THREE.Vector3(1.5, 1.5, 1.5));
    geo.instanceCount = 0;
    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.mesh.geometry = geo;
    } else {
      this.mesh = new LineSegments2(geo, this.material);
      this.mesh.frustumCulled = false;
      this.mesh.renderOrder = this.renderOrder;
      this.mesh.visible = false;
      this.parent.add(this.mesh);
    }
  }

  begin() {
    this.count = 0;
  }

  /** Append a segment; colour is linear RGB (start = end). */
  add(ax, ay, az, bx, by, bz, r, g, b, a) {
    if (this.count >= this.capacity) this._alloc(this.capacity * 2);
    const n = this.count++;
    const p = this.pos, c = this.col, o = n * 6;
    p[o] = ax; p[o + 1] = ay; p[o + 2] = az; p[o + 3] = bx; p[o + 4] = by; p[o + 5] = bz;
    c[o] = r; c[o + 1] = g; c[o + 2] = b; c[o + 3] = r; c[o + 4] = g; c[o + 5] = b;
    this.alpha[n] = a;
  }

  end() {
    const n = this.count;
    const geo = this.mesh.geometry;
    geo.instanceCount = n;
    if (n > 0) {
      this.posBuf.clearUpdateRanges(); this.posBuf.addUpdateRange(0, n * 6); this.posBuf.needsUpdate = true;
      this.colBuf.clearUpdateRanges(); this.colBuf.addUpdateRange(0, n * 6); this.colBuf.needsUpdate = true;
      this.alphaAttr.clearUpdateRanges(); this.alphaAttr.addUpdateRange(0, n); this.alphaAttr.needsUpdate = true;
    }
    this.mesh.visible = this.enabled && n > 0;
  }

  setEnabled(on) {
    this.enabled = !!on;
    this.mesh.visible = this.enabled && this.count > 0;
  }
}

// ------------------------------------------------------------------ velocity arrows

const ARROW_VERTEX = /* glsl */ `
attribute vec2 aOffset;
attribute vec3 aOrigin;
attribute vec3 aDir;
attribute float aLen;
attribute vec3 aColor;
uniform float uWidth;
uniform float uOutline;
varying vec3 vColor;
varying float vFade;
${HORIZON_GLSL}
void main() {
  vec3 n = normalize(aOrigin);
  vec3 side = normalize(cross(n, aDir));
  float W = min(uWidth, aLen * 0.42);
  float along = position.x * aLen + position.z * W - 0.5 * aLen + aOffset.x * uOutline;
  float lateral = position.y * W + aOffset.y * uOutline;
  vec3 p = aOrigin + aDir * along + side * lateral;
  vColor = aColor;
  vFade = horizonFade(aOrigin) * step(1e-5, aLen);
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}
`;

const ARROW_FRAGMENT = /* glsl */ `
uniform vec3 uTint;
uniform float uTintMix;
uniform float uOpacity;
varying vec3 vColor;
varying float vFade;
void main() {
  if (vFade <= 0.001) discard;
  vec3 col = mix(vColor, uTint, uTintMix);
  gl_FragColor = vec4(col, vFade * uOpacity);
  #include <colorspace_fragment>
}
`;

function createArrowGlyph() {
  // position: x = 1 if the vertex sits at the arrow tip end (scaled by length), y = lateral and
  // z = along offset, both in width units. aOffset = outward direction for the outline pass.
  const s = 0.34;
  const verts = [
    [0, s, 0, -0.7, 0.7],      // 0 tail left
    [0, -s, 0, -0.7, -0.7],    // 1 tail right
    [1, -s, -1.9, 0, -1],      // 2 shaft end right
    [1, s, -1.9, 0, 1],        // 3 shaft end left
    [1, -1.05, -2.05, -0.45, -0.9], // 4 head right
    [1, 0, 0, 1, 0],           // 5 tip
    [1, 1.05, -2.05, -0.45, 0.9],   // 6 head left
  ];
  const position = new Float32Array(verts.length * 3);
  const offset = new Float32Array(verts.length * 2);
  verts.forEach((v, i) => {
    position.set(v.slice(0, 3), i * 3);
    offset.set(v.slice(3), i * 2);
  });
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geo.setAttribute('aOffset', new THREE.BufferAttribute(offset, 2));
  geo.setIndex([1, 2, 3, 1, 3, 0, 4, 5, 6]);
  return geo;
}

class VelocityArrows {
  constructor(parent) {
    this.parent = parent;
    this.glyph = createArrowGlyph();
    const common = {
      vertexShader: ARROW_VERTEX,
      fragmentShader: ARROW_FRAGMENT,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    };
    this.fillMaterial = new THREE.ShaderMaterial({
      ...common,
      uniforms: {
        uWidth: { value: 0.0088 }, uOutline: { value: 0 },
        uTint: { value: new THREE.Color('#ffffff') }, uTintMix: { value: 0.18 }, uOpacity: { value: 0.95 },
      },
    });
    this.outlineMaterial = new THREE.ShaderMaterial({
      ...common,
      uniforms: {
        uWidth: { value: 0.0088 }, uOutline: { value: 0.0036 },
        uTint: { value: new THREE.Color('#050912') }, uTintMix: { value: 1 }, uOpacity: { value: 0.6 },
      },
    });
    this.enabled = false;
    this.cells = new Int32Array(0);
    this.outline = null;
    this.fill = null;
  }

  /** Choose ~1 000 evenly spread cells (Fibonacci lattice snapped to the grid). */
  setGrid(grid) {
    const target = grid.count < 4000 ? 600 : 1000;
    const seen = new Set();
    const cells = [];
    const golden = Math.PI * (3 - Math.sqrt(5));
    let hint = -1;
    for (let i = 0; i < target; i++) {
      const y = 1 - (2 * (i + 0.5)) / target;
      const r = Math.sqrt(1 - y * y);
      const t = golden * i;
      hint = grid.nearest(r * Math.cos(t), y, r * Math.sin(t), hint);
      if (!seen.has(hint)) { seen.add(hint); cells.push(hint); }
    }
    this.cells = Int32Array.from(cells);
    const n = this.cells.length;
    this.origin = new Float32Array(n * 3);
    this.dir = new Float32Array(n * 3);
    this.len = new Float32Array(n);
    this.color = new Float32Array(n * 3);
    const geo = this.glyph.clone();
    geo.setAttribute('aOrigin', new THREE.InstancedBufferAttribute(this.origin, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aDir', new THREE.InstancedBufferAttribute(this.dir, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aLen', new THREE.InstancedBufferAttribute(this.len, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aColor', new THREE.InstancedBufferAttribute(this.color, 3).setUsage(THREE.DynamicDrawUsage));
    geo.instanceCount = n;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.5);
    if (this.fill) {
      this.parent.remove(this.outline, this.fill);
      this.fill.geometry.dispose();
    }
    this.geometry = geo;
    this.outline = new THREE.Mesh(geo, this.outlineMaterial);
    this.fill = new THREE.Mesh(geo, this.fillMaterial);
    for (const m of [this.outline, this.fill]) { m.frustumCulled = false; m.visible = this.enabled; }
    this.outline.renderOrder = 14;
    this.fill.renderOrder = 15;
    this.parent.add(this.outline, this.fill);
  }

  update(world, radius) {
    if (!this.geometry || !world.hasState) return;
    const pos = world.grid.pos;
    const omega = world.omegaTable;
    const tmp = [0, 0, 0];
    const cache = new Map();
    for (let a = 0; a < this.cells.length; a++) {
      const i = this.cells[a];
      const k = world.plateIndex(world.owner[i]);
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      const r = radius[i] + 0.0035;
      this.origin[a * 3] = x * r; this.origin[a * 3 + 1] = y * r; this.origin[a * 3 + 2] = z * r;
      if (k < 0) { this.len[a] = 0; continue; }
      const wx = omega[k * 3], wy = omega[k * 3 + 1], wz = omega[k * 3 + 2];
      const vx = wy * z - wz * y, vy = wz * x - wx * z, vz = wx * y - wy * x;
      const v = Math.hypot(vx, vy, vz);
      if (v < 1e-9) { this.len[a] = 0; continue; }
      const cmYr = (v * 6371) / 10;
      this.dir[a * 3] = vx / v; this.dir[a * 3 + 1] = vy / v; this.dir[a * 3 + 2] = vz / v;
      this.len[a] = Math.min(0.17, cmYr * 0.0115);
      let rgb = cache.get(k);
      if (!rgb) {
        plateRgb(world.plateHue(world.plates[k].id), 'base', tmp);
        rgb = [srgbToLinear(tmp[0]), srgbToLinear(tmp[1]), srgbToLinear(tmp[2])];
        cache.set(k, rgb);
      }
      this.color[a * 3] = rgb[0]; this.color[a * 3 + 1] = rgb[1]; this.color[a * 3 + 2] = rgb[2];
    }
    for (const name of ['aOrigin', 'aDir', 'aLen', 'aColor']) this.geometry.attributes[name].needsUpdate = true;
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (this.fill) { this.fill.visible = this.enabled; this.outline.visible = this.enabled; }
  }
}

// ------------------------------------------------------------------ hotspot glows

const GLOW_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uProj;
attribute float aSize;
attribute float aPhase;
varying float vFade;
varying float vPulse;
${HORIZON_GLSL}
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float pulse = 0.5 + 0.5 * sin(uTime * 2.4 + aPhase);
  gl_PointSize = clamp(aSize * (0.85 + 0.25 * pulse) * uProj / -mv.z, 8.0, 180.0);
  vFade = horizonFade(position);
  vPulse = pulse;
  gl_Position = projectionMatrix * mv;
}
`;

const GLOW_FRAGMENT = /* glsl */ `
uniform vec3 uCore;
uniform vec3 uHalo;
uniform float uOpacity;
varying float vFade;
varying float vPulse;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  if (r > 1.0 || vFade <= 0.001) discard;
  float halo = pow(1.0 - r, 2.0);
  float core = smoothstep(0.26, 0.0, r);
  float ring = smoothstep(0.08, 0.0, abs(r - (0.35 + 0.5 * vPulse))) * (1.0 - vPulse) * 0.6;
  vec3 col = uHalo * (halo * 0.95 + ring) + uCore * core * 1.3;
  gl_FragColor = vec4(col * vFade * uOpacity, 1.0);
  #include <colorspace_fragment>
}
`;

class HotspotGlows {
  constructor(parent) {
    this.capacity = 64;
    this.positions = new Float32Array(this.capacity * 3);
    this.sizes = new Float32Array(this.capacity);
    this.phases = new Float32Array(this.capacity);
    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.sizeAttr = new THREE.BufferAttribute(this.sizes, 1).setUsage(THREE.DynamicDrawUsage);
    this.phaseAttr = new THREE.BufferAttribute(this.phases, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('aSize', this.sizeAttr);
    geo.setAttribute('aPhase', this.phaseAttr);
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.5);
    this.material = new THREE.ShaderMaterial({
      vertexShader: GLOW_VERTEX,
      fragmentShader: GLOW_FRAGMENT,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 }, uProj: { value: 500 }, uOpacity: { value: 1 },
        uCore: { value: new THREE.Color('#fff4c2') }, uHalo: { value: new THREE.Color('#ff7a1a') },
      },
    });
    this.points = new THREE.Points(geo, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 16;
    this.points.visible = false;
    this.count = 0;
    this.enabled = false;
    this.forced = false;
    parent.add(this.points);
  }

  update(world, globe) {
    const hs = world.hotspots || [];
    const n = Math.min(this.capacity, hs.length);
    for (let i = 0; i < n; i++) {
      const h = hs[i];
      const p = h.pos || [0, 1, 0];
      const l = Math.hypot(p[0], p[1], p[2]) || 1;
      const x = p[0] / l, y = p[1] / l, z = p[2] / l;
      const r = globe.surfaceRadiusAt(x, y, z) + 0.004;
      this.positions[i * 3] = x * r; this.positions[i * 3 + 1] = y * r; this.positions[i * 3 + 2] = z * r;
      const radius = Number.isFinite(h.radius) && h.radius > 0 ? h.radius : 0.025;
      const strength = Number.isFinite(h.strength) ? h.strength : 1;
      this.sizes[i] = Math.max(0.05, radius * 4.2) * (0.75 + 0.35 * Math.min(2, strength));
      this.phases[i] = ((h.id ?? i) * 2.399) % 6.283;
    }
    this.count = n;
    this.points.geometry.setDrawRange(0, n);
    this.posAttr.needsUpdate = true;
    this.sizeAttr.needsUpdate = true;
    this.phaseAttr.needsUpdate = true;
    this._syncVisible();
  }

  setEnabled(on) { this.enabled = !!on; this._syncVisible(); }
  setForced(on) { this.forced = !!on; this._syncVisible(); }
  get visible() { return this.points.visible; }

  _syncVisible() {
    this.points.visible = (this.enabled || this.forced) && this.count > 0;
  }

  frame(time, camera, height, pixelRatio) {
    const u = this.material.uniforms;
    u.uTime.value = time;
    u.uProj.value = (height * pixelRatio) / (2 * Math.tan((camera.fov * Math.PI) / 360));
  }
}

// ------------------------------------------------------------------ markers

const MARKER_VERTEX = /* glsl */ `
uniform float uPixelRatio;
attribute float aSize;
attribute float aKind;
attribute vec3 aColor;
varying vec3 vColor;
varying float vKind;
varying float vFade;
${HORIZON_GLSL}
void main() {
  vColor = aColor;
  vKind = aKind;
  vFade = horizonFade(position);
  gl_PointSize = aSize * uPixelRatio;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const MARKER_FRAGMENT = /* glsl */ `
varying vec3 vColor;
varying float vKind;
varying float vFade;
float band(float r, float a, float b, float aa) {
  return smoothstep(a - aa, a + aa, r) * (1.0 - smoothstep(b - aa, b + aa, r));
}
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  if (r > 1.0 || vFade <= 0.001) discard;
  float aa = fwidth(r) * 0.75;
  vec3 col;
  float a;
  if (vKind < 0.5) {
    // ring with a centre dot (selection)
    float ring = band(r, 0.58, 0.8, aa);
    float shadow = band(r, 0.48, 0.92, aa);
    float centre = 1.0 - smoothstep(0.16 - aa, 0.16 + aa, r);
    col = mix(vec3(0.02, 0.04, 0.08), vColor, max(ring, centre));
    a = max(shadow * 0.55, max(ring, centre));
  } else {
    // filled dot with a white rim (hover / endpoints)
    float fill = 1.0 - smoothstep(0.5 - aa, 0.5 + aa, r);
    float rim = band(r, 0.5, 0.72, aa);
    float shadow = 1.0 - smoothstep(0.86 - aa, 0.86 + aa, r);
    col = fill > 0.5 ? vColor : (rim > 0.01 ? vec3(1.0) : vec3(0.02, 0.04, 0.08));
    a = max(max(fill, rim), shadow * 0.5);
  }
  gl_FragColor = vec4(col, a * vFade);
  #include <colorspace_fragment>
}
`;

class MarkerLayer {
  constructor(parent) {
    this.capacity = 16;
    this.positions = new Float32Array(this.capacity * 3);
    this.sizes = new Float32Array(this.capacity);
    this.kinds = new Float32Array(this.capacity);
    this.colors = new Float32Array(this.capacity * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aKind', new THREE.BufferAttribute(this.kinds, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aColor', new THREE.BufferAttribute(this.colors, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.5);
    this.material = new THREE.ShaderMaterial({
      vertexShader: MARKER_VERTEX,
      fragmentShader: MARKER_FRAGMENT,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { uPixelRatio: { value: 1 } },
    });
    this.points = new THREE.Points(geo, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 30;
    parent.add(this.points);
    /** @type {Map<string, {pos:number[], color:number[], size:number, kind:number}>} */
    this.markers = new Map();
  }

  /** Set (or clear with null) a named marker at a unit-sphere point. */
  set(name, point, { color = '#38bdf8', size = 22, kind = 'ring' } = {}) {
    if (!point) this.markers.delete(name);
    else this.markers.set(name, { pos: [point[0], point[1], point[2]], color: linearRgb(color), size, kind: kind === 'ring' ? 0 : 1 });
  }

  /** Re-lift markers to the current surface and upload. */
  refresh(globe) {
    let n = 0;
    for (const m of this.markers.values()) {
      if (n >= this.capacity) break;
      const [x, y, z] = m.pos;
      const l = Math.hypot(x, y, z) || 1;
      const r = globe.surfaceRadiusAt(x / l, y / l, z / l) + 0.003;
      this.positions[n * 3] = (x / l) * r; this.positions[n * 3 + 1] = (y / l) * r; this.positions[n * 3 + 2] = (z / l) * r;
      this.sizes[n] = m.size;
      this.kinds[n] = m.kind;
      this.colors.set(m.color, n * 3);
      n++;
    }
    const geo = this.points.geometry;
    geo.setDrawRange(0, n);
    for (const a of Object.values(geo.attributes)) a.needsUpdate = true;
    this.points.visible = n > 0;
  }
}

// ------------------------------------------------------------------ DOM labels

class LabelLayer {
  constructor(container) {
    this.container = container;
    this.labels = new Map();
    this._p = { x: 0, y: 0, visible: false };
  }

  /**
   * Set (or remove with a null point) a named label.
   * @param {'pin'|'text'} [kind] 'pin' = round badge on a stem (A/B), 'text' = plain caption
   */
  set(name, point, text, kind = 'pin') {
    let l = this.labels.get(name);
    if (!point) {
      if (l) { l.el.remove(); this.labels.delete(name); }
      return;
    }
    if (!l) {
      const el = document.createElement('div');
      el.className = `globe-label globe-label--${kind}`;
      el.setAttribute('aria-hidden', 'true');
      this.container.appendChild(el);
      l = { el, kind, pos: [0, 0, 0] };
      this.labels.set(name, l);
    }
    if (l.el.textContent !== text) l.el.textContent = text;
    const len = Math.hypot(point[0], point[1], point[2]) || 1;
    l.pos[0] = point[0] / len; l.pos[1] = point[1] / len; l.pos[2] = point[2] / len;
  }

  /** Remove every label whose name starts with a prefix. */
  clear(prefix) {
    for (const name of [...this.labels.keys()]) if (name.startsWith(prefix)) this.set(name, null);
  }

  /** Draw the visible labels into a 2D context (for screenshots); coordinates are CSS px * scale. */
  draw(ctx, globe, scale) {
    const p = { x: 0, y: 0, visible: false };
    for (const l of this.labels.values()) {
      const r = globe.surfaceRadiusAt(l.pos[0], l.pos[1], l.pos[2]) + 0.004;
      globe.project([l.pos[0] * r, l.pos[1] * r, l.pos[2] * r], p);
      if (!p.visible) continue;
      if (l.kind === 'text') {
        ctx.font = `650 ${Math.round(10.5 * scale)}px "Inter", system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 3 * scale;
        ctx.strokeStyle = 'rgba(3, 8, 18, 0.75)';
        const text = l.el.textContent.toUpperCase();
        ctx.strokeText(text, p.x * scale, p.y * scale);
        ctx.fillStyle = 'rgba(241, 245, 249, 0.95)';
        ctx.fillText(text, p.x * scale, p.y * scale);
        continue;
      }
      const x = p.x * scale, y = (p.y - 22) * scale, rad = 10 * scale;
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(x - scale, y + rad, 2 * scale, 12 * scale);
      ctx.beginPath();
      ctx.arc(x, y, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 2 * scale;
      ctx.strokeStyle = 'rgba(3, 18, 31, 0.85)';
      ctx.stroke();
      ctx.fillStyle = '#03121f';
      ctx.font = `700 ${Math.round(11 * scale)}px "Inter", system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(l.el.textContent, x, y + 0.5 * scale);
    }
  }

  update(globe) {
    for (const l of this.labels.values()) {
      const r = globe.surfaceRadiusAt(l.pos[0], l.pos[1], l.pos[2]) + 0.004;
      const p = globe.project([l.pos[0] * r, l.pos[1] * r, l.pos[2] * r], this._p);
      let opacity = 0;
      if (p.visible) {
        l.el.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px)`;
        // captions fade in from the limb; pins are either shown or hidden
        opacity = l.kind === 'text' ? Math.min(1, Math.max(0, (p.facing - 1.05) / 0.35)) : 1;
      }
      const o = opacity.toFixed(2);
      if (l.el.style.opacity !== o) l.el.style.opacity = o;
    }
  }
}

// ------------------------------------------------------------------ overlay manager

const PATH_COLOR = linearRgb('#38bdf8');
const PATH_SHADOW = linearRgb('#020617');
const RIFT_COLOR = linearRgb('#f59e0b');
const GRATICULE_COLOR = linearRgb('#cbd5e1');

export class Overlays {
  /**
   * @param {import('./globe.js').Globe} globe
   * @param {HTMLElement} labelContainer element (inside the viewport) for DOM labels
   */
  constructor(globe, labelContainer) {
    this.globe = globe;
    const parent = globe.overlayGroup;
    this.graticule = new SegmentLayer(parent, { linewidth: 1, renderOrder: 11, capacity: 2048 });
    this.boundaries = new SegmentLayer(parent, { linewidth: 2.1, renderOrder: 12, capacity: 8192 });
    this.arrows = new VelocityArrows(parent);
    this.hotspots = new HotspotGlows(parent);
    this.riftLine = new SegmentLayer(parent, { linewidth: 2.4, renderOrder: 20, capacity: 1024 });
    this.pathShadow = new SegmentLayer(parent, { linewidth: 6, renderOrder: 21, capacity: 1024 });
    this.pathLine = new SegmentLayer(parent, { linewidth: 3, renderOrder: 22, capacity: 1024 });
    this.markers = new MarkerLayer(parent);
    this.labels = new LabelLayer(labelContainer);
    this.world = null;
    this.path = null;
    this.rift = null;
    this._buildGraticule();
    this.graticule.setEnabled(false);
  }

  setGrid(grid) {
    this.arrows.setGrid(grid);
  }

  /** Show / hide an overlay: 'boundaries' | 'arrows' | 'hotspots' | 'graticule'. */
  setVisible(name, on) {
    switch (name) {
      case 'boundaries': this.boundaries.setEnabled(on); break;
      case 'arrows': this.arrows.setEnabled(on); break;
      case 'hotspots': this.hotspots.setEnabled(on); break;
      case 'graticule': this.graticule.setEnabled(on); break;
      default: return;
    }
    this._syncContinuous();
    this.globe.requestRender();
  }

  /** While the hotspot tool is active the glows are shown even if the overlay is off. */
  setHotspotsForced(on) {
    this.hotspots.setForced(on);
    this._syncContinuous();
    this.globe.requestRender();
  }

  _syncContinuous() {
    this.globe.setContinuous('hotspots', this.hotspots.visible);
  }

  /** Refresh state-dependent overlays after the surface was updated. */
  update(world) {
    this.world = world;
    if (!world.hasState) return;
    this._updateBoundaries(world);
    this.arrows.update(world, this.globe.cellRadius);
    this.hotspots.update(world, this.globe);
    this._syncContinuous();
    this.refreshGeometry();
  }

  /** Re-lift the path, rift preview and markers (after relief or water changes). */
  refreshGeometry() {
    this._drawPath();
    this._drawRift();
    this.markers.refresh(this.globe);
    this.globe.requestRender();
  }

  /**
   * Boundary segments along Voronoi edges, coloured with `classifyBoundary`.
   *
   * Grid edges zigzag, so the direction between the two cells of a single edge is a noisy
   * estimate of the boundary normal (neighbouring edges would alternate between convergent,
   * divergent and transform). Each edge's normal is therefore averaged over neighbouring
   * boundary edges of the same plate pair (edges sharing a triangle, a few iterations) before
   * it is classified; the classification itself is the shared `classifyBoundary`. The drawn
   * polylines follow the Voronoi edges with their stair-steps lightly smoothed.
   */
  _updateBoundaries(world) {
    const layer = this.boundaries;
    const grid = world.grid;
    const { edgeA, edgeB, edgeT0, edgeT1, triCenter, tris, pos } = grid;
    const R = this.globe.cellRadius;
    const owner = world.owner;
    const omega = world.omegaTable;
    const pIndex = world.plateIndexTable;
    const s = this._boundaryScratch(grid);

    // 1. collect boundary edges with a normal oriented from the lower to the higher plate id
    let n = 0;
    for (let e = 0, E = grid.edgeCount; e < E; e++) {
      const a = edgeA[e], b = edgeB[e];
      const oa = owner[a], ob = owner[b];
      if (oa === ob || oa <= 0 || ob <= 0) continue;
      if (pIndex[oa] < 0 || pIndex[ob] < 0) continue;
      if (n >= s.capacity) s.grow(n * 2);
      const lo = oa < ob ? a : b, hi = oa < ob ? b : a;
      let mx = pos[a * 3] + pos[b * 3], my = pos[a * 3 + 1] + pos[b * 3 + 1], mz = pos[a * 3 + 2] + pos[b * 3 + 2];
      const ml = Math.sqrt(mx * mx + my * my + mz * mz) || 1;
      mx /= ml; my /= ml; mz /= ml;
      let dx = pos[hi * 3] - pos[lo * 3], dy = pos[hi * 3 + 1] - pos[lo * 3 + 1], dz = pos[hi * 3 + 2] - pos[lo * 3 + 2];
      const dm = dx * mx + dy * my + dz * mz;
      dx -= dm * mx; dy -= dm * my; dz -= dm * mz;
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      s.edge[n] = e;
      s.pair[n] = Math.min(oa, ob) * 32768 + Math.max(oa, ob);
      s.mid[n * 3] = mx; s.mid[n * 3 + 1] = my; s.mid[n * 3 + 2] = mz;
      s.dirA[n * 3] = dx / dl; s.dirA[n * 3 + 1] = dy / dl; s.dirA[n * 3 + 2] = dz / dl;
      s.link(edgeT0[e], n);
      s.link(edgeT1[e], n);
      n++;
    }

    // 2. smooth the normals along each boundary (neighbours share a triangle and a plate pair)
    let src = s.dirA, dst = s.dirB;
    for (let iter = 0; iter < 3; iter++) {
      for (let k = 0; k < n; k++) {
        let x = src[k * 3], y = src[k * 3 + 1], z = src[k * 3 + 2];
        const e = s.edge[k], pk = s.pair[k];
        for (let side = 0; side < 2; side++) {
          const t = side === 0 ? edgeT0[e] : edgeT1[e];
          for (let q = t * 3; q < t * 3 + 3; q++) {
            const j = s.tri[q];
            if (j < 0 || j === k || s.pair[j] !== pk) continue;
            x += src[j * 3]; y += src[j * 3 + 1]; z += src[j * 3 + 2];
          }
        }
        const mx = s.mid[k * 3], my = s.mid[k * 3 + 1], mz = s.mid[k * 3 + 2];
        const dm = x * mx + y * my + z * mz;
        x -= dm * mx; y -= dm * my; z -= dm * mz;
        const l = Math.sqrt(x * x + y * y + z * z);
        if (l > 1e-9) { dst[k * 3] = x / l; dst[k * 3 + 1] = y / l; dst[k * 3 + 2] = z / l; }
        else { dst[k * 3] = src[k * 3]; dst[k * 3 + 1] = src[k * 3 + 1]; dst[k * 3 + 2] = src[k * 3 + 2]; }
      }
      const tmp = src; src = dst; dst = tmp;
    }

    // 3. round the hexagonal stair-steps of the polylines: Laplacian smoothing of the boundary
    //    vertices (triangle centres) that join exactly two segments; junctions stay put
    const tri = s.tri;
    const vp = s.vertPos, vq = s.vertTmp, vr = s.vertRad;
    let nv = 0;
    for (let k = 0; k < n; k++) {
      const e = s.edge[k];
      for (let side = 0; side < 2; side++) {
        const t = side === 0 ? edgeT0[e] : edgeT1[e];
        if (s.vertMark[t] === s.stamp) continue;
        s.vertMark[t] = s.stamp;
        s.verts[nv++] = t;
        vp[t * 3] = triCenter[t * 3]; vp[t * 3 + 1] = triCenter[t * 3 + 1]; vp[t * 3 + 2] = triCenter[t * 3 + 2];
        vr[t] = Math.max(R[tris[t * 3]], R[tris[t * 3 + 1]], R[tris[t * 3 + 2]]);
      }
    }
    for (let iter = 0; iter < 2; iter++) {
      for (let q = 0; q < nv; q++) {
        const t = s.verts[q];
        const o = t * 3;
        const k0 = tri[o], k1 = tri[o + 1];
        if (k0 < 0 || k1 < 0 || tri[o + 2] >= 0) { vq[o] = vp[o]; vq[o + 1] = vp[o + 1]; vq[o + 2] = vp[o + 2]; continue; }
        const e0 = s.edge[k0], e1 = s.edge[k1];
        const n0 = edgeT0[e0] === t ? edgeT1[e0] : edgeT0[e0];
        const n1 = edgeT0[e1] === t ? edgeT1[e1] : edgeT0[e1];
        let x = 0.5 * vp[o] + 0.25 * (vp[n0 * 3] + vp[n1 * 3]);
        let y = 0.5 * vp[o + 1] + 0.25 * (vp[n0 * 3 + 1] + vp[n1 * 3 + 1]);
        let z = 0.5 * vp[o + 2] + 0.25 * (vp[n0 * 3 + 2] + vp[n1 * 3 + 2]);
        const l = Math.sqrt(x * x + y * y + z * z) || 1;
        vq[o] = x / l; vq[o + 1] = y / l; vq[o + 2] = z / l;
      }
      for (let q = 0; q < nv; q++) {
        const o = s.verts[q] * 3;
        vp[o] = vq[o]; vp[o + 1] = vq[o + 1]; vp[o + 2] = vq[o + 2];
      }
    }
    s.stamp++;

    // 4. classify with the smoothed normal and draw
    const wa = new Float64Array(3), wb = new Float64Array(3);
    const lift = 0.0016, h = 1e-3;
    layer.begin();
    for (let k = 0; k < n; k++) {
      const e = s.edge[k];
      const loId = (s.pair[k] / 32768) | 0, hiId = s.pair[k] % 32768;
      const ka = pIndex[loId], kb = pIndex[hiId];
      wa[0] = omega[ka * 3]; wa[1] = omega[ka * 3 + 1]; wa[2] = omega[ka * 3 + 2];
      wb[0] = omega[kb * 3]; wb[1] = omega[kb * 3 + 1]; wb[2] = omega[kb * 3 + 2];
      const mx = s.mid[k * 3], my = s.mid[k * 3 + 1], mz = s.mid[k * 3 + 2];
      const dx = src[k * 3] * h, dy = src[k * 3 + 1] * h, dz = src[k * 3 + 2] * h;
      const c = classifyBoundary(wa, wb, mx - dx, my - dy, mz - dz, mx + dx, my + dy, mz + dz);
      const rgb = BOUNDARY_LIN[c.type] || BOUNDARY_LIN[BOUNDARY.TRANSFORM];
      const alpha = 0.38 + 0.62 * Math.min(1, c.relSpeed / 70);
      const t0 = edgeT0[e], t1 = edgeT1[e];
      const r0 = vr[t0] + lift, r1 = vr[t1] + lift;
      layer.add(
        vp[t0 * 3] * r0, vp[t0 * 3 + 1] * r0, vp[t0 * 3 + 2] * r0,
        vp[t1 * 3] * r1, vp[t1 * 3 + 1] * r1, vp[t1 * 3 + 2] * r1,
        rgb[0], rgb[1], rgb[2], alpha,
      );
    }
    layer.end();

    // reset the touched triangle slots for the next update
    for (let k = 0; k < n; k++) {
      const e = s.edge[k];
      const o0 = edgeT0[e] * 3, o1 = edgeT1[e] * 3;
      tri[o0] = -1; tri[o0 + 1] = -1; tri[o0 + 2] = -1;
      tri[o1] = -1; tri[o1 + 1] = -1; tri[o1 + 2] = -1;
    }
  }

  /** Scratch buffers for the boundary pass (per grid; boundary arrays grow on demand). */
  _boundaryScratch(grid) {
    let s = this._bScratch;
    if (s && s.grid === grid) return s;
    const T = grid.triCount;
    s = {
      grid,
      tri: new Int32Array(T * 3).fill(-1),
      // boundary-graph vertices (triangle centres) for the polyline smoothing
      verts: new Int32Array(T),
      vertMark: new Uint32Array(T),
      stamp: 1,
      vertPos: new Float32Array(T * 3),
      vertTmp: new Float32Array(T * 3),
      vertRad: new Float32Array(T),
      capacity: 0,
      link(t, k) {
        const o = t * 3;
        if (this.tri[o] < 0) this.tri[o] = k; else if (this.tri[o + 1] < 0) this.tri[o + 1] = k; else this.tri[o + 2] = k;
      },
      grow(cap) {
        const keep = (Old, Ctor, size) => { const a = new Ctor(size); if (Old) a.set(Old.subarray(0, Math.min(Old.length, size))); return a; };
        this.edge = keep(this.edge, Int32Array, cap);
        this.pair = keep(this.pair, Int32Array, cap);
        this.mid = keep(this.mid, Float32Array, cap * 3);
        this.dirA = keep(this.dirA, Float32Array, cap * 3);
        this.dirB = keep(this.dirB, Float32Array, cap * 3);
        this.capacity = cap;
      },
    };
    s.grow(4096);
    this._bScratch = s;
    return s;
  }

  _buildGraticule() {
    const layer = this.graticule;
    const r = 1.0035;
    const v0 = new Float64Array(3), v1 = new Float64Array(3);
    const [cr, cg, cb] = GRATICULE_COLOR;
    layer.begin();
    for (let lat = -60; lat <= 60; lat += 30) {
      const a = lat === 0 ? 0.42 : 0.22;
      for (let lon = -180; lon < 180; lon += 2) {
        latLonToVec(lat, lon, v0); latLonToVec(lat, lon + 2, v1);
        layer.add(v0[0] * r, v0[1] * r, v0[2] * r, v1[0] * r, v1[1] * r, v1[2] * r, cr, cg, cb, a);
      }
    }
    for (let lon = -180; lon < 180; lon += 30) {
      const a = lon === 0 ? 0.36 : 0.2;
      for (let lat = -88; lat < 88; lat += 2) {
        latLonToVec(lat, lon, v0); latLonToVec(lat + 2, lon, v1);
        layer.add(v0[0] * r, v0[1] * r, v0[2] * r, v1[0] * r, v1[1] * r, v1[2] * r, cr, cg, cb, a);
      }
    }
    layer.end();
  }

  // ------------------------------------------------------------------ cross-section path

  /**
   * Show the cross-section path.
   * @param {Float32Array|null} points sampled unit vectors (n*3), or null to clear
   */
  setPath(points) {
    this.path = points && points.length >= 6 ? points : null;
    const n = this.path ? this.path.length / 3 : 0;
    this.labels.set('A', this.path ? [this.path[0], this.path[1], this.path[2]] : null, 'A');
    this.labels.set('B', this.path ? [this.path[(n - 1) * 3], this.path[(n - 1) * 3 + 1], this.path[(n - 1) * 3 + 2]] : null, 'B');
    this.markers.set('pathA', this.path ? [this.path[0], this.path[1], this.path[2]] : null, { color: '#38bdf8', size: 13, kind: 'dot' });
    this.markers.set('pathB', this.path ? [this.path[(n - 1) * 3], this.path[(n - 1) * 3 + 1], this.path[(n - 1) * 3 + 2]] : null, { color: '#38bdf8', size: 13, kind: 'dot' });
    this.refreshGeometry();
  }

  _drawPath() {
    const pts = this.path;
    const line = this.pathLine, shadow = this.pathShadow;
    line.begin(); shadow.begin();
    if (pts) {
      const n = pts.length / 3;
      let hint = -1;
      const grid = this.globe.grid;
      let px = 0, py = 0, pz = 0;
      for (let i = 0; i < n; i++) {
        const x = pts[i * 3], y = pts[i * 3 + 1], z = pts[i * 3 + 2];
        hint = grid.nearest(x, y, z, hint);
        const r = this.globe.cellRadius[hint] + 0.0045;
        const qx = x * r, qy = y * r, qz = z * r;
        if (i > 0) {
          line.add(px, py, pz, qx, qy, qz, PATH_COLOR[0], PATH_COLOR[1], PATH_COLOR[2], 1);
          shadow.add(px, py, pz, qx, qy, qz, PATH_SHADOW[0], PATH_SHADOW[1], PATH_SHADOW[2], 0.55);
        }
        px = qx; py = qy; pz = qz;
      }
    }
    line.end(); shadow.end();
  }

  // ------------------------------------------------------------------ rift preview

  /**
   * Preview a rift along the great circle through a and b (b = current cursor point).
   * @param {number[]|null} a
   * @param {number[]|null} b
   */
  setRiftPreview(a, b) {
    this.rift = a && b ? { a: a.slice(), b: b.slice() } : null;
    this.markers.set('riftA', a, { color: '#f59e0b', size: 13, kind: 'dot' });
    this.markers.set('riftB', a && b ? b : null, { color: '#f59e0b', size: 13, kind: 'dot' });
    this._drawRift();
    this.markers.refresh(this.globe);
    this.globe.requestRender();
  }

  _drawRift() {
    const layer = this.riftLine;
    layer.begin();
    const rift = this.rift;
    const world = this.world;
    if (rift && world && world.hasState) {
      const { a, b } = rift;
      let nx = a[1] * b[2] - a[2] * b[1], ny = a[2] * b[0] - a[0] * b[2], nz = a[0] * b[1] - a[1] * b[0];
      const nl = Math.hypot(nx, ny, nz);
      if (nl > 1e-6) {
        nx /= nl; ny /= nl; nz /= nl;
        // In-plane basis: u = a, w = n x a. Points p(t) = u cos t + w sin t.
        const ux = a[0], uy = a[1], uz = a[2];
        const wx = ny * uz - nz * uy, wy = nz * ux - nx * uz, wz = nx * uy - ny * ux;
        const ab = Math.acos(Math.max(-1, Math.min(1, ux * b[0] + uy * b[1] + uz * b[2])));
        const grid = world.grid;
        let mx = a[0] + b[0], my = a[1] + b[1], mz = a[2] + b[2];
        const ml = Math.hypot(mx, my, mz) || 1;
        mx /= ml; my /= ml; mz /= ml;
        const plate = world.owner[grid.nearest(mx, my, mz)];
        const steps = 480;
        let hint = -1;
        let prev = null;
        for (let s = 0; s <= steps; s++) {
          const t = (s / steps) * Math.PI * 2;
          const c = Math.cos(t), si = Math.sin(t);
          const x = ux * c + wx * si, y = uy * c + wy * si, z = uz * c + wz * si;
          hint = grid.nearest(x, y, z, hint);
          const r = this.globe.cellRadius[hint] + 0.005;
          const cur = [x * r, y * r, z * r, world.owner[hint] === plate, t <= ab];
          if (prev) {
            const onArc = prev[4] && cur[4];
            const inPlate = prev[3] && cur[3];
            const dash = (s >> 1) % 2 === 0;
            let alpha = 0;
            if (onArc) alpha = 1;
            else if (inPlate && dash) alpha = 0.8;
            else if (dash) alpha = 0.16;
            if (alpha > 0) layer.add(prev[0], prev[1], prev[2], cur[0], cur[1], cur[2], RIFT_COLOR[0], RIFT_COLOR[1], RIFT_COLOR[2], alpha);
          }
          prev = cur;
        }
      }
    }
    layer.end();
  }

  /**
   * Plate names at the plate centroids (null clears). Small plates are skipped.
   * @param {Array<{id:number, name:string, centroid?:number[], area?:number}>|null} plates
   */
  setPlateLabels(plates) {
    const keep = new Set();
    for (const p of plates || []) {
      if (!p.centroid || !(p.area >= 0.004)) continue;
      const key = `plate:${p.id}`;
      keep.add(key);
      this.labels.set(key, p.centroid, p.name || `Plate ${p.id}`, 'text');
    }
    for (const name of [...this.labels.labels.keys()]) {
      if (name.startsWith('plate:') && !keep.has(name)) this.labels.set(name, null);
    }
    this.globe.requestRender();
  }

  // ------------------------------------------------------------------ markers

  /** Pinned-cell marker (null clears). */
  setSelection(point) {
    this.markers.set('selection', point, { color: '#f8fafc', size: 24, kind: 'ring' });
    this.markers.refresh(this.globe);
    this.globe.requestRender();
  }

  /** Cross-section hover marker (null clears). */
  setHoverPoint(point) {
    this.markers.set('hover', point, { color: '#f59e0b', size: 12, kind: 'dot' });
    this.markers.refresh(this.globe);
    this.globe.requestRender();
  }

  /** Per-frame uniforms; call right before each render. */
  beforeRender() {
    const g = this.globe;
    this.hotspots.frame(g.time, g.camera, g.height, g.renderer.getPixelRatio());
    this.markers.material.uniforms.uPixelRatio.value = g.renderer.getPixelRatio();
  }

  /** Per-frame DOM work (labels follow the camera); call after each render. */
  afterRender() {
    this.labels.update(this.globe);
  }
}
