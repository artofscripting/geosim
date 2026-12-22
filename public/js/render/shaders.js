// GLSL for the globe's custom materials (three.js ShaderMaterial; the standard prefix supplies
// position/normal attributes, the matrices, cameraPosition and linearToOutputTexel).

/** Terrain: per-vertex albedo + emissive, camera-attached key light, hemisphere fill, limb haze. */
export const terrainVertex = /* glsl */ `
attribute vec3 aColor;
attribute vec3 aEmissive;
varying vec3 vColor;
varying vec3 vEmissive;
varying vec3 vNormal;
varying vec3 vSphereNormal;
varying vec3 vViewDir;

void main() {
  vColor = aColor;
  vEmissive = aEmissive;
  vNormal = normalize(normalMatrix * normal);
  vSphereNormal = normalize(normalMatrix * position);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}
`;

export const terrainFragment = /* glsl */ `
uniform vec3 uKeyDir;
uniform float uKeyIntensity;
uniform vec3 uFillDir;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
uniform vec3 uHazeColor;
uniform float uHaze;
varying vec3 vColor;
varying vec3 vEmissive;
varying vec3 vNormal;
varying vec3 vSphereNormal;
varying vec3 vViewDir;

void main() {
  vec3 N = normalize(vNormal);
  vec3 S = normalize(vSphereNormal);
  vec3 V = normalize(vViewDir);
  float ndl = max(dot(N, uKeyDir), 0.0);
  float hemi = 0.5 + 0.5 * dot(N, uFillDir);
  vec3 irradiance = uKeyIntensity * ndl + mix(uGroundColor, uSkyColor, hemi);
  vec3 col = vColor * irradiance + vEmissive;
  float rim = 1.0 - clamp(dot(S, V), 0.0, 1.0);
  col = mix(col, uHazeColor, uHaze * rim * rim * rim);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

/** Water: icosphere at the sea-level radius, depth-graded colour and opacity, glint, sea ice. */
export const waterVertex = /* glsl */ `
uniform float uRadius;
attribute vec2 aWater;   // x: depth below sea level (km, negative on land), y: sea-ice fraction
varying vec2 vWater;
varying vec3 vNormal;
varying vec3 vViewDir;

void main() {
  vec3 n = normalize(position);
  vec4 mv = modelViewMatrix * vec4(n * uRadius, 1.0);
  vNormal = normalize(normalMatrix * n);
  vViewDir = -mv.xyz;
  vWater = aWater;
  gl_Position = projectionMatrix * mv;
}
`;

export const waterFragment = /* glsl */ `
uniform float uOpacity;
uniform float uIce;
uniform vec3 uShallow;
uniform vec3 uDeep;
uniform vec3 uRimColor;
uniform vec3 uIceColor;
uniform vec3 uKeyDir;
varying vec2 vWater;
varying vec3 vNormal;
varying vec3 vViewDir;

void main() {
  float depth = max(vWater.x, 0.0);
  vec3 N = normalize(vNormal);
  vec3 V = normalize(vViewDir);
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float deep = 1.0 - exp(-depth / 1.1);
  vec3 col = mix(uShallow, uDeep, deep);
  float alpha = mix(0.3, 0.88, smoothstep(0.0, 3.0, depth));
  float fres = pow(1.0 - ndv, 4.0);
  col = mix(col, uRimColor, fres * 0.38);
  alpha = clamp(alpha + fres * 0.35, 0.0, 1.0) * uOpacity;
  vec3 H = normalize(uKeyDir + V);
  float spec = pow(max(dot(N, H), 0.0), 220.0) * 0.26 * uOpacity;
  float ndl = max(dot(N, uKeyDir), 0.0);
  col *= 0.55 + 0.6 * ndl;
  float ice = uIce * vWater.y * step(0.0, vWater.x);
  col = mix(col, uIceColor * (0.62 + 0.5 * ndl), ice);
  alpha = mix(alpha, 0.96, ice);
  gl_FragColor = vec4(col + spec, clamp(alpha + spec, 0.0, 1.0));
  #include <colorspace_fragment>
}
`;

/** Atmosphere: back faces of a shell; brightness from the ray's impact parameter. */
export const atmosphereVertex = /* glsl */ `
varying vec3 vWorldPos;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

export const atmosphereFragment = /* glsl */ `
uniform float uShell;
uniform float uIntensity;
uniform vec3 uInner;
uniform vec3 uOuter;
varying vec3 vWorldPos;

void main() {
  vec3 dir = normalize(vWorldPos - cameraPosition);
  float b = length(cross(cameraPosition, dir));       // closest approach of the view ray
  float t = clamp((b - 1.0) / (uShell - 1.0), 0.0, 1.0);
  float glow = pow(1.0 - t, 3.2) * uIntensity;
  vec3 col = mix(uInner, uOuter, smoothstep(0.0, 0.7, t)) * glow;
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

/** Stars: round, soft points with per-star size and colour. */
export const starsVertex = /* glsl */ `
uniform float uPixelRatio;
attribute float aSize;
attribute vec3 aColor;
varying vec3 vColor;
void main() {
  vColor = aColor;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = aSize * uPixelRatio;
  gl_Position = projectionMatrix * mv;
}
`;

export const starsFragment = /* glsl */ `
uniform float uOpacity;
varying vec3 vColor;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d) * 2.0;
  float a = smoothstep(1.0, 0.0, r);
  a *= a;
  gl_FragColor = vec4(vColor * a * uOpacity, 1.0);
  #include <colorspace_fragment>
}
`;

/** Background: radial navy vignette drawn in WebGL so additive glows composite correctly. */
export const backgroundVertex = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const backgroundFragment = /* glsl */ `
uniform vec2 uResolution;
uniform vec3 uC0;
uniform vec3 uC1;
uniform vec3 uC2;
uniform vec3 uC3;
void main() {
  vec2 q = gl_FragCoord.xy / uResolution;
  float r = length(vec2((q.x - 0.5) / 0.7, (q.y - 0.54) / 0.75));
  vec3 col = r < 0.42 ? mix(uC0, uC1, r / 0.42)
           : r < 0.72 ? mix(uC1, uC2, (r - 0.42) / 0.3)
           : mix(uC2, uC3, clamp((r - 0.72) / 0.28, 0.0, 1.0));
  // a little dithering against banding
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  col += (n - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;
