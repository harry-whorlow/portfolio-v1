// Cuts a few small height maps out of the lunar surface for the page transition (see the pagereveal script in
// layouts/Body). Run with: node scripts/build-transition-maps.mjs [--count 3] [--preview <folder>]
//
// Crops are taken from the low latitudes (where the map is least stretched), averaged down to a tiny grid, smoothed,
// and scored by how much relief they have; the best few that don't overlap are kept. Each map's heights are then
// histogram-equalised, which keeps the shape of every contour but spaces the levels so that, as the transition's
// water level drains at a steady rate, the page clears at a steady rate too.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseArgs } from 'node:util';

const DATA_DIR = path.resolve(import.meta.dirname, '../src/three/data');
const SOURCE = { file: 'moon-4096x2048.bin', cols: 4096, rows: 2048 };

const OUT_COLS = 64;
const OUT_ROWS = 40;
const CROP_SCALE = 8; // source pixels per output cell, so a crop is 512x320 source pixels (about 1,400 x 850 km)
const MAX_LAT = 40; // degrees either side of the equator crops may come from
const CANDIDATES = 400;

const { values } = parseArgs({
  options: {
    count: { type: 'string', default: '3' },
    seed: { type: 'string', default: '7' },
    preview: { type: 'string' }, // folder to write contour preview PNGs into
  },
});
const count = Number(values.count);

// small seeded generator so re-running picks the same crops
let seed = Number(values.seed) >>> 0;
const random = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const raw = fs.readFileSync(path.join(DATA_DIR, SOURCE.file));
const src = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
const stride = SOURCE.cols + 1;

const cropW = OUT_COLS * CROP_SCALE;
const cropH = OUT_ROWS * CROP_SCALE;
const minRow = Math.round(((90 - MAX_LAT) / 180) * SOURCE.rows);
const maxRow = Math.round(((90 + MAX_LAT) / 180) * SOURCE.rows) - cropH;

// box-average a crop down to the output grid, then a couple of blur passes so the contours come out smooth
const sample = (col0, row0) => {
  let grid = new Float32Array(OUT_COLS * OUT_ROWS);
  for (let j = 0; j < OUT_ROWS; j++) {
    for (let i = 0; i < OUT_COLS; i++) {
      let sum = 0;
      for (let y = 0; y < CROP_SCALE; y++) {
        const row = (row0 + j * CROP_SCALE + y) * stride;
        for (let x = 0; x < CROP_SCALE; x++) sum += src[row + ((col0 + i * CROP_SCALE + x) % SOURCE.cols)];
      }
      grid[j * OUT_COLS + i] = sum / (CROP_SCALE * CROP_SCALE);
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    const next = new Float32Array(grid.length);
    for (let j = 0; j < OUT_ROWS; j++) {
      for (let i = 0; i < OUT_COLS; i++) {
        let sum = 0;
        let weight = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const y = j + dy;
            const x = i + dx;
            if (x < 0 || y < 0 || x >= OUT_COLS || y >= OUT_ROWS) continue;
            const w = (2 - Math.abs(dx)) * (2 - Math.abs(dy));
            sum += grid[y * OUT_COLS + x] * w;
            weight += w;
          }
        }
        next[j * OUT_COLS + i] = sum / weight;
      }
    }
    grid = next;
  }
  return grid;
};

// relief: the spread of heights plus how much the ground rises and falls across the crop, so a crop full of crater
// rims beats one long gentle slope
const score = (grid) => {
  let mean = 0;
  for (const v of grid) mean += v;
  mean /= grid.length;
  let variance = 0;
  for (const v of grid) variance += (v - mean) ** 2;
  let roughness = 0;
  for (let j = 1; j < OUT_ROWS - 1; j++) {
    for (let i = 1; i < OUT_COLS - 1; i++) {
      const k = j * OUT_COLS + i;
      roughness += Math.abs(4 * grid[k] - grid[k - 1] - grid[k + 1] - grid[k - OUT_COLS] - grid[k + OUT_COLS]);
    }
  }
  return Math.sqrt(variance / grid.length) * (roughness / grid.length);
};

const candidates = [];
for (let n = 0; n < CANDIDATES; n++) {
  const col = Math.floor(random() * SOURCE.cols);
  const row = minRow + Math.floor(random() * (maxRow - minRow));
  const grid = sample(col, row);
  candidates.push({ col, row, grid, score: score(grid) });
}
candidates.sort((a, b) => b.score - a.score);

const overlaps = (a, b) => {
  const dc = Math.min(Math.abs(a.col - b.col), SOURCE.cols - Math.abs(a.col - b.col));
  return dc < cropW && Math.abs(a.row - b.row) < cropH;
};
const picked = [];
for (const candidate of candidates) {
  if (picked.every((other) => !overlaps(candidate, other))) picked.push(candidate);
  if (picked.length === count) break;
}

// rank every height and store its rank as 0-255, which equalises the histogram without moving any contour
const equalise = (grid) => {
  const order = Array.from(grid.keys()).sort((a, b) => grid[a] - grid[b]);
  const out = new Uint8Array(grid.length);
  order.forEach((k, rank) => (out[k] = Math.round((rank / (order.length - 1)) * 255)));
  return out;
};

const maps = picked.map((candidate) => {
  const lon = ((candidate.col / SOURCE.cols) * 360 - 180).toFixed(1);
  const lat = (90 - ((candidate.row + cropH / 2) / SOURCE.rows) * 180).toFixed(1);
  console.log(`crop at ${lat}°, ${lon}° (score ${candidate.score.toFixed(0)})`);
  return { lat: Number(lat), lon: Number(lon), heights: Buffer.from(equalise(candidate.grid)).toString('base64') };
});

const out = path.join(DATA_DIR, 'transition-maps.json');
fs.writeFileSync(out, JSON.stringify({ cols: OUT_COLS, rows: OUT_ROWS, maps }, null, 2) + '\n');
console.log(`wrote ${maps.length} maps to ${path.relative(process.cwd(), out)}`);

if (values.preview) {
  fs.mkdirSync(values.preview, { recursive: true });
  maps.forEach((map, n) => {
    const file = path.join(values.preview, `transition-map-${n}.png`);
    fs.writeFileSync(file, previewPng(Buffer.from(map.heights, 'base64')));
    console.log(`preview ${file}`);
  });
}

// a greyscale render of the map with every 16th level drawn as a white line, scaled up 10x
function previewPng(heights) {
  const scale = 10;
  const w = OUT_COLS * scale;
  const h = OUT_ROWS * scale;
  const at = (x, y) => {
    const gx = Math.min(OUT_COLS - 1.001, Math.max(0, x / scale - 0.5));
    const gy = Math.min(OUT_ROWS - 1.001, Math.max(0, y / scale - 0.5));
    const i = Math.floor(gx);
    const j = Math.floor(gy);
    const fx = gx - i;
    const fy = gy - j;
    const v = (a, b) => heights[b * OUT_COLS + a];
    return (
      v(i, j) * (1 - fx) * (1 - fy) + v(i + 1, j) * fx * (1 - fy) + v(i, j + 1) * (1 - fx) * fy + v(i + 1, j + 1) * fx * fy
    );
  };
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w);
    for (let x = 0; x < w; x++) {
      const value = at(x, y);
      const band = Math.floor(value / 16);
      const edge = Math.floor(at(x + 1, y) / 16) !== band || Math.floor(at(x, y + 1) / 16) !== band;
      row[1 + x] = edge ? 255 : value * 0.35;
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
