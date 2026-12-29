import * as THREE from 'three';
import {
  buildHeightmap,
  type BuiltHeightmap,
  type HeightMeta,
  type HeightmapRequest,
  type MeshSize,
} from './heightmap';
import { createTopoMaterial } from './topo-material';

export type { HeightMeta };

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

/** A starting camera and planet pose, as copied with the "Copy scene" button in the solar-heightmap sandbox. */
export interface SceneState {
  distanceKm: number;
  /** Keep the camera where the scene put it instead of easing back to the default framing. */
  freeCam: boolean;
  camera: { position: Vec3; quaternion: Quat };
  planet: { quaternion: Quat };
}

export interface PlanetBody {
  /** Also the query param that forces a quality, e.g. `?moon=full` or `?moon=lite`. */
  name: string;
  exaggeration: number;
  contourIntervalKm: number;
  colorUrl?: string;
  lite: { meta: HeightMeta; url: string };
  full: { meta: HeightMeta; url: string };
}

const UPGRADE_MIN_MBPS = 25;
const THROUGHPUT_KEY = 'planet:mbps';
// Drawing-buffer width (device px) below which the full heightmap isn't worth fetching. The camera sits close to the
// surface, so even at 1024px a lite texel still spans several pixels; only the smallest canvases skip it.
const UPGRADE_MIN_PIXELS = 1024;

const MESH = { cols: 1024, rows: 512 };
// a quarter of the triangles for phones; the contours come from the height texture, so only the silhouette coarsens
const MOBILE_MESH = { cols: 512, rows: 256 };

const CAMERA_HOME = new THREE.Vector3(0, 1.05, 1.4);
const CAMERA_TARGET = new THREE.Vector3(0, 0.95, 0);
const MIN_RADIUS = 1.25;
const MAX_RADIUS = 6;
const RETURN_RATE = 4;
const AUTO_SPIN = 0.02;
const DRAG_SPEED = Math.PI;
const SPIN_DAMPING = 3;
const UPGRADE_FADE_SECONDS = 2;

export interface PlanetOptions {
  heatmap?: boolean;
  material?: boolean;
  backdrop?: (home: THREE.Camera) => THREE.Object3D;
  distanceKm?: number;
  scene?: SceneState;
  autoSpin?: boolean;
  /** Freezes the auto spin and the contour flow; dragging still turns the planet. */
  paused?: boolean;
}

export interface Planet {
  setHeatmap(enabled: boolean): void;
  setMaterial(enabled: boolean): void;
  setDistance(km: number): void;
  setScroll(progress: number): void;
  setPaused(paused: boolean): void;
  /** Resolves once the first heightmap is on screen. */
  ready: Promise<void>;
  dispose(): void;
}

async function fetchBytes(url: string) {
  const response = await fetch(url);
  const bodyStart = performance.now();
  const bytes = new Uint8Array(await response.arrayBuffer());
  const seconds = Math.max((performance.now() - bodyStart) / 1000, 1e-3);
  const timing = performance.getEntriesByName(response.url).at(-1) as PerformanceResourceTiming | undefined;
  const cached = timing?.transferSize === 0;
  return { bytes, cached, mbps: (bytes.length * 8) / seconds / 1e6 };
}

function shouldUpgrade(mbps: number, cached: boolean, qualityOverride: string | null) {
  if (qualityOverride === 'full') return true;
  if (qualityOverride === 'lite') return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } })
    .connection;
  if (connection?.saveData || /2g|3g/.test(connection?.effectiveType ?? '')) return false;
  try {
    // A cache hit says nothing about the network, so fall back to the last real measurement.
    if (cached) mbps = Number(localStorage.getItem(THROUGHPUT_KEY) ?? 0);
    else localStorage.setItem(THROUGHPUT_KEY, String(mbps));
  } catch {
    if (cached) return false;
  }
  return mbps >= UPGRADE_MIN_MBPS;
}

// One worker decodes every heightmap and builds its mesh, so the page stays responsive while it works. Requests are
// matched to replies by id. If workers aren't available the same code runs here instead.
let worker: Worker | null | undefined;
let nextId = 0;
const pending = new Map<number, { resolve: (built: BuiltHeightmap) => void; reject: (error: Error) => void }>();

