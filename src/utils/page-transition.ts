// Both are set by the inline pagereveal script in layouts/Body, which runs before any module script can listen.
declare global {
  interface Window {
    pageTransitionDone?: Promise<void>;
    pageTransitioned?: boolean;
  }
}

// Waits until this page has finished transitioning in, or resolves straight away if it didn't arrive through one.
export const afterPageTransition = () => window.pageTransitionDone ?? Promise.resolve();

// Whether this page arrived through the wave transition. Only meaningful once afterPageTransition has resolved.
export const pageTransitioned = () => window.pageTransitioned === true;
