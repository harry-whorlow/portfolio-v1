// Decodes heightmaps and builds planet meshes off the main thread; see heightmap.ts and loadHeightmap in planet.ts.
import { buildHeightmap, type HeightmapRequest } from './heightmap';

self.onmessage = async ({ data }: MessageEvent<{ id: number; request: HeightmapRequest }>) => {
  try {
    const built = await buildHeightmap(data.request);
    // the arrays are handed over rather than copied
    self.postMessage(
      { id: data.id, built },
      {
        transfer: [
          built.position.buffer,
          built.gridUv.buffer,
          built.index.buffer,
          ...built.mipmaps.map((mip) => mip.data.buffer),
        ],
      }
    );
  } catch (error) {
    self.postMessage({ id: data.id, error: String(error) });
  }
};
