#!/usr/bin/env node
// Builds the "Present-day Earth" preset data used by the simulator.
//
// Inputs (downloaded into data-raw/ on first run if missing):
//   - ETOPO1 (ice surface) elevation, subsampled to 0.5 deg, via NOAA CoastWatch ERDDAP
//   - PB2002 plate polygons (Bird, 2003), GeoJSON conversion by github.com/fraxen/tectonicplates
//
// Outputs (public/data/):
//   - earth-elev.bin    Int16 little-endian, metres, node-registered grid
//   - earth-plates.bin  Uint8 index into earth.json plates[], same grid
//   - earth.json        grid description + plate table (merged to 16 major plates)
//
// Grid: row r -> lat = -90 + 0.5 r (r = 0..360), col c -> lon = -180 + 0.5 c (c = 0..720).
// Index = r * 721 + c.
//
// Usage: node scripts/prepare-earth-data.mjs [--preview out.png]

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAW = path.join(ROOT, 'data-raw');
const OUT = path.join(ROOT, 'public', 'data');

const ETOPO_URL =
  'https://coastwatch.pfeg.noaa.gov/erddap/griddap/etopo180.csv?altitude%5B(-90.0):30:(90.0)%5D%5B(-180.0):30:(180.0)%5D';
const PLATES_URL =
  'https://raw.githubusercontent.com/fraxen/tectonicplates/master/GeoJSON/PB2002_plates.json';

const W = 721;
const H = 361;
const STEP = 0.5;

// Major plates kept by the simulator. Angular velocities are approximate
// NNR-MORVEL56 (Argus, Gordon & DeMets, 2011) values: Euler pole lat/lon in
// degrees, rotation rate in degrees per Myr (counter-clockwise about the pole).
const MAJOR = [
  { code: 'PA', name: 'Pacific',         pole: [-63.58, 114.70], omega: 0.651 },
  { code: 'NA', name: 'North American',  pole: [-4.85, -80.64],  omega: 0.209 },
  { code: 'EU', name: 'Eurasian',        pole: [48.85, -106.50], omega: 0.223 },
  { code: 'AF', name: 'African (Nubia)', pole: [47.68, -68.44],  omega: 0.292 },
  { code: 'SO', name: 'Somali',          pole: [49.95, -84.52],  omega: 0.339 },
  { code: 'AN', name: 'Antarctic',       pole: [65.42, -118.11], omega: 0.250 },
  { code: 'AU', name: 'Australian',      pole: [33.86, 37.94],   omega: 0.632 },
  { code: 'IN', name: 'Indian',          pole: [50.37, -3.29],   omega: 0.544 },
  { code: 'AR', name: 'Arabian',         pole: [48.88, -8.49],   omega: 0.559 },
  { code: 'SA', name: 'South American',  pole: [-22.62, -112.83], omega: 0.109 },
  { code: 'NZ', name: 'Nazca',           pole: [46.23, -101.06], omega: 0.696 },
  { code: 'CO', name: 'Cocos',           pole: [26.93, -124.31], omega: 1.198 },
  { code: 'CA', name: 'Caribbean',       pole: [35.20, -92.62],  omega: 0.286 },
  { code: 'PS', name: 'Philippine Sea',  pole: [-46.02, -31.36], omega: 0.910 },
  { code: 'SC', name: 'Scotia',          pole: [22.52, -106.15], omega: 0.146 },
  { code: 'JF', name: 'Juan de Fuca',    pole: [-38.31, 60.04],  omega: 0.951 },
];

// PB2002 microplates folded into the major plate they move most like.
const MERGE = {
  SU: 'EU', AM: 'EU', YA: 'EU', ON: 'EU', AS: 'EU', AT: 'EU', BU: 'EU', MS: 'EU',
  OK: 'NA',
  TI: 'AU', BH: 'AU', BS: 'AU', MO: 'AU', WL: 'AU', SB: 'AU', SS: 'AU', NB: 'AU',
  MN: 'AU', NH: 'AU', CR: 'AU', BR: 'AU', FT: 'AU', NI: 'AU', TO: 'AU', KE: 'AU',
  CL: 'PA',
  MA: 'PS',
  AP: 'SA', ND: 'SA',
  PM: 'CA',
  RI: 'CO',
  EA: 'NZ', JZ: 'NZ', GP: 'NZ',
  SL: 'AN',
  SW: 'SC',
};