const getWorker = () => {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL('./height-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<{ id: number; built?: BuiltHeightmap; error?: string }>) => {
      const request = pending.get(data.id);
      pending.delete(data.id);
      if (data.built) request?.resolve(data.built);
      else request?.reject(new Error(data.error));
    };
  } catch {
    worker = null;
  }
  return worker;
};

const buildOffThread = (request: HeightmapRequest) => {
  const target = getWorker();
  if (!target) return buildHeightmap(request);
  return new Promise<BuiltHeightmap>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    // the compressed bytes are handed over rather than copied
    target.postMessage({ id, request }, [request.bytes.buffer]);
  });
};

/** Decodes a compressed heightmap in the worker and wraps the result as a mesh and height texture. */
export async function loadHeightmap(
  bytes: Uint8Array<ArrayBuffer>,
  meta: HeightMeta,
  exaggeration: number,
  mesh: MeshSize
) {
  const built = await buildOffThread({ bytes, meta, exaggeration, mesh });

  // Half floats are filterable, which lets the shader read its smooth height in 4 filtered taps instead of 16. The
  // map wraps around the planet left to right, and stops at the poles.
  const heightTexture = new THREE.DataTexture(
    built.heights,
    built.width,
    built.height,
    THREE.RedFormat,
    THREE.HalfFloatType
  );
  heightTexture.magFilter = THREE.LinearFilter;
  // Built in the worker: GPUs can't be relied on to generate mips for half floats themselves. Anisotropic filtering
  // keeps the edge-on limb from blurring more than it needs to.
  heightTexture.mipmaps = built.mipmaps;
  heightTexture.generateMipmaps = false;
  heightTexture.minFilter = THREE.LinearMipmapLinearFilter;
  heightTexture.anisotropy = 4;
  heightTexture.wrapS = THREE.RepeatWrapping;
  heightTexture.wrapT = THREE.ClampToEdgeWrapping;
  heightTexture.needsUpdate = true;

  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(new THREE.BufferAttribute(built.index, 1));
  const positionAttribute = new THREE.BufferAttribute(built.position, 3);
  geometry.setAttribute('position', positionAttribute);
  geometry.setAttribute('nextPosition', positionAttribute);
  geometry.setAttribute('gridUv', new THREE.BufferAttribute(built.gridUv, 2));
  return { geometry, heightTexture };
}

