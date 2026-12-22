// Crust physics shared by the simulation worker and the UI (inspector, cross-section).
//
// The crust at a cell is described by three state variables:
//   thick  - crustal thickness, km
//   felsic - continental (felsic, granitic) fraction 0..1; 0 = basaltic oceanic crust
//   age    - Myr since the crust formed (for oceanic crust this drives thermal subsidence)
// Elevation is derived from them through Airy isostasy plus the GDH1 cooling-plate
// depth-age relation for oceanic lithosphere. Elevations are km relative to the model
// datum (initial sea level = 0); the worker tracks eustatic sea level separately.

export const RHO_MANTLE = 3.3;
export const RHO_WATER = 1.03;
export const RHO_OCEANIC_CRUST = 2.9;
export const RHO_CONTINENTAL_CRUST = 2.75;

export const OCEANIC_CRUST_KM = 7;
export const CONTINENTAL_REF_KM = 35;
/** Subaerial isostatic freeboard of reference (35 km) continental crust, km. */
export const CONTINENTAL_REF_FREEBOARD_KM = 0.45;
export const MIN_CRUST_KM = 4;
export const MAX_CRUST_KM = 80;
export const MAX_OCEAN_AGE_FOR_DEPTH = 200;

/** Amplification of negative (submarine) isostatic heights by water loading, ~1.4537. */
export const WATER_LOAD_FACTOR = RHO_MANTLE / (RHO_MANTLE - RHO_WATER);
/** Isostatic height gained per km of extra continental crust (subaerial), ~0.167. */
export const CONTINENTAL_GAIN = (RHO_MANTLE - RHO_CONTINENTAL_CRUST) / RHO_MANTLE;
/** Isostatic height gained per km of extra oceanic crust (subaerial), ~0.121. */
export const OCEANIC_GAIN = (RHO_MANTLE - RHO_OCEANIC_CRUST) / RHO_MANTLE;

/** Seafloor depth (km, positive down) vs. age (Myr): GDH1, Stein & Stein (1992). */
export function oceanDepthFromAge(age) {
  const t = age < 0 ? 0 : age;
  if (t < 20) return 2.6 + 0.365 * Math.sqrt(t);
  return 5.651 - 2.473 * Math.exp(-0.0278 * t);
}

/** Inverse of oceanDepthFromAge, clamped to [0, MAX_OCEAN_AGE_FOR_DEPTH]. */
export function oceanAgeFromDepth(depthKm) {
  if (depthKm <= 2.6) return 0;
  if (depthKm < 4.232) {
    const s = (depthKm - 2.6) / 0.365;
    return Math.min(20, s * s);
  }
  const r = (5.651 - depthKm) / 2.473;
  if (r <= Math.exp(-0.0278 * MAX_OCEAN_AGE_FOR_DEPTH)) return MAX_OCEAN_AGE_FOR_DEPTH;
  return Math.min(MAX_OCEAN_AGE_FOR_DEPTH, Math.max(20, -Math.log(r) / 0.0278));
}

/** Weight of the continental branch of the elevation model (smoothstep on felsic 0.25..0.75). */
export function continentalWeight(felsic) {
  const t = Math.min(1, Math.max(0, (felsic - 0.25) / 0.5));
  return t * t * (3 - 2 * t);
}

export function isContinental(felsic) {
  return felsic >= 0.5;
}

/**
 * Subaerial-equivalent isostatic height (km): the elevation the column would have
 * if no water loaded it. Negative values are later amplified by water loading.
 */
export function isostaticHeight(thick, felsic, age) {
  const oceanic = -oceanDepthFromAge(age) / WATER_LOAD_FACTOR + (thick - OCEANIC_CRUST_KM) * OCEANIC_GAIN;
  const continental = CONTINENTAL_REF_FREEBOARD_KM + (thick - CONTINENTAL_REF_KM) * CONTINENTAL_GAIN;
  const w = continentalWeight(felsic);
  return oceanic + (continental - oceanic) * w;
}

/** Elevation (km) relative to the datum, including water loading below the datum. */
export function crustElevation(thick, felsic, age) {
  const h = isostaticHeight(thick, felsic, age);
  return h < 0 ? h * WATER_LOAD_FACTOR : h;
}

/** Crust thickness (km) that yields elevation e (km) for fully continental crust. */
export function continentalThicknessForElevation(elevKm) {
  const h = elevKm < 0 ? elevKm / WATER_LOAD_FACTOR : elevKm;
  return CONTINENTAL_REF_KM + (h - CONTINENTAL_REF_FREEBOARD_KM) / CONTINENTAL_GAIN;
}

/** Bulk crustal density (g/cm^3). */
export function crustDensity(felsic) {
  const w = Math.min(1, Math.max(0, felsic));
  return RHO_OCEANIC_CRUST + (RHO_CONTINENTAL_CRUST - RHO_OCEANIC_CRUST) * w;
}

/**
 * Thickness of the mechanical lithosphere (km, crust included).
 * Oceanic: half-space cooling ~ 9.4 sqrt(age), capped at 100 km. Continental: 120-200 km.
 */
export function lithosphereThickness(felsic, age) {
  const a = Math.max(0, age);
  const oceanic = Math.min(100, Math.max(OCEANIC_CRUST_KM + 3, 9.4 * Math.sqrt(a)));
  const continental = 120 + 80 * Math.min(1, a / 2000);
  const w = continentalWeight(felsic);
  return oceanic + (continental - oceanic) * w;
}

/**
 * Tendency of a crustal column to sink when two plates overlap: the column with the
 * larger score subducts. Continental crust (felsic >= 0.5) scores far below any
 * oceanic crust; among oceanic crust older (colder, denser) columns score higher and
 * thick plateaus / arcs resist subduction.
 */
export function subductionScore(thick, felsic, age) {
  if (felsic >= 0.5) return -100 - thick;
  return Math.min(age, 250) - 4 * (thick - OCEANIC_CRUST_KM) - 60 * felsic;
}

/** Human-readable crust classification for the inspector. */
export function crustKind(thick, felsic) {
  if (felsic >= 0.75) return thick > 50 ? 'Continental (orogenic root)' : 'Continental';
  if (felsic >= 0.5) return 'Continental (juvenile / accreted)';
  if (felsic >= 0.15) return 'Transitional (volcanic arc)';
  if (thick > 15) return 'Oceanic plateau / seamount';
  return 'Oceanic';
}
