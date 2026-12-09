// The page's scrollbar: a thin white handle floating over the right edge, inverted by a difference blend so it reads
// on light and dark sections alike. Native scrollbars can't blend with the page, so the native one is hidden (see
// .page-scrollbar in layouts/Body) and this one follows the window's scroll. It replaces OverlayScrollbars, matching
// its "difference" theme: a 10px bar with 2px padding, a 33px minimum handle, and drag-to-scroll.

const PADDING = 2;
const MIN_HANDLE = 33;

export function createPageScrollbar() {
  const root = document.documentElement;
  const bar = document.createElement('div');
  bar.className = 'page-scrollbar';
  bar.setAttribute('aria-hidden', 'true');
  const handle = document.createElement('div');
  handle.className = 'page-scrollbar-handle';
  bar.append(handle);
  document.body.append(bar);

  // layout is read once per change and cached, so scrolling only reads scrollY
  let viewHeight = 0;
  let scrollHeight = 0;
  let track = 0;
  let size = 0;

  const place = () => {
    const overflow = scrollHeight - viewHeight;
    const progress = overflow > 0 ? Math.min(Math.max(scrollY / overflow, 0), 1) : 0;
    handle.style.transform = `translateY(${progress * (track - size)}px)`;
  };

  const measure = () => {
    viewHeight = innerHeight;
    scrollHeight = root.scrollHeight;
    const scrollable = scrollHeight - viewHeight > 1;
    bar.hidden = !scrollable;
    if (!scrollable) return;
    track = viewHeight - PADDING * 2;
    size = Math.min(track, Math.max(MIN_HANDLE, (track * viewHeight) / scrollHeight));
    handle.style.height = `${size}px`;
    place();
  };

  let frame = 0;
  const schedule = (work: () => void) => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      work();
    });
  };

  addEventListener('scroll', () => schedule(place), { passive: true });
  addEventListener('resize', () => schedule(measure), { passive: true });
  // the page's height changes as fonts, images and the smooth scroller's spacer settle
  new ResizeObserver(() => schedule(measure)).observe(document.body);
  measure();

  // dragging the handle scrolls the page by the same proportion
  let drag: { pointer: number; startY: number; startScroll: number } | null = null;
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag = { pointer: event.pointerId, startY: event.clientY, startScroll: scrollY };
    handle.setPointerCapture(event.pointerId);
    bar.classList.add('is-dragging');
  });
  handle.addEventListener('pointermove', (event) => {
    if (event.pointerId !== drag?.pointer) return;
    const perPixel = (scrollHeight - viewHeight) / Math.max(track - size, 1);
    scrollTo(0, drag.startScroll + (event.clientY - drag.startY) * perPixel);
  });
  const endDrag = (event: PointerEvent) => {
    if (event.pointerId !== drag?.pointer) return;
    drag = null;
    bar.classList.remove('is-dragging');
  };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
}