export function createPlanet(
  canvas: HTMLCanvasElement,
  body: PlanetBody,
  {
    heatmap = true,
    material = false,
    distanceKm = 1300,
    scene: start,
    backdrop: createBackdrop,
    autoSpin = true,
    paused = false,
  }: PlanetOptions = {}
): Planet {
  const { meta: fullMeta, url: fullUrl } = body.full;
  const { meta: liteMeta, url: liteUrl } = body.lite;
  const qualityOverride = new URLSearchParams(location.search).get(body.name);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  // reduce the pixel density if on mobile :(
  const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, coarsePointer ? 1.5 : 2));
  // checking each shader for errors makes the main thread wait for the GPU to finish compiling it
  renderer.debug.checkShaderErrors = import.meta.env.DEV;
  const gl = renderer.getContext();
  // set whenever something changes the picture, so a paused, settled planet can skip drawing frames
  let needsRender = true;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 100);
  const planet = new THREE.Group();
  scene.add(planet);

  const homeDirection = CAMERA_HOME.clone().normalize();
  const homeDistance = CAMERA_HOME.length();
  const homePosition = new THREE.Vector3();
  const homeQuaternion = new THREE.Quaternion();
  const aim = new THREE.Vector3();
  const pose = new THREE.Camera();

  let freeCam = false;
  const setDistance = (km: number) => {
    const distance = THREE.MathUtils.clamp(1 + km / fullMeta.radiusKm, MIN_RADIUS, MAX_RADIUS);
    if (freeCam) {
      homePosition.setLength(distance);
      return;
    }
    const t = THREE.MathUtils.clamp((distance - homeDistance) / (MAX_RADIUS - homeDistance), 0, 1);
    homePosition.copy(homeDirection).multiplyScalar(distance);
    aim.lerpVectors(CAMERA_TARGET, new THREE.Vector3(), t);
    pose.position.copy(homePosition);
    pose.lookAt(aim);
    homeQuaternion.copy(pose.quaternion);
  };
  setDistance(start?.distanceKm ?? distanceKm);
  if (start) {
    freeCam = start.freeCam;
    if (freeCam) {
      homePosition.fromArray(start.camera.position);
      homeQuaternion.fromArray(start.camera.quaternion);
    }
    planet.quaternion.fromArray(start.planet.quaternion);
  } else {
    // Put the poles on the horizontal axis, outside the visible lunar cap.
    // Start over the cratered far side and keep the original downward drift.
    planet.rotateZ(-Math.PI / 2);
    planet.rotateY(Math.PI / 2);
  }
  camera.position.copy(start ? new THREE.Vector3(...start.camera.position) : homePosition);
  camera.quaternion.copy(start ? new THREE.Quaternion(...start.camera.quaternion) : homeQuaternion);

  let backdrop: THREE.Object3D | undefined;
  if (createBackdrop) {
    const home = new THREE.Camera();
    home.position.copy(homePosition);
    home.quaternion.copy(homeQuaternion);
    backdrop = createBackdrop(home);
    scene.add(backdrop);
  }

  let topAngle = 0;
  const resize = () => {
    const { clientWidth, clientHeight } = canvas;
    renderer.setSize(clientWidth, clientHeight, false);
    if (!clientWidth || !clientHeight) return;
    // Extend the opening shot upward so the horizon can sweep all the way past the heading.
    const frame = parseFloat(getComputedStyle(canvas).getPropertyValue('--moon-frame')) || 1;
    const frameHeight = clientHeight * frame;
    camera.setViewOffset(clientWidth, frameHeight, 0, frameHeight - clientHeight, clientWidth, clientHeight);
    const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
    topAngle = Math.atan((2 / frame - 1) * Math.tan(halfFov));
    needsRender = true;
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();

  let dragPointer: number | null = null;
  let lastX = 0;
  let lastY = 0;
  let pendingX = 0;
  let pendingY = 0;
  const spin = new THREE.Vector2();
  const dragVelocity = new THREE.Vector2();

  const onPointerDown = (e: PointerEvent) => {
    // touch drags are left to the page so phones can scroll past the planet
    if (dragPointer !== null || e.button !== 0 || e.pointerType === 'touch') return;
    dragPointer = e.pointerId;
    lastX = e.clientX;
    lastY = e.clientY;
    spin.set(0, 0);
    canvas.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerId !== dragPointer) return;
    pendingX += e.clientX - lastX;
    pendingY += e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
  };
  const onPointerUp = (e: PointerEvent) => {
    if (e.pointerId === dragPointer) dragPointer = null;
  };
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);

  // Both heightmaps share the full map's height range so colours and framing don't jump on upgrade.
  const planetRadius = 1 + (fullMeta.maxKm / fullMeta.radiusKm) * body.exaggeration;
  const centerInView = new THREE.Vector3();
  const restPose = new THREE.Quaternion();
  let scrollProgress = 0;
  const scrollTilt = () => {
    if (scrollProgress <= 0) return 0;
    camera.updateMatrixWorld();
    centerInView.set(0, 0, 0).applyMatrix4(camera.matrixWorldInverse);
    const reach = Math.hypot(centerInView.y, centerInView.z);
    if (reach <= planetRadius) return 0;
    const facing = Math.atan2(centerInView.z, centerInView.y);
    const spread = Math.acos(planetRadius / reach);
    const lowestAngle = Math.atan(Math.min(Math.tan(facing + spread), Math.tan(facing - spread)));
    return scrollProgress * (lowestAngle - topAngle);
  };

  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const timer = new THREE.Timer();
  // only advances while playing, so the contours pick up where they stopped
  let flowSeconds = 0;
  const frame = (time: number) => {
    timer.update(time);
    const dt = Math.min(timer.getDelta(), 0.1);
    if (!paused) flowSeconds += dt;
    const ease = 1 - Math.exp(-RETURN_RATE * dt);
    camera.position.lerp(homePosition, ease);
    camera.quaternion.slerp(homeQuaternion, ease);
    right.set(1, 0, 0).applyQuaternion(camera.quaternion);
    up.set(0, 1, 0).applyQuaternion(camera.quaternion);

    if (dragPointer !== null) {
      const scale = DRAG_SPEED / Math.max(canvas.clientHeight, 1);
      if (dt > 0)
        spin.lerp(dragVelocity.set(pendingX * scale, pendingY * scale).divideScalar(dt), 1 - Math.exp(-20 * dt));
      planet.rotateOnWorldAxis(up, pendingX * scale);
      planet.rotateOnWorldAxis(right, pendingY * scale);
    } else {
      spin.multiplyScalar(Math.exp(-SPIN_DAMPING * dt));
      planet.rotateOnWorldAxis(up, spin.x * dt);
      planet.rotateOnWorldAxis(right, spin.y * dt);
      if (autoSpin && !paused) planet.rotateY(AUTO_SPIN * dt);
    }
    pendingX = 0;
    pendingY = 0;

    mesh?.material.setTime(flowSeconds);

    if (upgrade) {
      upgrade.t = Math.min(upgrade.t + dt / UPGRADE_FADE_SECONDS, 1);
      mesh?.material.setBlend(upgrade.t * upgrade.t * (3 - 2 * upgrade.t));
      if (upgrade.t >= 1) finishUpgrade();
    }

    // paused with nothing moving: the last frame is still on the canvas, so there's nothing to draw
    const settled =
      paused &&
      dragPointer === null &&
      !upgrade &&
      spin.lengthSq() < 1e-8 &&
      camera.position.distanceToSquared(homePosition) < 1e-10 &&
      camera.quaternion.angleTo(homeQuaternion) < 1e-5;
    if (settled && !needsRender) return;
    needsRender = false;

    if (scrollProgress >= 1) return;
    restPose.copy(camera.quaternion);
    camera.rotateX(scrollTilt());
    renderer.render(scene, camera);
    // Chrome only submits a canvas's GL work when it's composited, so a planet drawing behind opacity: 0 would
    // queue every frame (and its first uploads) for the GPU to chew through the moment it fades in.
    gl.flush();
    camera.quaternion.copy(restPose);
  };

  // Only animate while the canvas is on screen, so a planet further down the page costs nothing until reached.
  let visible = false;
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    needsRender = true;
    renderer.setAnimationLoop(visible ? frame : null);
  });
  visibility.observe(canvas);

  let disposed = false;
  let mesh: THREE.Mesh<THREE.BufferGeometry, ReturnType<typeof createTopoMaterial>> | undefined;
  let heightTexture: THREE.DataTexture | undefined;
  let colorMap: THREE.Texture | undefined;
  let upgrade: { t: number; geometry: THREE.BufferGeometry; heightTexture: THREE.DataTexture } | undefined;

  // fetched bytes to a mesh, in the worker; null if the planet was disposed while it worked
  const load = async (bytes: Uint8Array<ArrayBuffer>, meta: HeightMeta) => {
    const built = await loadHeightmap(bytes, meta, body.exaggeration, coarsePointer ? MOBILE_MESH : MESH);
    if (!disposed) return built;
    built.geometry.dispose();
    built.heightTexture.dispose();
    return null;
  };

  const showHeights = async (built: Awaited<ReturnType<typeof loadHeightmap>>) => {
    needsRender = true;
    if (!mesh) {
      heightTexture = built.heightTexture;
      const created = new THREE.Mesh(
        built.geometry,
        createTopoMaterial(heightTexture, fullMeta.minKm, fullMeta.maxKm, heatmap, body.contourIntervalKm)
      );
      mesh = created;
      mesh.material.setMaterial(material);
      if (colorMap) mesh.material.setColorMap(colorMap);
      // compile the shaders off the main thread where the browser can (KHR_parallel_shader_compile) before the mesh
      // goes on screen, instead of stalling the first frame that draws it
      await renderer.compileAsync(created, camera, scene).catch(() => {});
      if (disposed) return;
      planet.add(created);
      needsRender = true;
      return;
    }
    // Same grid at both resolutions, so the new heights blend in on the existing mesh rather than
    // overlaying a second one (which would z-fight).
    mesh.geometry.setAttribute('nextPosition', built.geometry.getAttribute('position'));
    mesh.material.setNextHeightMap(built.heightTexture);
    upgrade = { t: 0, geometry: built.geometry, heightTexture: built.heightTexture };
    // Nobody is watching, so skip the fade rather than play it when the planet scrolls into view.
    if (!visible) finishUpgrade();
  };

  const finishUpgrade = () => {
    if (!mesh || !upgrade) return;
    const previous = { geometry: mesh.geometry, heightTexture };
    mesh.geometry = upgrade.geometry;
    heightTexture = upgrade.heightTexture;
    mesh.material.setHeightMap(heightTexture);
    mesh.material.setNextHeightMap(heightTexture);
    mesh.material.setBlend(0);
    upgrade = undefined;
    needsRender = true;
    // Detach the shared attribute first so disposing the old geometry doesn't free the new one's buffer.
    previous.geometry.deleteAttribute('nextPosition');
    previous.geometry.dispose();
    previous.heightTexture?.dispose();
  };

  // Loads alongside the heights; until it lands the contours keep the heat map or grey ramp.
  if (body.colorUrl) {
    new THREE.TextureLoader().loadAsync(body.colorUrl).then((texture) => {
      if (disposed) return texture.dispose();
      texture.colorSpace = THREE.SRGBColorSpace;
      // Row 0 is the north pole, matching gridUv.y = 0.
      texture.flipY = false;
      texture.wrapS = THREE.RepeatWrapping;
      texture.anisotropy = 4;
      colorMap = texture;
      mesh?.material.setColorMap(texture);
      needsRender = true;
    });
  }

  let markReady = () => {};
  const ready = new Promise<void>((resolve) => (markReady = resolve));

  (async () => {
    if (qualityOverride === 'full') {
      const full = await load((await fetchBytes(fullUrl)).bytes, fullMeta);
      if (full) await showHeights(full);
      markReady();
      return;
    }
    const lite = await fetchBytes(liteUrl);
    if (disposed) return;
    const liteBuilt = await load(lite.bytes, liteMeta);
    if (!liteBuilt) return;
    await showHeights(liteBuilt);
    markReady();
    if (disposed || !shouldUpgrade(lite.mbps, lite.cached, qualityOverride)) return;
    // touch devices and tiny canvases keep the lite map (unless forced with ?moon=full): the 6.8 MB download and the
    // 17 MB height texture cost more there than the extra detail is worth
    if (qualityOverride !== 'full' && (coarsePointer || renderer.domElement.width < UPGRADE_MIN_PIXELS)) return;
    // the upgrade is a big download and decode, so it waits until the page has settled
    await new Promise((resolve) =>
      'requestIdleCallback' in window ? requestIdleCallback(resolve, { timeout: 4000 }) : setTimeout(resolve, 1000)
    );
    if (disposed) return;
    const full = await fetchBytes(fullUrl);
    if (disposed) return;
    const fullBuilt = await load(full.bytes, fullMeta);
    if (fullBuilt) showHeights(fullBuilt);
  })();

  return {
    setHeatmap(enabled) {
      heatmap = enabled;
      mesh?.material.setHeatmap(enabled);
      needsRender = true;
    },
    setMaterial(enabled) {
      material = enabled;
      mesh?.material.setMaterial(enabled);
      needsRender = true;
    },
    setDistance(km) {
      setDistance(km);
      needsRender = true;
    },
    ready,
    setScroll(progress) {
      scrollProgress = THREE.MathUtils.clamp(progress, 0, 1);
      // Let the distant Earth recede before its dark side crosses the white lettering.
      if (backdrop) {
        const scale = 1 - THREE.MathUtils.smoothstep(scrollProgress, 0, 0.065);
        backdrop.visible = scale > 0;
        backdrop.scale.setScalar(scale);
      }
      needsRender = true;
    },
    setPaused(value) {
      paused = value;
      needsRender = true;
    },
    dispose() {
      disposed = true;
      renderer.setAnimationLoop(null);
      observer.disconnect();
      visibility.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      mesh?.geometry.dispose();
      mesh?.material.dispose();
      heightTexture?.dispose();
      colorMap?.dispose();
      upgrade?.geometry.dispose();
      upgrade?.heightTexture.dispose();
      backdrop?.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        object.geometry.dispose();
        object.material.dispose();
      });
      renderer.dispose();
    },
  };
}
