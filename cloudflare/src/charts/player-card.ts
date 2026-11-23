/** The rank card on the website: the same details and chart as /rank, as HTML. */
import { htmlEscape as e } from '../public-site';
import type { PlayerStatistics } from '../domain/records';
import { chartSummary, ratingChartSvg } from './rating';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const percent = (wins: number, games: number) => `${Math.round((100 * wins) / games)}%`;
const formMark = { W: '✅', L: '❌', D: '➖' } as const;

export function playerCardHtml(p: PlayerStatistics) {
  const card = p.card;
  if (!card) return '';
  const item = (label: string, value: string) => `<div><dt>${e(label)}</dt><dd>${value}</dd></div>`;
  const rows: string[] = [
    item(
      'Leaderboard',
      card.standing.place
        ? `#${card.standing.place} of ${card.standing.total}`
        : e(`Not listed: ${(card.standing.reason ?? 'not eligible').toLowerCase()}`),
    ),
  ];
  if (card.form.length) {
    const count = (r: 'W' | 'L' | 'D') => card.form.filter((x) => x === r).length;
    rows.push(
      item(
        `Last ${card.form.length}`,
        `<span class="form-results" role="img" aria-label="${e(`${plural(count('W'), 'win')}, ${plural(count('L'), 'loss', 'losses')}, ${plural(count('D'), 'draw')}, newest last`)}">${card.form.map((r) => formMark[r]).join('')}</span>`,
      ),
    );
  }
  if (card.teammate)
    rows.push(
      item(
        'Best teammate',
        `${e(card.teammate.name)} · won ${card.teammate.wins} of ${plural(card.teammate.games, 'game')} together`,
      ),
    );
  if (card.nemesis)
    rows.push(
      item(
        'Nemesis',
        `${e(card.nemesis.name)} · beat this player ${card.nemesis.losses} of ${plural(card.nemesis.games, 'time')}`,
      ),
    );
  const f = card.factions;
  if (f) {
    const list = (records: typeof f.best) =>
      records
        .map((r) => `${e(r.selection)} ${r.wins}–${r.losses} (${percent(r.wins, r.games)})`)
        .join(', ');
    if (f.best.length) rows.push(item(`Best ${f.plural.toLowerCase()}`, list(f.best)));
    if (f.worst.length) rows.push(item(`Worst ${f.plural.toLowerCase()}`, list(f.worst)));
    if (!f.best.length)
      rows.push(
        item(
          f.plural,
          f.recorded
            ? e(`Best and worst need ${f.minimum} games on one ${f.singular.toLowerCase()}.`)
            : 'None recorded yet',
        ),
      );
  }
  const chart = card.chart;
  return `<dl class="stats-summary player-card">${rows.join('')}</dl><figure class="rank-chart">${ratingChartSvg(chart)}<figcaption>${e(`${chartSummary(chart)} Days start at midnight ${chart.timeZone}.`)}</figcaption></figure>`;
}
