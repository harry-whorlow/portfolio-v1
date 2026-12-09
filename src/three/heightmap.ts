// Turns a compressed heightmap into everything the GPU needs: the sphere mesh and the height texture. It has no
// three.js in it so it can run in a worker (height-worker.ts) and keep this work off the main thread.

export interface HeightMeta {
  file: string;
  format: string;
  cols: number;
  rows: number;
  unitsPerKm: number;
  radiusKm: number;
  minKm: number;
  maxKm: number;
}

export interface MeshSize {
  cols: number;
  rows: number;
}

export interface HeightmapRequest {
  bytes: Uint8Array<ArrayBuffer>;
  meta: HeightMeta;
  exaggeration: number;
  mesh: MeshSize;
}

export interface BuiltHeightmap {
  position: Float32Array<ArrayBuffer>;
  gridUv: Float32Array<ArrayBuffer>;
  index: Uint32Array<ArrayBuffer>;
  /** Heights in km as half floats, `width` by `height`, for a filterable RedFormat HalfFloatType texture. */
  heights: Uint16Array<ArrayBuffer>;
  width: number;
  height: number;
  /** The full mip chain, level 0 (`heights`) down to 1x1, each level box-filtered from the one above. */
  mipmaps: { data: Uint16Array<ArrayBuffer>; width: number; height: number }[];
}

async function decompress(bytes: Uint8Array<ArrayBuffer>) {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return bytes;
}

// The packing is described in scripts/compress-heightmap.mjs: low bytes then high bytes, each value the zigzagged
// difference from a guess of left + above - above-left (Int16Array wraps the sums back into range).
function unpackHeights(bytes: Uint8Array, meta: HeightMeta) {
  const count = bytes.length / 2;
  const stride = meta.cols + 1;
  const heights = new Int16Array(count);
  if (meta.format === 'int16le-grad-zigzag-split-gzip') {
    const delta = (i: number) => {
      const z = bytes[i] | (bytes[count + i] << 8);
      return (z >>> 1) ^ -(z & 1);
    };
    heights[0] = delta(0);
    for (let i = 1; i < stride; i++) heights[i] = heights[i - 1] + delta(i);
    for (let row = stride; row < count; row += stride) {
      heights[row] = heights[row - stride] + delta(row);
      for (let i = row + 1; i < row + stride; i++)
        heights[i] = heights[i - 1] + heights[i - stride] - heights[i - stride - 1] + delta(i);
    }
    return heights;
  }
  // the older row-delta format: each value is the difference from its left neighbour
  for (let row = 0; row < count; row += stride) {
    let prev = 0;
    for (let i = row; i < row + stride; i++) {
      heights[i] = prev + (bytes[i] | (bytes[count + i] << 8));
      prev = heights[i];
    }
  }
  return heights;
}

// float32 to IEEE half float, rounded to nearest. Heights only reach about ±21 km, so overflow never happens, but
// it's handled anyway.
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function toHalf(value: number) {
  f32[0] = value;
  const bits = u32[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  const mantissa = bits & 0x7fffff;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    return sign | ((((mantissa | 0x800000) >> (1 - exponent)) + 0x1000) >> 13);
  }
  if (exponent >= 31) return sign | 0x7c00;
  // adding (not or-ing) lets a rounding carry spill into the exponent, which is the correct result
  return sign | ((exponent << 10) + ((mantissa + 0x1000) >> 13));
}

export async function buildHeightmap({ bytes, meta, exaggeration, mesh }: HeightmapRequest): Promise<BuiltHeightmap> {
  const raw = unpackHeights(await decompress(bytes), meta);
  const stride = meta.cols + 1;
  const kmPerUnit = 1 / meta.unitsPerKm;

  // the texture drops the last column, which repeats the first (the texture wraps around instead)
  const width = meta.cols;
  const height = meta.rows + 1;
  const km = new Float32Array(width * height);
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) km[r * width + c] = raw[r * stride + c] * kmPerUnit;
  }
  const mipmaps = buildMipmaps(km, width, height);
  const heights = mipmaps[0].data;

  const { cols, rows } = mesh;
  const count = (cols + 1) * (rows + 1);
  const position = new Float32Array(count * 3);
  const gridUv = new Float32Array(count * 2);
  const degToRad = Math.PI / 180;

  for (let r = 0; r <= rows; r++) {
    const lat = (90 - (r / rows) * 180) * degToRad;
    const dataRow = Math.round((r / rows) * meta.rows);
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    for (let c = 0; c <= cols; c++) {
      const lon = (-180 + (c / cols) * 360) * degToRad;
      const dataCol = Math.round((c / cols) * meta.cols) % meta.cols;
      const i = r * (cols + 1) + c;
      const scale = 1 + ((raw[dataRow * stride + dataCol] * kmPerUnit) / meta.radiusKm) * exaggeration;
      position[i * 3] = cosLat * Math.sin(lon) * scale;
      position[i * 3 + 1] = sinLat * scale;
      position[i * 3 + 2] = cosLat * Math.cos(lon) * scale;
      gridUv[i * 2] = c / cols;
      gridUv[i * 2 + 1] = r / rows;
    }
  }

  // two triangles a cell, except one at the poles where the top or bottom edge has shrunk to a point
  const index = new Uint32Array(cols * rows * 6 - cols * 6);
  let n = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + cols + 1;
      if (r > 0) {
        index[n++] = a;
        index[n++] = b;
        index[n++] = a + 1;
      }
      if (r < rows - 1) {
        index[n++] = b;
        index[n++] = b + 1;
        index[n++] = a + 1;
      }
    }
  }

  return { position, gridUv, index, heights, width, height, mipmaps };
}

const toHalves = (values: Float32Array) => {
  const halves = new Uint16Array(values.length);
  for (let i = 0; i < values.length; i++) halves[i] = toHalf(values[i]);
  return halves;
};

// Near the limb the surface is seen edge-on, so one pixel covers many texels. Without mips the shader would read
// whichever texels it happened to land on, and as the planet turns those change every frame, which crawls. Each level
// halves the one above (rounding down, as WebGL expects) by averaging 2x2 blocks, in float32 so the error doesn't build
// up level on level; the odd last row or column of a level is dropped.
function buildMipmaps(level: Float32Array, width: number, height: number) {
  const mipmaps = [{ data: toHalves(level), width, height }];
  while (width > 1 || height > 1) {
    const w = Math.max(1, width >> 1);
    const h = Math.max(1, height >> 1);
    const next = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.min(y * 2, height - 1) * width;
      const y1 = Math.min(y * 2 + 1, height - 1) * width;
      for (let x = 0; x < w; x++) {
        const x0 = Math.min(x * 2, width - 1);
        const x1 = Math.min(x * 2 + 1, width - 1);
        next[y * w + x] = (level[y0 + x0] + level[y0 + x1] + level[y1 + x0] + level[y1 + x1]) / 4;
      }
    }
    level = next;
    width = w;
    height = h;
    mipmaps.push({ data: toHalves(level), width, height });
  }
  return mipmaps;
}
