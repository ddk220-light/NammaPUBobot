import { seedCsv } from '../src/domain/import-csv';
import type { Snapshot } from '../src/domain/config';
import { importSchema, type ImportBundle } from '../src/domain/records';
import {
  invalidateLegacyImport,
  legacyImportOpen,
  legacyImportSection,
  legacyImportSubmit,
} from './legacy-import';

const esc = (s: unknown) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
interface Preview {
  id: string;
  target: string;
  alreadyApplied: boolean;
  ok: boolean;
  errors: string[];
  warnings: string[];
  counts: Record<string, number>;
}
let pending: { bundle: ImportBundle; preview: Preview; url: string; snapshot: Snapshot } | null =
  null;
let completed: {
  url: string;
  sourceId: string;
  alreadyApplied: boolean;
  counts: Record<string, number>;
  refreshError?: string;
} | null = null;
const countLabels: Record<string, string> = {
  players: 'Players in the file',
  newPlayers: 'New players',
  existingPlayers: 'Existing players kept as they are',
  matches: 'Matches',
  changes: 'Rating history rows',
};
const countList = (counts: Record<string, number>) =>
  `<dl class="import-counts">${Object.entries(counts)
    .map(([key, count]) => `<div><dt>${esc(countLabels[key] ?? key)}</dt><dd>${count}</dd></div>`)
    .join('')}</dl>`;
function resultMarkup(url: string) {
  if (!completed || completed.url !== url) return '';
  return `<section class="import-result" role="status"><h3 tabindex="-1" data-import-result-heading>${completed.alreadyApplied ? 'Already imported' : 'Import applied'}</h3><p>Source: ${esc(completed.sourceId)}. ${completed.alreadyApplied ? 'No duplicate changes were made.' : 'Existing players were kept as they are.'}</p>${countList(completed.counts)}${completed.refreshError ? `<p class="notice error">The import succeeded, but records could not refresh: ${esc(completed.refreshError)}</p><button type="button" data-action="refresh-records">Retry record refresh</button>` : ''}</section>`;
}
export function importRecordsRefreshed(url: string) {
  if (completed?.url === url) delete completed.refreshError;
}
let generation = 0;
export function invalidateImport() {
  pending = null;
  generation++;
  invalidateLegacyImport();
  const box = document.querySelector('#import-preview');
  if (box) box.innerHTML = '';
}
const playerActions = {
  hide: 'Hide from statistics',
  unhide: 'Show in statistics',
  link: 'Link a game profile',
  unlink: 'Remove a game profile link',
  reassign: 'Move a game profile link from another player',
  sync: 'Retry rank role and nickname update',
};
/** Per-player record changes by Discord ID, for players the ratings list cannot reach. */
export function playerRecordForm(snapshot: Snapshot) {
  const games = snapshot.settings.games
    .map((g) => `<option value="${g.id}">${esc(g.name)}</option>`)
    .join('');
  return `<form data-kind="player-record" class="repair-form"><h3>Visibility and game profiles</h3><p class="form-help">Hide a player from other players’ statistics, manage the game profiles linked to them, or retry their Discord rank role.</p><div class="fields">
        <label>Game<select name="gameId">${games}</select></label>
        <label>Player’s Discord user ID<input name="userId" required pattern="[0-9]{17,20}" inputmode="numeric" spellcheck="false" /></label>
        <label>Action<select name="kind">${Object.entries(playerActions)
          .map(([value, label]) => `<option value="${value}">${label}</option>`)
          .join('')}</select></label>
        <label>Profile site<input name="provider" placeholder="For example: steam" spellcheck="false" /></label>
        <label>Profile ID on that site<input name="externalId" spellcheck="false" /></label>
        <label>Profile link<input name="url" type="url" placeholder="https://…" /></label>
        <label>Reason for moving a link<input name="reason" maxlength="200" /></label>
      </div><p class="form-help">Site, profile ID and link are only needed for profile links. Moving a link from another player needs a reason and a second confirmation.</p><div class="actions"><button>Apply</button></div></form>`;
}
export function onboarding(snapshot: Snapshot, diagnostics: unknown) {
  const s = snapshot.settings;
  const result = resultMarkup(`/api/communities/${snapshot.communityId}/import/apply`);
  const games = s.games.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
  const queues = s.queues.map((q) => `<option value="${q.id}">${esc(q.name)}</option>`).join('');
  return `<section class="settings-section" aria-labelledby="player-settings-heading"><h2 id="player-settings-heading">Bring in players</h2>
    <p class="view-description">Ratings and gold are kept separately for each game. Linked game profiles show whether a player added them, an organizer assigned them, or the player proved they own the account.</p>
    <details class="rating-options" data-import-section ${result ? 'open' : ''}><summary>Import players</summary>
      <div id="import-result" aria-live="polite">${result}</div>
      <p class="view-description">Bring ratings from a spreadsheet or another pickup bot. Adding players never changes players you already have. A full match history can only go into a game with no matches yet.</p>
      ${
        s.games.length && s.queues.length
          ? `<form data-kind="import-preview"><div class="fields">
        <label>What are you importing?<select name="format"><option value="csv">A ratings spreadsheet (CSV)</option><option value="manual">Rows typed by hand (CSV)</option><option value="json">An export from another pickup bot</option></select></label>
        <label>Name for this import<input name="sourceId" value="first-import" required maxlength="100" spellcheck="false" /></label>
        <label>Game<select name="gameId">${games}</select></label>
        <label>Queue<select name="queueId">${queues}</select></label>
        <label>File<input name="file" type="file" accept=".csv,.json" /></label>
      </div><label>Or paste it here<textarea name="content" rows="8" spellcheck="false" placeholder="id,name,rating,deviation,wins,losses,draws,streak,hidden,lastRankedAt"></textarea></label>
      <p class="form-help">A spreadsheet needs these columns: Discord user ID (id), name, rating, deviation, wins, losses, draws, streak, hidden and lastRankedAt. Dates need a time zone, for example 2026-01-31T20:00:00Z.</p>
      <p class="form-help">An export from another pickup bot is a JSON file in this tool’s import format. It names its own games and queues; check where each one goes in the preview. Gold, quiz and draft data are not imported. The name for this import stops the same file being applied twice.</p>
      <div class="actions"><button>Preview import</button></div></form><div id="import-preview" aria-live="polite"></div>`
          : '<p class="empty-state">Add a game and a queue in Setup before importing players.</p>'
      }
    </details>
    ${s.queues.length ? `<details class="rating-options" data-legacy-section ${legacyImportOpen(snapshot) ? 'open' : ''}><summary>Move from the old NammaAoe2Bot</summary>${legacyImportSection(snapshot)}</details>` : ''}
    <details class="technical-details"><summary>Technical details for support</summary><pre>${esc(JSON.stringify(diagnostics, null, 2))}</pre></details>
  </section>`;
}

