export interface BoidsOptions {
  host: HTMLElement;
  follow: HTMLElement[];
  colors: string[];
  count?: number;
  paused?: boolean;
  hidden?: boolean;
}

export interface BoidsController {
  play: () => void;
  pause: () => void;
  toggle: () => void;
  hide: () => void;
  show: () => void;
  readonly paused: boolean;
  readonly hidden: boolean;
  destroy: () => void;
}

interface Boid {
  x: number;
  y: number;
  vx: number;
  vy: number;
  flock: number;
}

const VIEW = 50;
const SEPARATION = 18;
const MAX_SPEED = 1.6;
const MIN_SPEED = 0.8;
const MAX_FORCE = 0.04;

const ALIGN = 1;
const COHERE = 0.8;
const SEPARATE = 1.6;

const REPEL_RADIUS = 120;
const REPEL = 0.6;

const EDGE = 80;
const TURN = 0.08;

const AREA_PER_BOID = 12000;
const MIN_COUNT = 40;
const MAX_COUNT = 800;

const SIZE = 4;
const SPREAD = 1.3;
const ALPHA = 0.5;

const MARGIN = SIZE * 2;

const GROUP_MIN = 6;
const GROUP_MAX = 18;
// well inside VIEW, so every boid starts able to see the rest of its group
const GROUP_RADIUS = 30;
const GROUP_HEADING_JITTER = 0.6;

