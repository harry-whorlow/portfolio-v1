const ctx = document.createElement('canvas').getContext('2d')!;

// the drawn extent of a title letter, in its offset parent's coords: left/right ink edges plus how far it rises
// above and drops below the baseline. Layout boxes include side bearings and line height, so they're too loose
// to line anything up against.
export const measureInk = (letter: HTMLElement) => {
  const style = getComputedStyle(letter);
  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const m = ctx.measureText(letter.dataset.char!);
  return {
    l: letter.offsetLeft - m.actualBoundingBoxLeft,
    r: letter.offsetLeft + m.actualBoundingBoxRight,
    ascent: m.actualBoundingBoxAscent,
    descent: m.actualBoundingBoxDescent,
  };
};