async function ensure(file, url) {
  const p = path.join(RAW, file);
  if (fs.existsSync(p) && fs.statSync(p).size > 0) return p;
  fs.mkdirSync(RAW, { recursive: true });
  console.log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed ${res.status} for ${url}`);
  fs.writeFileSync(p, Buffer.from(await res.arrayBuffer()));
  return p;
}

function parseEtopo(text) {
  const elev = new Int16Array(W * H);
  const lines = text.split(/\r?\n/);
  let n = 0;
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const a = line.split(',');
    const lat = parseFloat(a[0]);
    const lon = parseFloat(a[1]);
    const alt = parseFloat(a[2]);
    const r = Math.round((lat + 90) / STEP);
    const c = Math.round((lon + 180) / STEP);
    if (r < 0 || r >= H || c < 0 || c >= W || !Number.isFinite(alt)) continue;
    elev[r * W + c] = Math.max(-32768, Math.min(32767, Math.round(alt)));
    n++;
  }
  if (n !== W * H) throw new Error(`ETOPO grid incomplete: ${n} of ${W * H} values`);
  return elev;
}

function rasterizePlates(geo) {
  const codeIndex = new Map(MAJOR.map((p, i) => [p.code, i]));
  const plate = new Uint8Array(W * H).fill(255);
  let overlaps = 0;
  const unknown = new Set();
  for (const f of geo.features) {
    const code = f.properties.Code;
    const target = codeIndex.has(code) ? code : MERGE[code];
    if (!target) { unknown.add(code); continue; }
    const idx = codeIndex.get(target);
    const g = f.geometry;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
    const rings = polys.flat();
    for (let r = 0; r < H; r++) {
      const lat = Math.max(-89.9999, Math.min(89.9999, -90 + r * STEP));
      const xs = [];
      for (const ring of rings) {
        for (let k = 0; k + 1 < ring.length; k++) {
          const [x1, y1] = ring[k];
          const [x2, y2] = ring[k + 1];
          if ((y1 <= lat) !== (y2 <= lat)) xs.push(x1 + ((lat - y1) * (x2 - x1)) / (y2 - y1));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (let c = 0; c < W; c++) {
          const lon = Math.max(-179.9999, Math.min(179.9999, -180 + c * STEP));
          if (lon >= xs[k] && lon < xs[k + 1]) {
            const i = r * W + c;
            if (plate[i] !== 255 && plate[i] !== idx) overlaps++;
            plate[i] = idx;
          }
        }
      }
    }
  }
  if (unknown.size) throw new Error(`unmapped PB2002 plate codes: ${[...unknown].join(', ')}`);
  // Fill slivers not covered by any polygon from their nearest assigned neighbour.
  let queue = [];
  for (let i = 0; i < W * H; i++) if (plate[i] !== 255) queue.push(i);
  let filled = 0;
  while (queue.length) {
    const next = [];
    for (const i of queue) {
      const r = Math.floor(i / W);
      const c = i % W;
      const nb = [
        r * W + ((c + 1) % W),
        r * W + ((c - 1 + W) % W),
        r > 0 ? (r - 1) * W + c : -1,
        r < H - 1 ? (r + 1) * W + c : -1,
      ];
      for (const j of nb) {
        if (j >= 0 && plate[j] === 255) { plate[j] = plate[i]; next.push(j); filled++; }
      }
    }
    queue = next;
  }
  return { plate, overlaps, filled };
}

// Minimal PNG writer for the optional preview image.
function writePng(file, width, height, rgb) {
  const crcTable = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  const crc32 = (buf) => {
    let c = -1;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(file, png);
}

async function main() {
  const previewArg = process.argv.indexOf('--preview');
  const etopoPath = await ensure('etopo1_0p5deg.csv', ETOPO_URL);
  const platesPath = await ensure('PB2002_plates.json', PLATES_URL);

  const elev = parseEtopo(fs.readFileSync(etopoPath, 'utf8'));
  const { plate, overlaps, filled } = rasterizePlates(JSON.parse(fs.readFileSync(platesPath, 'utf8')));

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'earth-elev.bin'), Buffer.from(elev.buffer));
  fs.writeFileSync(path.join(OUT, 'earth-plates.bin'), Buffer.from(plate.buffer));

  const counts = new Array(MAJOR.length).fill(0);
  for (let i = 0; i < plate.length; i++) counts[plate[i]]++;
  const meta = {
    grid: {
      width: W, height: H, lat0: -90, lon0: -180, step: STEP,
      registration: 'node', order: 'row-major, row = latitude (south to north), col = longitude (west to east)',
    },
    elevation: {
      file: 'earth-elev.bin', type: 'int16le', units: 'm',
      source: 'ETOPO1 Global Relief Model (ice surface), NOAA NCEI, via NOAA CoastWatch ERDDAP (etopo180), subsampled to 0.5 deg',
    },
    plates: {
      file: 'earth-plates.bin', type: 'uint8', indexInto: 'plateTable',
      source: 'PB2002 (Bird, 2003, G-cubed) via github.com/fraxen/tectonicplates; microplates merged into 16 major plates',
    },
    plateTable: MAJOR.map((p, i) => ({
      index: i, code: p.code, name: p.name,
      poleLat: p.pole[0], poleLon: p.pole[1], omegaDegPerMyr: p.omega,
      mergedFrom: Object.entries(MERGE).filter(([, t]) => t === p.code).map(([c]) => c),
      gridNodes: counts[i],
    })),
    kinematics: 'Approximate NNR-MORVEL56 angular velocities (Argus et al., 2011). Positive omega = counter-clockwise looking down on the pole from outside the Earth.',
  };
  fs.writeFileSync(path.join(OUT, 'earth.json'), JSON.stringify(meta, null, 2));

  let land = 0;
  let emin = Infinity;
  let emax = -Infinity;
  for (const e of elev) {
    if (e > 0) land++;
    if (e < emin) emin = e;
    if (e > emax) emax = e;
  }
  console.log(`elevation: ${elev.length} nodes, min ${emin} m, max ${emax} m, land nodes ${(100 * land / elev.length).toFixed(1)}% (unweighted)`);
  console.log(`plates: overlaps ${overlaps}, sliver nodes filled ${filled}`);
  MAJOR.forEach((p, i) => console.log(`  ${p.code} ${p.name.padEnd(16)} ${counts[i]}`));

  if (previewArg > 0) {
    const file = process.argv[previewArg + 1];
    const palette = MAJOR.map((_, i) => {
      const h = (i * 0.618034) % 1;
      const f = (n) => { const k = (n + h * 12) % 12; return 0.5 - 0.4 * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
      return [f(0), f(8), f(4)];
    });
    const rgb = Buffer.alloc(W * H * 3);
    for (let r = 0; r < H; r++) {
      for (let c = 0; c < W; c++) {
        const src = r * W + c;
        const dst = ((H - 1 - r) * W + c) * 3;
        const col = palette[plate[src]];
        const e = elev[src];
        const shade = e > 0 ? 1.0 : 0.55;
        let boundary = false;
        if (c + 1 < W && plate[src + 1] !== plate[src]) boundary = true;
        if (r + 1 < H && plate[src + W] !== plate[src]) boundary = true;
        for (let k = 0; k < 3; k++) rgb[dst + k] = boundary ? 0 : Math.round(255 * Math.min(1, col[k] * shade + (e > 0 ? 0.25 : 0)));
      }
    }
    writePng(file, W, H, rgb);
    console.log(`preview written to ${file}`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
