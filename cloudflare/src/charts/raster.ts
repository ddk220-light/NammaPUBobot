/**
 * A tiny palette rasterizer: filled rectangles, straight lines and a 5×7 bitmap font.
 * Pixels are palette indices so the PNG encoder can write them as they are.
 */
// Rows top to bottom, '#' is ink. Uppercase only; lowercase input is drawn as uppercase.
const art: Record<string, string> = {
  '0': '.###. #...# #..## #.#.# ##..# #...# .###.',
  '1': '..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.',
  '2': '.###. #...# ....# ...#. ..#.. .#... #####',
  '3': '##### ...#. ..#.. ...#. ....# #...# .###.',
  '4': '...#. ..##. .#.#. #..#. ##### ...#. ...#.',
  '5': '##### #.... ####. ....# ....# #...# .###.',
  '6': '..##. .#... #.... ####. #...# #...# .###.',
  '7': '##### ....# ...#. ..#.. .#... .#... .#...',
  '8': '.###. #...# #...# .###. #...# #...# .###.',
  '9': '.###. #...# #...# .#### ....# ...#. .##..',
  A: '.###. #...# #...# ##### #...# #...# #...#',
  B: '####. #...# #...# ####. #...# #...# ####.',
  C: '.###. #...# #.... #.... #.... #...# .###.',
  D: '###.. #..#. #...# #...# #...# #..#. ###..',
  E: '##### #.... #.... ####. #.... #.... #####',
  F: '##### #.... #.... ####. #.... #.... #....',
  G: '.###. #...# #.... #.### #...# #...# .####',
  H: '#...# #...# #...# ##### #...# #...# #...#',
  I: '.###. ..#.. ..#.. ..#.. ..#.. ..#.. .###.',
  J: '..### ...#. ...#. ...#. ...#. #..#. .##..',
  K: '#...# #..#. #.#.. ##... #.#.. #..#. #...#',
  L: '#.... #.... #.... #.... #.... #.... #####',
  M: '#...# ##.## #.#.# #.#.# #...# #...# #...#',
  N: '#...# #...# ##..# #.#.# #..## #...# #...#',
  O: '.###. #...# #...# #...# #...# #...# .###.',
  P: '####. #...# #...# ####. #.... #.... #....',
  Q: '.###. #...# #...# #...# #.#.# #..#. .##.#',
  R: '####. #...# #...# ####. #.#.. #..#. #...#',
  S: '.#### #.... #.... .###. ....# ....# ####.',
  T: '##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..',
  U: '#...# #...# #...# #...# #...# #...# .###.',
  V: '#...# #...# #...# #...# #...# .#.#. ..#..',
  W: '#...# #...# #...# #.#.# #.#.# #.#.# .#.#.',
  X: '#...# #...# .#.#. ..#.. .#.#. #...# #...#',
  Y: '#...# #...# .#.#. ..#.. ..#.. ..#.. ..#..',
  Z: '##### ....# ...#. ..#.. .#... #.... #####',
  '+': '..... ..#.. ..#.. ##### ..#.. ..#.. .....',
  '-': '..... ..... ..... ##### ..... ..... .....',
  '.': '..... ..... ..... ..... ..... .##.. .##..',
  ',': '..... ..... ..... ..... .##.. ..#.. .#...',
  ':': '..... .##.. .##.. ..... .##.. .##.. .....',
  '/': '..... ....# ...#. ..#.. .#... #.... .....',
  '(': '...#. ..#.. .#... .#... .#... ..#.. ...#.',
  ')': '.#... ..#.. ...#. ...#. ...#. ..#.. .#...',
  '%': '##... ##..# ...#. ..#.. .#... #..## ...##',
  '·': '..... ..... ..... ..#.. ..... ..... .....',
  ' ': '..... ..... ..... ..... ..... ..... .....',
};
const glyphs = new Map(
  Object.entries(art).map(([ch, rows]) => [
    ch,
    Uint8Array.from(rows.split(' '), (row) =>
      [...row].reduce((bits, c, i) => bits | (c === '#' ? 1 << (4 - i) : 0), 0),
    ),
  ]),
);
export const glyph = (ch: string) => glyphs.get(ch.toUpperCase()) ?? glyphs.get(' ')!;
export const fontHeight = 7;
/** Horizontal advance of one character, in unscaled pixels (5 ink + 1 gap). */
export const fontAdvance = 6;

export class Raster {
  readonly pixels: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
    background = 0,
  ) {
    this.pixels = new Uint8Array(width * height);
    if (background) this.pixels.fill(background);
  }
  /** Filled rectangle; coordinates are clipped to the image. */
  rect(x: number, y: number, w: number, h: number, color: number) {
    const x0 = Math.max(0, Math.round(x)),
      y0 = Math.max(0, Math.round(y)),
      x1 = Math.min(this.width, Math.round(x + w)),
      y1 = Math.min(this.height, Math.round(y + h));
    if (x1 <= x0 || y1 <= y0) return;
    for (let row = y0; row < y1; row++)
      this.pixels.fill(color, row * this.width + x0, row * this.width + x1);
  }
  /** Horizontal rule; `dash` alternates ink and gap of that length. */
  hline(x0: number, x1: number, y: number, color: number, dash = 0) {
    if (!dash) return this.rect(x0, y, x1 - x0, 1, color);
    for (let x = x0; x < x1; x += dash * 2) this.rect(x, y, Math.min(dash, x1 - x), 1, color);
  }
  /** Straight line with a square brush of `thickness` pixels (Bresenham). */
  line(x0: number, y0: number, x1: number, y1: number, color: number, thickness = 1) {
    let x = Math.round(x0),
      y = Math.round(y0);
    const tx = Math.round(x1),
      ty = Math.round(y1),
      dx = Math.abs(tx - x),
      dy = -Math.abs(ty - y),
      sx = x < tx ? 1 : -1,
      sy = y < ty ? 1 : -1,
      offset = Math.floor((thickness - 1) / 2);
    let error = dx + dy;
    for (;;) {
      this.rect(x - offset, y - offset, thickness, thickness, color);
      if (x === tx && y === ty) break;
      const e2 = 2 * error;
      if (e2 >= dy) {
        error += dy;
        x += sx;
      }
      if (e2 <= dx) {
        error += dx;
        y += sy;
      }
    }
  }
  static textWidth(text: string, scale = 1) {
    return text.length ? (text.length * fontAdvance - 1) * scale : 0;
  }
  /** Draws text with its top edge at `y`; `align` positions it relative to `x`. */
  text(
    x: number,
    y: number,
    text: string,
    color: number,
    scale = 1,
    align: 'left' | 'center' | 'right' = 'left',
  ) {
    const width = Raster.textWidth(text, scale);
    let left = Math.round(align === 'left' ? x : align === 'right' ? x - width : x - width / 2);
    for (const ch of text) {
      const rows = glyph(ch);
      for (let r = 0; r < fontHeight; r++)
        for (let c = 0; c < 5; c++)
          if (rows[r] & (1 << (4 - c)))
            this.rect(left + c * scale, y + r * scale, scale, scale, color);
      left += fontAdvance * scale;
    }
    return width;
  }
}
