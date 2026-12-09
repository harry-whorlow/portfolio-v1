import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseArgs } from 'node:util';

const DATA_DIR = path.resolve(import.meta.dirname, '../src/three/data');
const BODIES = {
  moon: { file: 'moon-4096x2048.bin', cols: 4096, rows: 2048, unitsPerKm: 2000, radiusKm: 1737.4 },
  // Mars was removed from the site; its source .bin is in git history (or the solar-heightmap repo), pass --source
  mars: { file: 'mars-4096x2048.bin', cols: 4096, rows: 2048, unitsPerKm: 1000, radiusKm: 3396.19 },
  // the full-size source lives in the solar-heightmap repo, pass its folder with --source
  earth: { file: 'earth-4096x2048.bin', cols: 4096, rows: 2048, unitsPerKm: 1000, radiusKm: 6371 },
};

const { values } = parseArgs({
  options: {
    body: { type: 'string', default: 'moon' },
    downsample: { type: 'string', default: '1' },
    step: { type: 'string', default: '0.5' }, // metres per stored unit
    name: { type: 'string' },
    source: { type: 'string' }, // folder holding the source .bin, defaults to src/three/data
    // re-encodes an existing heightmap (its .json name, e.g. earth-1024x512-5m) into the current format, losslessly,
    // for maps whose full-size source isn't in this repo
    transcode: { type: 'string' },
  },
});

// Each height is stored as its difference from a guess made from the neighbours already decoded: left + above -
// above-left, which follows slopes in both directions so the differences stay near zero. The differences are
// zigzagged (0, -1, 1, -2, 2... -> 0, 1, 2, 3, 4...) so small ones of either sign have a zero high byte, then split
// into a plane of low bytes and a plane of high bytes so gzip sees long runs of zeros. Decoded in planet.ts.
const FORMAT = 'int16le-grad-zigzag-split-gzip';
const pack = (heights, stride) => {
  const n = heights.length;
  const packed = new Uint8Array(n * 2);
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / stride);
    const c = i - r * stride;
    const guess =
      r && c
        ? heights[i - 1] + heights[i - stride] - heights[i - stride - 1]
        : c
          ? heights[i - 1]
          : r
            ? heights[i - stride]
            : 0;
    const d = (heights[i] - guess) | 0;
    const zigzag = ((d << 1) ^ (d >> 31)) & 0xffff;
    packed[i] = zigzag & 0xff;
    packed[n + i] = zigzag >> 8;
  }
  return zlib.gzipSync(packed, { level: 9 });
};

if (values.transcode) {
  const metaPath = path.join(DATA_DIR, `${values.transcode}.json`);
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  if (meta.format === FORMAT) throw new Error(`${meta.file} is already ${FORMAT}`);
  if (meta.format !== 'int16le-rowdelta-split-gzip') throw new Error(`Can't transcode ${meta.format}`);
  const gz = fs.readFileSync(path.join(DATA_DIR, meta.file));
  const bytes = zlib.gunzipSync(gz);
  const count = bytes.length / 2;
  const stride = meta.cols + 1;
  const heights = new Int16Array(count);
  for (let row = 0; row < count; row += stride) {
    let prev = 0;
    for (let i = row; i < row + stride; i++) {
      heights[i] = prev + (bytes[i] | (bytes[count + i] << 8));
      prev = heights[i];
    }
  }
  const out = pack(heights, stride);
  fs.writeFileSync(path.join(DATA_DIR, meta.file), out);
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, format: FORMAT }, null, 2) + '\n');
  console.log(`${meta.file}: ${(gz.length / 1e6).toFixed(2)} MB -> ${(out.length / 1e6).toFixed(2)} MB`);
  process.exit(0);
}
const SOURCE = BODIES[values.body];
if (!SOURCE) throw new Error(`Unknown body "${values.body}", expected one of ${Object.keys(BODIES).join(', ')}`);
const name = values.name ?? values.body;
const factor = Number(values.downsample);
const stepM = Number(values.step);

const raw = fs.readFileSync(path.join(values.source ? path.resolve(values.source) : DATA_DIR, SOURCE.file));
const src = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
const srcStride = SOURCE.cols + 1;
const at = (r, c) => {
  r = Math.min(Math.max(r, 0), SOURCE.rows);
  c = ((c % SOURCE.cols) + SOURCE.cols) % SOURCE.cols;
  return src[r * srcStride + c];
};

const cols = SOURCE.cols / factor;
const rows = SOURCE.rows / factor;
const stride = cols + 1;
const unitsPerKm = 1000 / stepM;
const toUnits = unitsPerKm / SOURCE.unitsPerKm;

const taps = [];
for (let o = -(factor - 1); o <= factor - 1; o++) taps.push([o, factor - Math.abs(o)]);

const heights = new Int16Array(stride * (rows + 1));
let min = Infinity;
let max = -Infinity;
for (let r = 0; r <= rows; r++) {
  for (let c = 0; c <= cols; c++) {
    let sum = 0;
    let weight = 0;
    for (const [dy, wy] of taps) {
      for (const [dx, wx] of taps) {
        sum += at(r * factor + dy, c * factor + dx) * wy * wx;
        weight += wy * wx;
      }
    }
    const value = Math.round((sum / weight) * toUnits);
    if (value < -32768 || value > 32767) throw new Error(`${value} overflows int16, use a coarser --step`);
    heights[r * stride + c] = value;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
}

const n = heights.length;
const file = `${name === values.body ? `${values.body}-${cols}x${rows}` : name}.bin.gz`;
const gz = pack(heights, stride);
fs.writeFileSync(path.join(DATA_DIR, file), gz);

const meta = {
  file,
  cols,
  rows,
  vertexCount: n,
  format: FORMAT,
  unitsPerKm,
  radiusKm: SOURCE.radiusKm,
  minKm: min / unitsPerKm,
  maxKm: max / unitsPerKm,
};
fs.writeFileSync(path.join(DATA_DIR, `${name}.json`), JSON.stringify(meta, null, 2) + '\n');

console.log(`${file}: ${(raw.length / 1e6).toFixed(2)} MB -> ${(gz.length / 1e6).toFixed(2)} MB`);
