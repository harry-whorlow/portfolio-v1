import gsap from 'gsap';

import { animationsPaused } from '../../utils/animations';

// The most extra full turns a column makes on the entrance roll. The rightmost digit spins this many times, each
// column to its left one fewer, like a mechanical counter where the low digits move fastest.
const LAPS = 3;
const STRIP = '0123456789'
  .repeat(LAPS + 1)
  .split('')
  .join('\n');

const format = new Intl.NumberFormat('en-GB');

interface Column {
  strip: HTMLElement;
  // how many digits the strip is scrolled down by; fractional while rolling
  pos: number;
}

// Turns an element holding a formatted number into rolling digit columns. Each column is a vertical strip of digits
// clipped to one line, and rolling is just translating the strip by whole lines.
export const createOdometer = (element: HTMLElement) => {
  let text = element.textContent!.trim();
  let columns: Column[] = [];
  let tween: gsap.core.Tween | undefined;

  const draw = () => columns.forEach(({ strip, pos }) => (strip.style.transform = `translateY(${-pos}em)`));

  const build = (next: string, rest: 'value' | 'zero') => {
    text = next;
    columns = [];
    element.replaceChildren(
      ...[...next].map((char) => {
        const span = document.createElement('span');
        if (!/\d/.test(char)) {
          span.className = 'odometer-separator';
          span.textContent = char;
          return span;
        }
        const strip = document.createElement('span');
        strip.className = 'odometer-strip';
        strip.textContent = STRIP;
        span.className = 'odometer-column';
        span.append(strip);
        columns.push({ strip, pos: rest === 'zero' ? 0 : Number(char) });
        return span;
      })
    );
    draw();
  };

  build(text, 'value');

  return {
    // Shows every column at 0, ready for the entrance roll.
    reset() {
      tween?.kill();
      columns.forEach((column) => (column.pos = 0));
      draw();
    },

    // Rolls to `value`. With `spin`, low columns make extra full turns on the way; otherwise each column takes the
    // direct route from the digit it shows now.
    roll(value: number, { spin = false, duration: rollDuration }: { spin?: boolean; duration?: number } = {}) {
      tween?.kill();
      const next = format.format(value);
      if (next.length !== text.length) build(next, 'zero');
      text = next;

      columns.forEach((column) => (column.pos %= 10));
      const digits = next.replace(/\D/g, '');
      const last = columns.length - 1;
      const targets = columns.map((_, i) => Number(digits[i]) + (spin ? Math.max(0, LAPS - (last - i)) * 10 : 0));

      const duration = animationsPaused() ? 0 : (rollDuration ?? (spin ? 2.2 : 0.9));
      tween = gsap.to(columns, {
        pos: (i: number) => targets[i],
        duration,
        ease: 'power3.out',
        stagger: duration && 0.06,
        onUpdate: draw,
        onComplete: () => {
          // park each strip on its first lap so the next roll starts from a small offset
          columns.forEach((column) => (column.pos %= 10));
          draw();
        },
      });
      return tween;
    },
  };
};