/** Community-wide and irreversible, so it sits apart from the per-game record tools. */
export function deletePlayerForm(player: { id: string; name: string }) {
  return `<details class="danger-zone"><summary>Delete this player’s data</summary><form data-kind="delete-player"><input type="hidden" name="userId" value="${esc(player.id)}" /><input type="hidden" name="expected" value="${esc(player.name)}" /><p>This deletes ${esc(player.name)}’s ratings and rating history, gold and gold history, linked game accounts, queue restrictions and civilization picks for every game in this community.</p><p>Past matches stay so other players’ results do not change; this player is shown in them as “Deleted player”. Remove them from any queue and finish their active match first.</p><p><strong>This cannot be undone.</strong></p><label>Type ${esc(player.name)} to confirm<input name="confirm" autocomplete="off" spellcheck="false" required /></label><div class="actions"><button class="destructive">Delete player data</button></div></form></details>`;
}
export function deleteCommunityForm(serverName: string) {
  return `<section class="panel danger-zone" aria-labelledby="delete-community-heading"><h2 id="delete-community-heading">Delete community data</h2><p>This permanently deletes everything stored for this server: games, queues, settings, ratings, match history, gold, linked game accounts and the public statistics pages.</p><p>The bot stays in your server, and messages it already posted stay in Discord. Only the server owner or an Administrator can do this, and no match can be active.</p><p><strong>This cannot be undone.</strong></p><form data-kind="delete-community"><input type="hidden" name="expected" value="${esc(serverName)}" /><label>Type ${esc(serverName)} to confirm<input name="confirm" autocomplete="off" spellcheck="false" required /></label><div class="actions"><button class="destructive">Delete community data</button></div></form></section>`;
}
export function confirmedName(data: FormData) {
  const typed = String(data.get('confirm') ?? '').trim();
  if (!typed || typed !== String(data.get('expected') ?? '').trim())
    throw new Error('The name you typed does not match. Nothing was deleted.');
  return typed;
}

