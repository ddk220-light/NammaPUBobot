/**
 * Rating chart: daily candles (open/high/low/close of the rating per local day) or a line
 * (rating after each match) over a fixed window. The same layout feeds the PNG posted in
 * Discord and the SVG on the website, so both show the same chart.
 *
 * The window ends on the day of the player's latest rating change, not on "today": the chart
 * is then a pure function of the rating history and the settings, so a stored image stays
 * correct until the history changes.
 */
import { encodePng } from './png';
import { Raster, fontHeight } from './raster';

export const CHART_DAYS = 60;
export const chartStyles = ['candles', 'line'] as const;
export type ChartStyle = (typeof chartStyles)[number];
export interface RatingChange {
  at: number;
  before: number;
  after: number;
}
export interface Candle {
  /** Index into `days`. */
  day: number;
  open: number;
  high: number;
  low: number;
  close: number;
  games: number;
}
export interface RatingSeries {
  style: ChartStyle;
  timeZone: string;
  /** Every local day in the window as YYYY-MM-DD, oldest first. */
  days: string[];
  candles: Candle[];
  /** Rating before the first change in the window, then after each change. */
  points: { day: number; rating: number }[];
  first: number | null;
  last: number | null;
  low: number | null;
  high: number | null;
}

const DAY = 86400000;
const formatters = new Map<string, Intl.DateTimeFormat>();
export function isTimeZone(zone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
/** The local calendar day of `at` in `timeZone`, as YYYY-MM-DD. */
export function localDay(at: number, timeZone: string) {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(timeZone, format);
  }
  const parts: Record<string, string> = {};
  for (const p of format.formatToParts(at)) parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}
const shiftDay = (day: string, offset: number) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
};
const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
/** "21 NOV" for 2026-11-21. */
export const dayLabel = (day: string) =>
  `${Number(day.slice(8, 10))} ${months[Number(day.slice(5, 7)) - 1]}`;
/** "21 Nov" for 2026-11-21, for sentences. */
export const dayText = (day: string) =>
  dayLabel(day).replace(/[A-Z]{2}$/, (rest) => rest.toLowerCase());

export function ratingSeries(
  changes: readonly RatingChange[],
  options: { style?: ChartStyle; timeZone?: string; days?: number; asOf?: number } = {},
): RatingSeries {
  const style = options.style === 'line' ? 'line' : 'candles',
    timeZone = options.timeZone && isTimeZone(options.timeZone) ? options.timeZone : 'UTC',
    span = Math.max(1, Math.trunc(options.days ?? CHART_DAYS));
  const sorted = changes
    .filter((c) => Number.isFinite(c.at) && Number.isFinite(c.before) && Number.isFinite(c.after))
    .sort((a, b) => a.at - b.at);
  const asOf = options.asOf ?? sorted.at(-1)?.at ?? Date.now(),
    end = localDay(asOf, timeZone),
    days = Array.from({ length: span }, (_, i) => shiftDay(end, i - span + 1)),
    index = new Map(days.map((d, i) => [d, i]));
  const candles: Candle[] = [],
    points: RatingSeries['points'] = [];
  for (const c of sorted) {
    // Cheap bound first; time-zone formatting is the costly step.
    if (c.at < asOf - (span + 1) * DAY || c.at > asOf + DAY) continue;
    const day = index.get(localDay(c.at, timeZone));
    if (day === undefined) continue;
    const candle = candles.at(-1);
    if (candle?.day === day) {
      candle.close = c.after;
      candle.high = Math.max(candle.high, c.after);
      candle.low = Math.min(candle.low, c.after);
      candle.games++;
    } else
      candles.push({
        day,
        open: c.before,
        close: c.after,
        high: Math.max(c.before, c.after),
        low: Math.min(c.before, c.after),
        games: 1,
      });
    if (!points.length) points.push({ day, rating: c.before });
    points.push({ day, rating: c.after });
  }
  return {
    style,
    timeZone,
    days,
    candles,
    points,
    first: points[0]?.rating ?? null,
    last: points.at(-1)?.rating ?? null,
    low: candles.length ? Math.min(...candles.map((c) => c.low)) : null,
    high: candles.length ? Math.max(...candles.map((c) => c.high)) : null,
  };
}

