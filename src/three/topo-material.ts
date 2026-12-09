import * as THREE from 'three';
import { RAMP } from './palette';

const MAJOR_EVERY = 5;
const CONTOUR_FLOW_SECONDS = 24;
const FILL_COLOR = '#090b10';

export interface TopoMaterial extends THREE.MeshBasicMaterial {
  setHeatmap(enabled: boolean): void;
  setMaterial(enabled: boolean): void;
  setColorMap(colorMap: THREE.Texture): void;
  setNextHeightMap(heightMap: THREE.DataTexture): void;
  setBlend(t: number): void;
  setTime(seconds: number): void;
  setHeightMap(heightMap: THREE.DataTexture): void;
}

export function createTopoMaterial(
  heightMap: THREE.DataTexture,
  minKm: number,
  maxKm: number,
  heatmap: boolean,
  contourIntervalKm = 0.25,
  // pins the thick line to sea level instead of letting it flow every MAJOR_EVERY intervals, to outline the land
  coastline = false
): TopoMaterial {
  const uniforms = {
    uHeightMap: { value: heightMap },
    uHeightMapNext: { value: heightMap },
    uBlend: { value: 0 },
    uMinKm: { value: minKm },
    uMaxKm: { value: maxKm },
    uContourInterval: { value: contourIntervalKm },
    uContourShift: { value: 0 },
    uRamp: { value: RAMP.map((hex) => new THREE.Color(hex)) },
    uHeatmap: { value: heatmap },
    uColorMap: { value: null as THREE.Texture | null },
    uHasColorMap: { value: false },
    uMaterial: { value: false },
    uFillColor: { value: new THREE.Color(FILL_COLOR) },
    uCoastline: { value: coastline },
  };

  const material = new THREE.MeshBasicMaterial() as TopoMaterial;

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute vec2 gridUv;\nattribute vec3 nextPosition;\nuniform float uBlend;\nvarying vec2 vGridUv;'
      )
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\ntransformed = mix(position, nextPosition, uBlend);\nvGridUv = gridUv;'
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        #define RAMP_SIZE ${RAMP.length}
        uniform sampler2D uHeightMap;
        uniform sampler2D uHeightMapNext;
        uniform float uBlend;
        uniform float uMinKm;
        uniform float uMaxKm;
        uniform float uContourInterval;
        uniform float uContourShift;
        uniform vec3 uRamp[RAMP_SIZE];
        uniform bool uHeatmap;
        uniform sampler2D uColorMap;
        uniform bool uHasColorMap;
        uniform bool uMaterial;
        uniform vec3 uFillColor;
        uniform bool uCoastline;
        varying vec2 vGridUv;

        vec4 bspline(float f) {
          float f2 = f * f;
          float f3 = f2 * f;
          return vec4(
            (1.0 - 3.0 * f + 3.0 * f2 - f3),
            (4.0 - 6.0 * f2 + 3.0 * f3),
            (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3),
            f3
          ) / 6.0;
        }

        // A cubic B-spline over the 4x4 heights around uv, which curves the contours smoothly between texels. The
        // texture is linearly filtered, so each pair of taps along an axis folds into one filtered read placed
        // between them by their weights: 4 reads instead of 16 (GPU Gems 2, ch. 20). The texture repeats left to
        // right and clamps at the poles, matching the wrap of the grid.
        float smoothHeight(sampler2D map, vec2 uv) {
          vec2 size = vec2(textureSize(map, 0));
          vec2 p = uv * vec2(size.x, size.y - 1.0);
          vec2 cell = floor(p);
          vec2 f = p - cell;
          vec4 wx = bspline(f.x);
          vec4 wy = bspline(f.y);
          vec2 g0 = vec2(wx.x + wx.y, wy.x + wy.y);
          vec2 g1 = vec2(wx.z + wx.w, wy.z + wy.w);
          // texel i's centre is at (i + 0.5) / size; these sit between texels cell-1 and cell, and cell+1 and cell+2
          vec2 t0 = (cell - 0.5 + vec2(wx.y, wy.y) / g0) / size;
          vec2 t1 = (cell + 1.5 + vec2(wx.w, wy.w) / g1) / size;
          // t0 and t1 jump where uv crosses a texel, so the mip level is chosen from uv's own slope instead of
          // theirs; otherwise every texel boundary would read a needlessly blurry level and show as a grid of seams
          vec2 dx = dFdx(uv);
          vec2 dy = dFdy(uv);
          return g0.y * (g0.x * textureGrad(map, t0, dx, dy).r + g1.x * textureGrad(map, vec2(t1.x, t0.y), dx, dy).r) +
            g1.y * (g0.x * textureGrad(map, vec2(t0.x, t1.y), dx, dy).r + g1.x * textureGrad(map, t1, dx, dy).r);
        }

        vec3 ramp(float t) {
          float x = clamp(t, 0.0, 1.0) * float(RAMP_SIZE - 1);
          int i = int(min(floor(x), float(RAMP_SIZE - 2)));
          return mix(uRamp[i], uRamp[i + 1], x - float(i));
        }

        float contour(float h, float interval, float width) {
          float t = h / interval;
          float d = abs(fract(t - 0.5) - 0.5) / fwidth(t);
          float halfWidth = 0.5 * width;
          return clamp(min(d + 0.5, halfWidth) - max(d - 0.5, -halfWidth), 0.0, 1.0);
        }

        // a single line where h crosses zero, the same antialiased profile as contour()
        float levelLine(float h, float width) {
          float d = abs(h) / fwidth(h);
          float halfWidth = 0.5 * width;
          return clamp(min(d + 0.5, halfWidth) - max(d - 0.5, -halfWidth), 0.0, 1.0);
        }`
      )
      .replace(
        '#include <opaque_fragment>',
        /* glsl */ `float vHeight = smoothHeight(uHeightMap, vGridUv);
        if (uBlend > 0.0) vHeight = mix(vHeight, smoothHeight(uHeightMapNext, vGridUv), uBlend);
        float heightT = clamp((vHeight - uMinKm) / (uMaxKm - uMinKm), 0.0, 1.0);
        vec3 baseColor = uHeatmap ? ramp(heightT) : vec3(1.0);
        vec3 minorColor = uHeatmap ? baseColor : vec3(mix(0.15, 1.0, heightT));
        if (uMaterial && uHasColorMap) {
          // Hue from the true-colour mosaic, lightness from height (as on the grey ramp).
          vec3 surfaceColor = texture(uColorMap, vGridUv).rgb;
          float luma = dot(surfaceColor, vec3(0.2126, 0.7152, 0.0722));
          vec3 tint = max(mix(vec3(1.0), surfaceColor / max(luma, 1e-3), 1.5), 0.0);
          minorColor = min(tint * mix(0.15, 1.0, heightT), 1.0);
          baseColor = minorColor;
        }
        float lineHeight = vHeight - uContourShift;
        float minorLine = contour(lineHeight, uContourInterval, 0.6);
        float majorLine = uCoastline
          ? levelLine(vHeight, 1.6)
          : contour(lineHeight, uContourInterval * ${MAJOR_EVERY}.0, 1.2);
        outgoingLight = mix(uFillColor, minorColor, minorLine * 0.6);
        outgoingLight = mix(outgoingLight, baseColor, majorLine);
        #include <opaque_fragment>`
      );
  };

  material.setHeatmap = (enabled) => {
    uniforms.uHeatmap.value = enabled;
  };

  material.setMaterial = (enabled) => {
    uniforms.uMaterial.value = enabled;
  };

  material.setColorMap = (colorMap) => {
    uniforms.uColorMap.value = colorMap;
    uniforms.uHasColorMap.value = true;
  };

  material.setNextHeightMap = (next) => {
    uniforms.uHeightMapNext.value = next;
  };

  material.setHeightMap = (heightMap) => {
    uniforms.uHeightMap.value = heightMap;
  };

  material.setTime = (seconds) => {
    const loop = (seconds / CONTOUR_FLOW_SECONDS) % 1;
    uniforms.uContourShift.value = loop * contourIntervalKm * MAJOR_EVERY;
  };

  material.setBlend = (t) => {
    uniforms.uBlend.value = t;
  };

  return material;
}