function importReview(bundle: ImportBundle, preview: Preview, snapshot: Snapshot) {
  const destinations = bundle.mappings
    .map((mapping) => {
      const game = snapshot.settings.games.find((g) => g.id === mapping.gameId);
      const queues = Object.entries(mapping.queues).map(([source, id]) => {
        const queue = snapshot.settings.queues.find((q) => q.id === id);
        return `<li>${esc(source)} → ${esc(queue?.name ?? id)}</li>`;
      });
      return `<tr><th scope="row">${esc(mapping.ladder)}</th><td>${esc(game?.name ?? mapping.gameId)}</td><td><ul class="review-issues">${queues.join('')}</ul></td></tr>`;
    })
    .join('');
  return `<section class="import-review" aria-labelledby="import-review-heading">
    <h3 id="import-review-heading" tabindex="-1">${preview.alreadyApplied ? 'Already imported' : preview.ok ? 'Review import' : 'Import needs changes'}</h3>
    <p id="import-review-summary" class="form-help">${preview.alreadyApplied ? 'This source was previously applied. No changes will be made.' : preview.ok ? 'Nothing has been imported yet. Check the destinations and counts before applying.' : 'Nothing has been imported. Fix the issues below, then preview again.'}</p>
    <p>Source: ${esc(bundle.sourceId)} · ${bundle.mode === 'seed' ? 'Players and ratings' : 'Full match history'}</p>
    <dl class="import-counts">${Object.entries(preview.counts)
      .map(
        ([key, value]) =>
          `<div><dt>${esc(countLabels[key] ?? key)}</dt><dd>${esc(value)}</dd></div>`,
      )
      .join('')}</dl>
    <div class="table-wrap"><table><caption>Where the import goes</caption><thead><tr><th scope="col">Ladder in the file</th><th scope="col">Game</th><th scope="col">Queues</th></tr></thead><tbody>${destinations}</tbody></table></div>
    ${preview.errors.length ? `<div class="notice error"><h4>Fix before importing</h4><ul class="review-issues">${preview.errors.map((message) => `<li>${esc(message)}</li>`).join('')}</ul></div>` : ''}
    ${preview.warnings.length ? `<div class="review-warnings"><h4>Review these notes</h4><ul class="review-issues">${preview.warnings.map((message) => `<li>${esc(message)}</li>`).join('')}</ul></div>` : ''}
    ${(['players', 'matches', 'changes'] as const)
      .filter((kind) => bundle[kind].length)
      .map(
        (kind) =>
          `<details class="import-rows" data-import-history="${kind}"><summary>Review ${bundle[kind].length} ${reviewLabels[kind]}</summary><div data-import-page-content>${reviewPage(bundle, snapshot, kind, 0)}</div></details>`,
      )
      .join('')}
    <details class="technical-details"><summary>Technical details</summary><pre>${esc(JSON.stringify({ version: bundle.version, source: bundle.source, mode: bundle.mode, mappings: bundle.mappings, unsupported: bundle.unsupported, ...preview }, null, 2))}</pre></details>
    ${preview.ok && !preview.alreadyApplied ? '<div class="actions import-apply"><button type="button" data-discard-import>Discard preview</button><button type="button" class="primary" data-action="apply-import" aria-describedby="import-review-summary">Apply reviewed import</button></div>' : ''}
  </section>`;
}
function reviewCard(
  title: string,
  values: Record<string, unknown>,
  className = 'import-history-card',
) {
  return `<article class="${className}"><h4>${esc(title)}</h4><dl>${Object.entries(values)
    .map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`)
    .join('')}</dl></article>`;
}
function destination(
  bundle: ImportBundle,
  snapshot: Snapshot,
  ladder: string,
  sourceQueue?: string,
) {
  const mapping = bundle.mappings.find((m) => m.ladder === ladder);
  if (!mapping) return 'Missing mapping';
  const game = snapshot.settings.games.find((g) => g.id === mapping.gameId);
  if (sourceQueue === undefined) return `${game?.name ?? 'Unavailable game'} · ${mapping.gameId}`;
  const id = mapping.queues[sourceQueue];
  const queue = snapshot.settings.queues.find((q) => q.id === id);
  return `${queue?.name ?? 'Unavailable queue'} · ${id ?? 'Missing mapping'}`;
}
const reviewLabels = {
  players: 'player records',
  matches: 'matches',
  changes: 'rating history rows',
};
type ReviewKind = keyof typeof reviewLabels;
function reviewRows(bundle: ImportBundle, snapshot: Snapshot, kind: ReviewKind, offset: number) {
  if (kind === 'players')
    return bundle.players
      .slice(offset, offset + 50)
      .map((row) =>
        reviewCard(
          row.player.name,
          {
            'Discord ID': row.player.id,
            'Source ladder': row.ladder,
            'Destination game': destination(bundle, snapshot, row.ladder),
            Rating: row.player.rating,
            Deviation: row.player.deviation,
            Wins: row.player.wins,
            Losses: row.player.losses,
            Draws: row.player.draws,
            Streak: row.player.streak,
            'Hidden from statistics': row.hidden ? 'Yes' : 'No',
            'Last ranked match':
              row.lastRankedAt == null ? 'Not recorded' : new Date(row.lastRankedAt).toISOString(),
          },
          'import-player-card',
        ),
      )
      .join('');
  if (kind === 'matches')
    return bundle.matches
      .slice(offset, offset + 50)
      .map((m) =>
        reviewCard(m.sourceId, {
          'Source match ID': m.sourceId,
          'Source ladder': m.ladder,
          'Source queue': m.queue,
          'Destination game': destination(bundle, snapshot, m.ladder),
          'Destination queue': destination(bundle, snapshot, m.ladder, m.queue),
          'Started at': new Date(m.at).toISOString(),
          'Ended at': new Date(m.endedAt).toISOString(),
          Result: m.result,
          'Alpha Discord IDs': m.teams[0].join(', '),
          'Beta Discord IDs': m.teams[1].join(', '),
        }),
      )
      .join('');
  return bundle.changes
    .slice(offset, offset + 50)
    .map((c) =>
      reviewCard(c.sourceId, {
        'Source change ID': c.sourceId,
        'Source ladder': c.ladder,
        'Destination game': destination(bundle, snapshot, c.ladder),
        'Player Discord ID': c.userId,
        'Source match ID': c.matchId ?? 'No match',
        'Changed at': new Date(c.at).toISOString(),
        'Rating before': c.before,
        'Rating after': c.after,
        'Deviation before': c.deviationBefore,
        'Deviation after': c.deviationAfter,
        Reason: c.reason,
      }),
    )
    .join('');
}
function reviewPage(bundle: ImportBundle, snapshot: Snapshot, kind: ReviewKind, offset: number) {
  const total = bundle[kind].length;
  return `<p tabindex="-1" data-import-range role="status">Showing ${offset + 1}–${Math.min(total, offset + 50)} of ${total} ${reviewLabels[kind]}</p><div class="import-player-cards">${reviewRows(bundle, snapshot, kind, offset)}</div>${total > 50 ? `<div class="actions"><button type="button" data-import-page="${kind}" data-offset="${offset - 50}" ${offset === 0 ? 'disabled data-unavailable="true"' : ''}>Previous ${reviewLabels[kind]}</button><button type="button" data-import-page="${kind}" data-offset="${offset + 50}" ${offset + 50 >= total ? 'disabled data-unavailable="true"' : ''}>Next ${reviewLabels[kind]}</button></div>` : ''}`;
}
export function pageImportRows(button: HTMLElement) {
  if (!pending) return;
  const kind = button.dataset.importPage as ReviewKind;
  const offset = Number(button.dataset.offset);
  if (offset < 0 || offset >= pending.bundle[kind].length) return;
  const content = button.closest('[data-import-page-content]')!;
  content.innerHTML = reviewPage(pending.bundle, pending.snapshot, kind, offset);
  content.querySelector<HTMLElement>('[data-import-range]')?.focus();
}
interface Helpers {
  api: <T>(path: string, options?: RequestInit) => Promise<T>;
  url: (suffix: string) => string;
  reload: () => Promise<void>;
  notice: (message: string) => void;
}
export async function onboardingSubmit(
  form: HTMLFormElement,
  data: FormData,
  snapshot: Snapshot,
  h: Helpers,
): Promise<boolean> {
  if (await legacyImportSubmit(form, data, snapshot, h)) return true;
  if (form.dataset.kind === 'player-record') {
    const input = {
      id: (form.dataset.actionId ??= crypto.randomUUID()),
      gameId: data.get('gameId'),
      userId: data.get('userId'),
      kind: data.get('kind'),
      ...Object.fromEntries(
        ['provider', 'externalId', 'url', 'reason']
          .filter((k) => data.get(k))
          .map((k) => [k, data.get(k)]),
      ),
    };
    if (input.kind === 'reassign' && form.dataset.review !== JSON.stringify(input)) {
      form.dataset.review = JSON.stringify(input);
      form.querySelector('[data-review]')?.remove();
      form.insertAdjacentHTML(
        'beforeend',
        '<p data-review class="notice" role="alert">This will move the external profile to the selected player. Submit once more to confirm.</p>',
      );
      return true;
    }
    const result = await h.api<{ content: string }>(h.url('player'), {
      method: 'POST',
      body: JSON.stringify(input),
    });
    await h.reload();
    h.notice(result.content);
    return true;
  }
  if (form.dataset.kind === 'delete-player') {
    confirmedName(data);
    const result = await h.api<{ content: string }>(h.url('player/delete'), {
      method: 'POST',
      body: JSON.stringify({ userId: data.get('userId') }),
    });
    await h.reload();
    h.notice(result.content);
    return true;
  }
  if (form.dataset.kind === 'import-preview') {
    invalidateImport();
    const current = generation;
    const previewBox = document.querySelector<HTMLElement>('#import-preview')!;
    previewBox.innerHTML = '';
    const file = data.get('file') as File | null;
    if (file && file.size > 5 * 1024 * 1024) throw new Error('Import files are limited to 5 MB.');
    const content = file?.size ? await file.text() : String(data.get('content') ?? '');
    const bundle =
      data.get('format') === 'json'
        ? importSchema.parse(JSON.parse(content))
        : seedCsv(
            content,
            String(data.get('gameId')),
            String(data.get('queueId')),
            String(data.get('sourceId')),
            data.get('format') === 'manual' ? 'manual' : 'csv',
          );
    const preview = await h.api<Preview>(h.url('import/preview'), {
      method: 'POST',
      body: JSON.stringify(bundle),
    });
    if (current !== generation || !previewBox.isConnected) return true;
    pending = { bundle, preview, url: h.url('import/apply'), snapshot };
    previewBox.innerHTML = importReview(bundle, preview, snapshot);
    previewBox.querySelector<HTMLElement>('#import-review-heading')?.focus();
    return true;
  }
  return false;
}
export async function applyImport(h: Helpers) {
  if (
    !pending ||
    !pending.preview.ok ||
    pending.preview.alreadyApplied ||
    pending.url !== h.url('import/apply')
  )
    throw new Error('Preview the import first.');
  const review = pending;
  const result = await h.api<{ alreadyApplied: boolean; counts: Record<string, number> }>(
    h.url('import/apply'),
    {
      method: 'POST',
      body: JSON.stringify({ bundle: review.bundle, target: review.preview.target }),
    },
  );
  invalidateImport();
  completed = { ...result, sourceId: review.bundle.sourceId, url: review.url };
  const showResult = () => {
    const box = document.querySelector('#import-result');
    if (box && h.url('import/apply') === review.url) {
      box.innerHTML = resultMarkup(review.url);
      box.closest('details')!.open = true;
      box.querySelector<HTMLElement>('[data-import-result-heading]')?.focus();
    }
  };
  showResult();
  try {
    await h.reload();
  } catch (error) {
    completed.refreshError = error instanceof Error ? error.message : 'Try again.';
  }
  showResult();
  h.notice(
    `${result.alreadyApplied ? 'This import was already applied.' : 'Import applied. Existing players were kept as they are.'}${completed.refreshError ? ' Records could not refresh; retry the refresh below.' : ''}`,
  );
}