// Discord dark-theme palette, so the PNG sits cleanly inside an embed.
export const chartPalette = [
  0x2b2d31, // 0 background
  0x3f4248, // 1 grid
  0x949ba4, // 2 muted text
  0x3ba55d, // 3 up
  0xed4245, // 4 down
  0x80848e, // 5 flat
  0x5865f2, // 6 line
  0x6d6f78, // 7 baseline
  0xdbdee1, // 8 strong text
  0x313338, // 9 alternate week
] as const;
const ink = {
  bg: 0,
  grid: 1,
  muted: 2,
  up: 3,
  down: 4,
  flat: 5,
  line: 6,
  base: 7,
  strong: 8,
  shade: 9,
};
export const chartSize = { width: 640, height: 300 };
/** Text scale for the 5×7 font; Discord shows embed images at about 400–550 px wide. */
const S = 2;
const textW = (s: string) => (s.length * 6 - 1) * S;
type Shape =
  | { kind: 'rect'; x: number; y: number; w: number; h: number; color: number }
  | {
      kind: 'line';
      x0: number;
      y0: number;
      x1: number;
      y1: number;
      color: number;
      width: number;
      dash?: number;
    }
  | { kind: 'polyline'; points: [number, number][]; color: number; width: number }
  | {
      kind: 'text';
      x: number;
      y: number;
      text: string;
      color: number;
      align: 'left' | 'center' | 'right';
    };

function niceStep(range: number) {
  const raw = Math.max(range, 1) / 4,
    magnitude = 10 ** Math.floor(Math.log10(raw));
  for (const m of magnitude >= 10 ? [1, 2, 2.5, 5, 10] : [1, 2, 5, 10])
    if (m * magnitude >= raw) return m * magnitude;
  return 10 * magnitude;
}

/** The chart as drawing primitives in a 640×300 space, shared by the PNG and the SVG. */
export function chartShapes(series: RatingSeries): Shape[] {
  const { width: W, height: H } = chartSize,
    left = 68,
    right = W - 16,
    top = 44,
    bottom = H - 34,
    shapes: Shape[] = [];
  const text = (
    x: number,
    y: number,
    value: string,
    color: number,
    align: 'left' | 'center' | 'right' = 'left',
  ) => shapes.push({ kind: 'text', x, y, text: value.toUpperCase(), color, align });
  const end = series.days.at(-1)!;
  text(
    16,
    14,
    `${series.style === 'line' ? 'Per match' : 'Daily'} · ${series.days.length} days to ${dayLabel(end)}`,
    ink.muted,
  );
  if (series.first === null || series.last === null || series.low === null) {
    text(W / 2, (top + bottom) / 2 - 7, 'No rated games in this period', ink.muted, 'center');
    return shapes;
  }
  const net = series.last - series.first,
    netText = `${net > 0 ? '+' : ''}${net}`;
  text(W - 16, 14, netText, net > 0 ? ink.up : net < 0 ? ink.down : ink.muted, 'right');
  text(W - 16 - textW(netText) - 12, 14, String(series.last), ink.strong, 'right');
  const range = series.high! - series.low,
    pad = Math.max(5, range * 0.08),
    lo = series.low - pad,
    hi = series.high! + pad,
    step = niceStep(hi - lo),
    y = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) {
    const yy = Math.round(y(t));
    shapes.push({ kind: 'line', x0: left, y0: yy, x1: right, y1: yy, color: ink.grid, width: 1 });
    text(left - 8, yy - (fontHeight * S) / 2, String(Math.round(t)), ink.muted, 'right');
  }
  const labels: [number, string][] = [];
  if (series.style === 'candles') {
    const slot = (right - left) / series.days.length,
      mondays = series.days.flatMap((d, i) => (new Date(d).getUTCDay() === 1 ? [i] : []));
    // Alternate weeks are shaded so Friday–Sunday clusters read as weeks.
    mondays.forEach((start, n) => {
      if (n % 2 === 0) return;
      const stop = mondays[n + 1] ?? series.days.length;
      shapes.push({
        kind: 'rect',
        x: left + start * slot,
        y: top,
        w: (stop - start) * slot,
        h: bottom - top,
        color: ink.shade,
      });
    });
    // Shading goes under the grid.
    shapes.sort((a, b) => Number(b.kind === 'rect') - Number(a.kind === 'rect'));
    const every = Math.max(1, Math.ceil((textW('00 MMM') + 16) / (7 * slot)));
    mondays
      .filter((_, n) => n % every === 0)
      .forEach((i) => labels.push([left + (i + 0.5) * slot, dayLabel(series.days[i])]));
    const body = Math.max(1, Math.round(slot * 0.62)),
      wick = slot >= 10 ? 2 : 1;
    for (const c of series.candles) {
      const x = left + (c.day + 0.5) * slot,
        color = c.close > c.open ? ink.up : c.close < c.open ? ink.down : ink.flat,
        yTop = Math.round(y(Math.max(c.open, c.close))),
        yBottom = Math.max(yTop + 2, Math.round(y(Math.min(c.open, c.close))));
      shapes.push({
        kind: 'rect',
        x: Math.round(x - wick / 2),
        y: Math.round(y(c.high)),
        w: wick,
        h: Math.max(1, Math.round(y(c.low)) - Math.round(y(c.high))),
        color,
      });
      shapes.push({
        kind: 'rect',
        x: Math.round(x - body / 2),
        y: yTop,
        w: body,
        h: yBottom - yTop,
        color,
      });
    }
  } else {
    const n = series.points.length,
      x = (i: number) => (n === 1 ? (left + right) / 2 : left + (i * (right - left)) / (n - 1)),
      baseline = Math.round(y(series.first));
    shapes.push({
      kind: 'line',
      x0: left,
      y0: baseline,
      x1: right,
      y1: baseline,
      color: ink.base,
      width: 1,
      dash: 4,
    });
    shapes.push({
      kind: 'polyline',
      points: series.points.map((p, i) => [Math.round(x(i)), Math.round(y(p.rating))]),
      color: ink.line,
      width: 2,
    });
    const lastX = Math.round(x(n - 1)),
      lastY = Math.round(y(series.last));
    shapes.push({ kind: 'rect', x: lastX - 3, y: lastY - 3, w: 6, h: 6, color: ink.line });
    const room = Math.max(
        2,
        Math.floor((right - left - textW('00 MMM')) / (textW('00 MMM') + 28)) + 1,
      ),
      count = Math.min(room, n);
    let previous = '';
    for (let j = 0; j < count; j++) {
      const i = count === 1 ? 0 : Math.round((j * (n - 1)) / (count - 1)),
        label = dayLabel(series.days[series.points[i].day]);
      if (label !== previous) labels.push([x(i), label]);
      previous = label;
    }
  }
  let lastEdge = -Infinity;
  for (const [x, label] of labels) {
    const w = textW(label),
      cx = Math.min(right - w / 2, Math.max(left + w / 2, x));
    if (cx - w / 2 < lastEdge + 16) continue;
    lastEdge = cx + w / 2;
    text(cx, bottom + 12, label, ink.muted, 'center');
  }
  return shapes;
}