const WARM_UP = 300;
// a little longer than the .boids fade-out, after which the hidden flock stops being drawn or moved at all
const HIDE_FADE_MS = 700;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export const createBoids = (canvas: HTMLCanvasElement, options: BoidsOptions): BoidsController => {
  const ctx = canvas.getContext('2d')!;
  const { host, follow, colors } = options;

  let width = 0;
  let height = 0;
  let viewHeight = 0;
  let offset = 0;

  let boids: Boid[] = [];
  let pointer: { clientX: number; clientY: number } | null = null;

  let cols = 0;
  let rows = 0;
  let grid: Boid[][] = [];

  let paused = options.paused ?? false;
  let hidden = options.hidden ?? false;
  let visible = false;
  let dirty = true;
  let frame = 0;
  let last = 0;
  let hiddenAt = 0;
  // the host's place on screen, read once a frame in place() and reused by step()
  let hostLeft = 0;
  let hostTop = 0;

  // the steering force towards (x, y) for the boid moving at (vx, vy), written to steerX and steerY rather than
  // returned, so the hundreds of boids don't allocate a pair of numbers each, every frame
  let steerX = 0;
  let steerY = 0;
  const steer = (x: number, y: number, vx: number, vy: number) => {
    const len = Math.hypot(x, y);
    if (len === 0) {
      steerX = 0;
      steerY = 0;
      return;
    }
    steerX = (x / len) * MAX_SPEED - vx;
    steerY = (y / len) * MAX_SPEED - vy;
    const force = Math.hypot(steerX, steerY);
    if (force > MAX_FORCE) {
      steerX = (steerX / force) * MAX_FORCE;
      steerY = (steerY / force) * MAX_FORCE;
    }
  };

  // a small preformed flock: one colour, bunched around a point and roughly heading the same way
  const spawnGroup = (): Boid[] => {
    const size = GROUP_MIN + Math.floor(Math.random() * (GROUP_MAX - GROUP_MIN + 1));
    const flock = Math.floor(Math.random() * colors.length);
    const cx = Math.random() * width;
    const cy = EDGE + Math.random() * Math.max(0, height - EDGE * 2);
    const heading = Math.random() * Math.PI * 2;

    return Array.from({ length: size }, () => {
      // square root keeps the group evenly filled rather than packed at the centre
      const r = Math.sqrt(Math.random()) * GROUP_RADIUS;
      const a = Math.random() * Math.PI * 2;
      const angle = heading + (Math.random() - 0.5) * GROUP_HEADING_JITTER;
      const speed = MIN_SPEED + Math.random() * (MAX_SPEED - MIN_SPEED);
      return {
        x: cx + Math.cos(a) * r,
        y: clamp(cy + Math.sin(a) * r, 0, height),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        flock,
      };
    });
  };

  const resizeWorld = () => {
    width = host.clientWidth;
    height = host.clientHeight;
    cols = Math.max(1, Math.ceil(width / VIEW));
    rows = Math.max(1, Math.ceil(height / VIEW));
    grid = Array.from({ length: cols * rows }, () => []);

    const count = options.count ?? Math.round(clamp((width * height) / AREA_PER_BOID, MIN_COUNT, MAX_COUNT));
    while (boids.length < count) boids.push(...spawnGroup());
    boids.length = count;

    for (const boid of boids) {
      boid.x = clamp(boid.x, 0, width);
      boid.y = clamp(boid.y, 0, height);
    }
    dirty = true;
  };

  const resizeView = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    viewHeight = window.innerHeight;
    follow.forEach((element) => (element.style.height = `${viewHeight}px`));
    // setting a canvas's size clears and reallocates it, even to the same size, so only when it changes
    const canvasWidth = Math.round(width * dpr);
    const canvasHeight = Math.round(viewHeight * dpr);
    if (canvas.width !== canvasWidth || canvas.height !== canvasHeight) {
      canvas.width = canvasWidth;
      canvas.height = canvasHeight;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    dirty = true;
  };

  const cellOf = (x: number, y: number) =>
    clamp(Math.floor(y / VIEW), 0, rows - 1) * cols + clamp(Math.floor(x / VIEW), 0, cols - 1);

  const step = (dt: number) => {
    grid.forEach((cell) => (cell.length = 0));
    for (const boid of boids) grid[cellOf(boid.x, boid.y)].push(boid);

    let px = 0;
    let py = 0;
    if (pointer) {
      px = pointer.clientX - hostLeft;
      py = pointer.clientY - hostTop;
    }

    for (const boid of boids) {
      let alignX = 0;
      let alignY = 0;
      let cohereX = 0;
      let cohereY = 0;
      let separateX = 0;
      let separateY = 0;
      let mates = 0;

      const col = Math.floor(boid.x / VIEW);
      const row = Math.floor(boid.y / VIEW);

      for (let r = Math.max(0, row - 1); r <= Math.min(rows - 1, row + 1); r++) {
        for (let c = Math.max(0, col - 1); c <= Math.min(cols - 1, col + 1); c++) {
          for (const other of grid[r * cols + c]) {
            if (other === boid) continue;
            const dx = other.x - boid.x;
            const dy = other.y - boid.y;
            const dist = Math.hypot(dx, dy);
            if (dist > VIEW || dist === 0) continue;

            if (dist < SEPARATION) {
              separateX -= dx / dist / dist;
              separateY -= dy / dist / dist;
            }

            if (other.flock === boid.flock) {
              alignX += other.vx;
              alignY += other.vy;
              cohereX += other.x;
              cohereY += other.y;
              mates++;
            }
          }
        }
      }

      let ax = 0;
      let ay = 0;

      if (mates > 0) {
        steer(alignX, alignY, boid.vx, boid.vy);
        ax += steerX * ALIGN;
        ay += steerY * ALIGN;
        steer(cohereX / mates - boid.x, cohereY / mates - boid.y, boid.vx, boid.vy);
        ax += steerX * COHERE;
        ay += steerY * COHERE;
      }

      steer(separateX, separateY, boid.vx, boid.vy);
      ax += steerX * SEPARATE;
      ay += steerY * SEPARATE;

      if (boid.y < EDGE) ay += (1 - boid.y / EDGE) * TURN;
      else if (boid.y > height - EDGE) ay -= (1 - (height - boid.y) / EDGE) * TURN;

      if (pointer) {
        const dx = boid.x - px;
        const dy = boid.y - py;
        const dist = Math.hypot(dx, dy);
        if (dist < REPEL_RADIUS && dist > 0) {
          const push = (1 - dist / REPEL_RADIUS) * REPEL;
          ax += (dx / dist) * push;
          ay += (dy / dist) * push;
        }
      }

      boid.vx += ax * dt;
      boid.vy += ay * dt;

      const speed = Math.hypot(boid.vx, boid.vy);
      const clamped = clamp(speed, MIN_SPEED, MAX_SPEED);
      boid.vx = (boid.vx / speed) * clamped;
      boid.vy = (boid.vy / speed) * clamped;
    }

    for (const boid of boids) {
      boid.x += boid.vx * dt;
      boid.y = clamp(boid.y + boid.vy * dt, 0, height);

      if (boid.x < -MARGIN) boid.x += width + MARGIN * 2;
      else if (boid.x > width + MARGIN) boid.x -= width + MARGIN * 2;
    }
  };

  const draw = () => {
    ctx.clearRect(0, 0, width, viewHeight);
    ctx.globalAlpha = ALPHA;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'miter';
    ctx.lineCap = 'round';

    const top = offset - MARGIN;
    const bottom = offset + viewHeight + MARGIN;

    colors.forEach((color, flock) => {
      ctx.beginPath();
      for (const boid of boids) {
        if (boid.flock !== flock || boid.y < top || boid.y > bottom) continue;
        const speed = Math.hypot(boid.vx, boid.vy);
        const cos = boid.vx / speed;
        const sin = boid.vy / speed;
        const x = boid.x;
        const y = boid.y - offset;
        const backX = x - cos * SIZE;
        const backY = y - sin * SIZE;
        const armX = -sin * SIZE * SPREAD;
        const armY = cos * SIZE * SPREAD;

        ctx.moveTo(backX + armX, backY + armY);
        ctx.lineTo(x + cos * SIZE, y + sin * SIZE);
        ctx.lineTo(backX - armX, backY - armY);
      }
      ctx.strokeStyle = color;
      ctx.stroke();
    });
  };

  const place = () => {
    const rect = host.getBoundingClientRect();
    hostLeft = rect.left;
    hostTop = rect.top;
    const next = clamp(-rect.top, 0, Math.max(0, height - viewHeight));
    if (next === offset && !dirty) return false;
    offset = next;
    follow.forEach((element) => (element.style.transform = `translate3d(0, ${offset}px, 0)`));
    return true;
  };

  const tick = (now: number) => {
    // once the hidden flock has faded out there's nothing to draw; show() starts the loop again
    if (hidden && now - hiddenAt > HIDE_FADE_MS) {
      frame = 0;
      return;
    }
    const dt = Math.min((now - last) / (1000 / 60), 3);
    last = now;

    const moved = place();
    const running = !paused && !hidden;
    if (running) step(dt);
    if (running || moved || dirty) draw();
    dirty = false;

    frame = requestAnimationFrame(tick);
  };

  const run = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!visible || document.hidden) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    pointer = { clientX: event.clientX, clientY: event.clientY };
  };
  const onPointerLeave = () => (pointer = null);
  const onResize = () => resizeView();

  const resizeObserver = new ResizeObserver(() => {
    resizeWorld();
    resizeView();
  });
  const visibilityObserver = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    run();
  });

  resizeWorld();
  resizeView();
  // a paused flock starts already flocked: the warm-up runs in idle time, a few steps at a time, so it doesn't hold
  // up the page while it loads
  if (paused) {
    let remaining = WARM_UP;
    const idle = (work: (deadline: { timeRemaining(): number }) => void) =>
      'requestIdleCallback' in window ? requestIdleCallback(work) : setTimeout(() => work({ timeRemaining: () => 8 }));
    const warmUp = (deadline: { timeRemaining(): number }) => {
      while (remaining > 0 && deadline.timeRemaining() > 1) {
        step(1);
        remaining--;
      }
      dirty = true;
      if (remaining > 0) idle(warmUp);
    };
    idle(warmUp);
  }

  resizeObserver.observe(host);
  visibilityObserver.observe(host);
  window.addEventListener('resize', onResize);
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  document.documentElement.addEventListener('pointerleave', onPointerLeave);
  document.addEventListener('visibilitychange', run);

  const controller: BoidsController = {
    play: () => (paused = false),
    pause: () => (paused = true),
    toggle: () => (paused = !paused),
    hide: () => {
      if (!hidden) hiddenAt = performance.now();
      hidden = true;
    },
    show: () => {
      hidden = false;
      dirty = true;
      if (!frame) run();
    },
    get paused() {
      return paused;
    },
    get hidden() {
      return hidden;
    },
    destroy: () => {
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      visibilityObserver.disconnect();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', run);
    },
  };

  return controller;
};
