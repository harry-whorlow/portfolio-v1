export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Keep touch scrolling native. Let the animation catch up between bursts of scroll events.
export const scrollScrub = () =>
  window.matchMedia('(pointer: coarse)').matches && !prefersReducedMotion() ? 0.24 : true;