/** PNG for Discord. Contains numbers and dates only: no player names. */
export async function ratingChartPng(series: RatingSeries) {
  const r = new Raster(chartSize.width, chartSize.height, ink.bg);
  for (const s of chartShapes(series))
    if (s.kind === 'rect') r.rect(s.x, s.y, s.w, s.h, s.color);
    else if (s.kind === 'line')
      if (s.y0 === s.y1 && s.dash) r.hline(s.x0, s.x1, s.y0, s.color, s.dash);
      else r.line(s.x0, s.y0, s.x1, s.y1, s.color, s.width);
    else if (s.kind === 'polyline')
      for (let i = 1; i < s.points.length; i++)
        r.line(...s.points[i - 1], ...s.points[i], s.color, s.width);
    else r.text(s.x, s.y, s.text, s.color, S, s.align);
  return encodePng(chartSize.width, chartSize.height, chartPalette, r.pixels);
}

const hex = (i: number) => `#${chartPalette[i].toString(16).padStart(6, '0')}`;
const xml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** One-sentence description for screen readers and image alt text. */
export function chartSummary(series: RatingSeries) {
  const period = `${series.days.length} days to ${dayText(series.days.at(-1)!)}`;
  if (series.first === null) return `No rated games in the ${period}.`;
  return `${series.style === 'line' ? 'Rating after each match' : 'Daily rating candles'} for the ${period}: from ${series.first} to ${series.last}, low ${series.low}, high ${series.high}.`;
}
/** The same chart as an SVG for the website; colours are presentation attributes (CSP-safe). */
export function ratingChartSvg(series: RatingSeries) {
  const body = chartShapes(series)
    .map((s) =>
      s.kind === 'rect'
        ? `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" fill="${hex(s.color)}"/>`
        : s.kind === 'line'
          ? `<line x1="${s.x0}" y1="${s.y0 + 0.5}" x2="${s.x1}" y2="${s.y1 + 0.5}" stroke="${hex(s.color)}" stroke-width="${s.width}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}/>`
          : s.kind === 'polyline'
            ? `<polyline points="${s.points.map((p) => p.join(',')).join(' ')}" fill="none" stroke="${hex(s.color)}" stroke-width="${s.width}" stroke-linejoin="round"/>`
            : `<text x="${s.x}" y="${s.y + fontHeight * S - 1}" fill="${hex(s.color)}" text-anchor="${s.align === 'left' ? 'start' : s.align === 'right' ? 'end' : 'middle'}">${xml(s.text)}</text>`,
    )
    .join('');
  return `<svg class="rating-candles" viewBox="0 0 ${chartSize.width} ${chartSize.height}" role="img" aria-label="${xml(chartSummary(series))}" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="14"><rect width="${chartSize.width}" height="${chartSize.height}" rx="6" fill="${hex(ink.bg)}"/>${body}</svg>`;
}
