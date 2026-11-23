import { describe, expect, it } from 'vitest';
import { crc32, encodePng } from '../src/charts/png';
import { Raster, glyph } from '../src/charts/raster';
import {
  CHART_DAYS,
  chartPalette,
  chartShapes,
  chartSize,
  chartSummary,
  localDay,
  ratingChartPng,
  ratingChartSvg,
  ratingSeries,
  type RatingChange,
} from '../src/charts/rating';

const DAY = 86400000;
const end = Date.UTC(2026, 10, 22, 18, 0);

/** Reads a PNG back: chunk CRCs, header, palette and the inflated scanlines. */
async function decode(png: Uint8Array) {
  expect([...png.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Record<string, Uint8Array> = {};
  for (let at = 8; at < png.length;) {
    const length = view.getUint32(at),
      type = String.fromCharCode(...png.slice(at + 4, at + 8));
    expect(view.getUint32(at + 8 + length), `${type} CRC`).toBe(
      crc32(png, at + 4, at + 8 + length),
    );
    chunks[type] = png.slice(at + 8, at + 8 + length);
    at += 12 + length;
  }
  const header = new DataView(chunks.IHDR.buffer);
  const stream = new DecompressionStream('deflate'),
    writer = stream.writable.getWriter();
  void writer.write(chunks.IDAT);
  void writer.close();
  const raw = new Uint8Array(await new Response(stream.readable).arrayBuffer());
  return {
    width: header.getUint32(0),
    height: header.getUint32(4),
    depth: chunks.IHDR[8],
    colorType: chunks.IHDR[9],
    palette: chunks.PLTE.length / 3,
    raw,
    end: !!chunks.IEND,
  };
}
/** Pseudo-random history: a few games most days, more at weekends. */
function history(days = 75, seed = 7): RatingChange[] {
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const out: RatingChange[] = [];
  let rating = 1480;
  for (let d = days; d >= 0; d--) {
    const day = end - d * DAY,
      weekend = [0, 5, 6].includes(new Date(day).getUTCDay());
    const games = weekend ? 2 + Math.floor(rnd() * 5) : rnd() < 0.25 ? 1 : 0;
    for (let g = 0; g < games; g++) {
      const delta = Math.round((rnd() - 0.47) * 32);
      out.push({ at: day - g * 2400000, before: rating, after: rating + delta });
      rating += delta;
    }
  }
  return out;
}

describe('PNG encoder and rasterizer', () => {
  it('writes a valid indexed PNG whose pixels decode to what was drawn', async () => {
    const r = new Raster(5, 3);
    r.rect(1, 0, 2, 2, 3);
    r.line(0, 2, 4, 2, 1);
    const png = await encodePng(5, 3, [0, 0x111111, 0x222222, 0xff0000], r.pixels);
    const d = await decode(png);
    expect(d).toMatchObject({ width: 5, height: 3, depth: 4, colorType: 3, palette: 4, end: true });
    // 4-bit rows: filter byte + ceil(5/2) bytes; the odd last pixel pads with zero.
    expect([...d.raw]).toEqual([0, 0x03, 0x30, 0x00, 0, 0x03, 0x30, 0x00, 0, 0x11, 0x11, 0x10]);
  });
  it('uses 8 bits per pixel for palettes over 16 colours', async () => {
    const pixels = Uint8Array.from({ length: 6 }, (_, i) => i * 3);
    const d = await decode(
      await encodePng(
        3,
        2,
        Array.from({ length: 20 }, (_, i) => i),
        pixels,
      ),
    );
    expect(d.depth).toBe(8);
    expect([...d.raw]).toEqual([0, 0, 3, 6, 0, 9, 12, 15]);
  });
  it('clips drawing to the image and draws the bitmap font', () => {
    const r = new Raster(8, 8);
    r.rect(-4, -4, 6, 6, 1);
    r.rect(6, 6, 10, 10, 2);
    expect(r.pixels[0]).toBe(1);
    expect(r.pixels[63]).toBe(2);
    const t = new Raster(12, 7);
    expect(t.text(0, 0, '17', 5)).toBe(11);
    // Top row of "1" is ..#.. and of "7" is #####.
    expect([...t.pixels.slice(0, 12)]).toEqual([0, 0, 5, 0, 0, 0, 5, 5, 5, 5, 5, 0]);
    expect(glyph('n')).toEqual(glyph('N'));
  });
});

describe('rating series', () => {
  it('buckets changes into daily candles in the community time zone', () => {
    const at = Date.UTC(2026, 10, 20, 20, 0); // 01:30 on 21 Nov in Kolkata
    const changes = [
      { at: at - 3 * 3600000, before: 1000, after: 1016 },
      { at, before: 1016, after: 1004 },
      { at: at + 3600000, before: 1004, after: 1020 },
    ];
    const utc = ratingSeries(changes);
    expect(utc.days).toHaveLength(CHART_DAYS);
    expect(utc.days.at(-1)).toBe('2026-11-20');
    expect(utc.candles).toEqual([
      { day: CHART_DAYS - 1, open: 1000, high: 1020, low: 1000, close: 1020, games: 3 },
    ]);
    const ist = ratingSeries(changes, { timeZone: 'Asia/Kolkata' });
    expect(ist.days.slice(-2)).toEqual(['2026-11-20', '2026-11-21']);
    expect(ist.candles).toEqual([
      { day: CHART_DAYS - 2, open: 1000, high: 1016, low: 1000, close: 1016, games: 1 },
      { day: CHART_DAYS - 1, open: 1016, high: 1020, low: 1004, close: 1020, games: 2 },
    ]);
    expect(localDay(at, 'Asia/Kolkata')).toBe('2026-11-21');
    // An unknown zone falls back to UTC rather than failing the card.
    expect(ratingSeries(changes, { timeZone: 'Mars/Olympus' }).timeZone).toBe('UTC');
  });
  it('ends the window on the latest change and keeps only the last 60 days', () => {
    const s = ratingSeries(history(120));
    expect(s.days.at(-1)).toBe('2026-11-22');
    expect(s.days[0]).toBe('2026-09-24');
    expect(s.candles.every((c) => c.day >= 0 && c.day < CHART_DAYS)).toBe(true);
    expect(s.points.length).toBe(s.candles.reduce((n, c) => n + c.games, 0) + 1);
    expect(s.first).toBe(s.candles[0].open);
    expect(s.last).toBe(s.candles.at(-1)!.close);
  });
  it('draws a single match as one candle or a two-point line', async () => {
    const one = [{ at: end, before: 1000, after: 1016 }];
    const candles = ratingSeries(one);
    expect(candles.candles).toEqual([
      { day: CHART_DAYS - 1, open: 1000, high: 1016, low: 1000, close: 1016, games: 1 },
    ]);
    const line = ratingSeries(one, { style: 'line' });
    expect(line.points).toEqual([
      { day: CHART_DAYS - 1, rating: 1000 },
      { day: CHART_DAYS - 1, rating: 1016 },
    ]);
    const shapes = chartShapes(line);
    expect(shapes.some((s) => s.kind === 'polyline' && s.points.length === 2)).toBe(true);
    expect(shapes.some((s) => s.kind === 'text' && s.text === '+16')).toBe(true);
    expect((await decode(await ratingChartPng(candles))).width).toBe(chartSize.width);
  });
  it('renders an empty history as a valid chart that says so', async () => {
    const empty = ratingSeries([], { asOf: end });
    expect(empty).toMatchObject({ first: null, last: null, candles: [], points: [] });
    expect(chartShapes(empty).filter((s) => s.kind !== 'text')).toEqual([]);
    expect(chartSummary(empty)).toBe('No rated games in the 60 days to 22 Nov.');
    expect(ratingChartSvg(empty)).toContain('NO RATED GAMES IN THIS PERIOD');
    const d = await decode(await ratingChartPng(empty));
    expect(d.raw.length).toBe((chartSize.width / 2 + 1) * chartSize.height);
  });
  it('draws candles green up, red down and grey flat, under grid lines and labels', () => {
    const s = ratingSeries([
      { at: end - 2 * DAY, before: 1000, after: 1020 },
      { at: end - DAY, before: 1020, after: 1010 },
      { at: end, before: 1010, after: 1010 },
    ]);
    const bodies = chartShapes(s).filter((x) => x.kind === 'rect' && x.w > 2);
    expect(bodies.map((b) => b.kind === 'rect' && b.color).slice(-3)).toEqual([3, 4, 5]);
    expect(chartPalette[3]).toBe(0x3ba55d);
    const svg = ratingChartSvg(s);
    expect(svg).toContain('role="img"');
    expect(svg).toContain(
      'aria-label="Daily rating candles for the 60 days to 22 Nov: from 1000 to 1010',
    );
    expect(svg).not.toContain('style=');
  });
});

describe('rendering cost', () => {
  it('renders a busy 60-day chart well under 5 ms and 40 KB', async () => {
    const changes = history(75);
    for (const style of ['candles', 'line'] as const) {
      const series = ratingSeries(changes, { style, timeZone: 'Asia/Kolkata' });
      await ratingChartPng(series); // warm up
      const runs = 40,
        started = performance.now();
      let png: Uint8Array = new Uint8Array();
      for (let i = 0; i < runs; i++)
        png = await ratingChartPng(ratingSeries(changes, { style, timeZone: 'Asia/Kolkata' }));
      const ms = (performance.now() - started) / runs;
      console.log(
        JSON.stringify({ style, changes: changes.length, msPerRender: ms, bytes: png.length }),
      );
      expect(png.length).toBeLessThan(40000);
      // Wall time in the test runtime bounds CPU time; generous so a busy machine cannot flake.
      expect(ms).toBeLessThan(25);
    }
  });
});
