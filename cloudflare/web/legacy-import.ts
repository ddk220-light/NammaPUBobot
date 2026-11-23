import type { Snapshot } from '../src/domain/config';
import {
  buildLegacyImport,
  defaultLegacyQueues,
  legacyExportSchema,
  legacyLabels,
  legacyLadders,
  legacyQueues,
  type LegacyBuild,
  type LegacyExport,
  type LegacyPreview,
  type LegacySummary,
} from '../src/domain/legacy-import';
import { ApiError, esc } from './ui';

/**
 * "Move from the old NammaAoe2Bot": reads the exporter's .json.gz in the browser, previews it,
 * then sends it as a resumable import session in numbered parts. Every part is idempotent, so a
 * rate limit, a network error or a closed tab only pauses the move: choosing the same file again
 * continues with the parts the server has not confirmed.
 */
interface Helpers {
  api: <T>(path: string, options?: RequestInit) => Promise<T>;
  url: (suffix: string) => string;
  reload: () => Promise<void>;
  notice: (message: string) => void;
}
let loaded: {
  community: string;
  fileName: string;
  digest: string;
  bundle: LegacyExport;
} | null = null;
let choice: { gameId: string; ladder: string; queues: Record<string, string> } | null = null;
let review: { build: LegacyBuild; preview: LegacyPreview; community: string } | null = null;
let completed: { community: string; fileName: string; summary: LegacySummary } | null = null;
let lastSnapshot: Snapshot | null = null;
/** Seconds to wait after a 429 when the response does not say; the limiter's window. */
const RATE_WINDOW = 60;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (n) => n.toString(16).padStart(2, '0')).join('');

export function invalidateLegacyImport() {
  review = null;
  const box = document.querySelector('#legacy-import-review');
  if (box) box.innerHTML = '';
}
/** Keeps the section open while it holds a loaded file, a review or a result. */
export const legacyImportOpen = (snapshot: Snapshot) =>
  loaded?.community === snapshot.communityId || completed?.community === snapshot.communityId;
const gameQueues = (snapshot: Snapshot, gameId: string) =>
  snapshot.settings.queues.filter((q) => q.gameId === gameId);
function choose(snapshot: Snapshot, gameId?: string, ladder?: string) {
  if (!loaded) return;
  const game =
    snapshot.settings.games.find((g) => g.id === gameId) ??
    snapshot.settings.games.find((g) => g.catalogId === 'aoe2') ??
    snapshot.settings.games[0];
  const nextLadder =
    ladder && loaded.bundle.manifest.ladders.some((l) => l.id === ladder)
      ? ladder
      : legacyLadders(loaded.bundle)[0].id;
  choice = {
    gameId: game?.id ?? '',
    ladder: nextLadder,
    queues: game
      ? defaultLegacyQueues(loaded.bundle, nextLadder, gameQueues(snapshot, game.id))
      : {},
  };
}
function mapping(snapshot: Snapshot) {
  if (!loaded || !choice) return '';
  const queues = gameQueues(snapshot, choice.gameId);
  const sources = legacyQueues(loaded.bundle, choice.ladder);
  if (!sources.length) return '<p class="form-help">This ladder has no matches to import.</p>';
  // Old matches recorded without a queue ID share a name with the queue they came from.
  const shared = (name: string) => sources.filter((s) => s.name === name).length > 1;
  const title = (source: (typeof sources)[number]) =>
    `${source.name}${shared(source.name) ? (source.key.startsWith('name:') ? ' (recorded by name only)' : ` (old queue ${source.key})`) : ''} · ${source.matches.toLocaleString()} ${source.matches === 1 ? 'match' : 'matches'}`;
  return `<fieldset class="module-options"><legend>Where each old queue’s matches go</legend><div class="fields">${sources
    .map(
      (source) =>
        `<label>${esc(title(source))}<select name="queue:${esc(source.key)}">${queues
          .map(
            (q) =>
              `<option value="${q.id}" ${choice!.queues[source.key] === q.id ? 'selected' : ''}>${esc(q.name)}</option>`,
          )
          .join(
            '',
          )}<option value="" ${choice!.queues[source.key] ? '' : 'selected'}>Do not import</option></select></label>`,
    )
    .join('')}</div></fieldset>`;
}
function loadedLine(snapshot: Snapshot) {
  if (!loaded) return '';
  const m = loaded.bundle.manifest;
  const elsewhere =
    m.guild.id !== snapshot.communityId
      ? ` It was exported from another Discord server (${esc(m.guild.name ?? m.guild.id)}); importing it here is fine for a rehearsal.`
      : '';
  return `<p class="form-help" data-legacy-loaded>Loaded ${esc(loaded.fileName)}: ${esc(m.guild.name ?? m.guild.id)}, exported ${esc(new Date(m.exportedAtMs).toLocaleString())} with ${loaded.bundle.players.length.toLocaleString()} players and ${loaded.bundle.matches.length.toLocaleString()} matches.${elsewhere}</p>`;
}
function countList(counts: Record<string, number>) {
  return `<dl class="import-counts">${Object.entries(counts)
    .filter(([, n]) => n)
    .map(
      ([key, n]) =>
        `<div><dt>${esc(legacyLabels[key] ?? key)}</dt><dd>${n.toLocaleString()}</dd></div>`,
    )
    .join('')}</dl>`;
}
function reviewMarkup(snapshot: Snapshot) {
  if (!review || review.community !== snapshot.communityId) return '';
  const { preview, build } = review;
  const sent = build.chunks.reduce(
    (n, c) => ({
      ratingChanges:
        n.ratingChanges +
        (c.kind === 'matches' ? c.rows.reduce((k, r) => k + r.changes.length, 0) : c.rows.length),
      civPicks:
        n.civPicks + (c.kind === 'matches' ? c.rows.reduce((k, r) => k + r.civs.length, 0) : 0),
    }),
    { ratingChanges: 0, civPicks: 0 },
  );
  const resume = preview.session && preview.session.received > 0;
  const heading = preview.alreadyImported
    ? 'Already imported'
    : preview.ok
      ? resume
        ? 'Continue the move'
        : 'Review the move'
      : 'The move needs changes';
  const summary = preview.alreadyImported
    ? 'This exact file was already imported into this game. Export again to bring in newer matches.'
    : !preview.ok
      ? 'Nothing has been imported. Fix the issues below, then preview again.'
      : resume
        ? `An earlier import of this file stopped after ${preview.session!.received} of ${preview.session!.expected} parts. Continuing sends only the missing parts.`
        : `Nothing has been imported yet. The move is sent in ${build.chunks.length + 2} requests; at most 10 go per minute, so a large community takes a few minutes. Keep this tab open.`;
  const notes = Object.entries(build.notes);
  return `<section class="import-review" aria-labelledby="legacy-review-heading">
    <h4 id="legacy-review-heading" tabindex="-1">${heading}</h4>
    <p id="legacy-review-summary" class="form-help">${summary}</p>
    ${countList({ ...preview.counts, ...sent })}
    ${preview.errors.length ? `<div class="notice error"><h4>Fix before importing</h4><ul class="review-issues">${preview.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
    ${preview.warnings.length ? `<div class="review-warnings"><h4>Review these notes</h4><ul class="review-issues">${preview.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
    ${notes.length ? `<details class="import-rows"><summary>Left out or adjusted while reading the file (${notes.reduce((n, [, v]) => n + v, 0).toLocaleString()})</summary>${countList(build.notes)}</details>` : ''}
    ${
      preview.ok && !preview.alreadyImported
        ? `<form data-kind="legacy-start"><div class="actions import-apply"><button class="primary" aria-describedby="legacy-review-summary">${resume ? 'Continue import' : `Import ${build.plan.matchIds.length.toLocaleString()} matches`}</button></div></form>`
        : ''
    }
    <p id="legacy-import-progress" class="form-help" role="status" aria-live="polite"></p>
  </section>`;
}
function completedMarkup(snapshot: Snapshot) {
  if (!completed || completed.community !== snapshot.communityId) return '';
  const { summary } = completed;
  return `<section class="import-result" role="status"><h4 tabindex="-1" data-legacy-result-heading>Move complete</h4><p>${esc(completed.fileName)} is imported. Final ratings are exactly the old bot’s; run the move again with a newer export at switch-over to bring in later matches.</p>${countList(summary.counts)}${summary.warnings.length ? `<ul class="review-issues">${summary.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}</section>`;
}
/** The whole section; it keeps the loaded file and its review across console re-renders. */
export function legacyImportSection(snapshot: Snapshot) {
  lastSnapshot = snapshot;
  if (loaded && loaded.community !== snapshot.communityId) {
    loaded = null;
    choice = null;
  }
  if (loaded && choice && !snapshot.settings.games.some((g) => g.id === choice!.gameId))
    choose(snapshot);
  const games = snapshot.settings.games
    .filter((g) => gameQueues(snapshot, g.id).length)
    .map(
      (g) =>
        `<option value="${g.id}" ${choice?.gameId === g.id ? 'selected' : ''}>${esc(g.name)}</option>`,
    )
    .join('');
  const ladders = loaded ? legacyLadders(loaded.bundle) : [];
  return `<section class="legacy-import" aria-label="Move from the old NammaAoe2Bot" data-legacy-import>
    <p class="view-description">Upload the file made by <code>scripts/export_for_rts_pickup.py</code>. Players with their exact ratings, every match, rating history, AoE2 profile links and civilizations come across. Run it again with a newer export at switch-over: players are updated and new matches added without duplicates, and matches played here are left alone.</p>
    <form data-kind="legacy-import"><div class="fields">
      <label>Export file<input name="file" type="file" accept=".gz,.json,application/gzip,application/json" /></label>
      <label>Game<select name="gameId">${games}</select></label>
      ${
        ladders.length > 1
          ? `<label>Rating ladder<select name="ladder">${ladders
              .map(
                (l) =>
                  `<option value="${esc(l.id)}" ${choice?.ladder === l.id ? 'selected' : ''}>${esc(l.channels.join(', ') || l.id)} · ${l.matches} matches</option>`,
              )
              .join('')}</select></label>`
          : ''
      }
    </div>${loadedLine(snapshot)}<div data-legacy-mapping>${mapping(snapshot)}</div>
    <div class="actions"><button>Preview move</button></div></form>
    <div id="legacy-import-review" aria-live="polite">${reviewMarkup(snapshot)}</div>
    <div id="legacy-import-result">${completedMarkup(snapshot)}</div>
  </section>`;
}
function refresh(snapshot: Snapshot, focus?: string) {
  const section = document.querySelector('[data-legacy-import]');
  if (!section) return;
  section.outerHTML = legacyImportSection(snapshot);
  if (focus) document.querySelector<HTMLElement>(focus)?.focus();
}
async function readExport(file: File, community: string) {
  if (file.size > 200 * 1024 * 1024)
    throw new Error(
      'This file is larger than 200 MB. Export one channel at a time with --channel.',
    );
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = hex(await crypto.subtle.digest('SHA-256', bytes));
  let text: string;
  try {
    text =
      bytes[0] === 0x1f && bytes[1] === 0x8b
        ? await new Response(
            new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
          ).text()
        : new TextDecoder().decode(bytes);
  } catch {
    throw new Error('This .gz file is damaged. Download or export it again.');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('This is not an export from scripts/export_for_rts_pickup.py.');
  }
  const parsed = legacyExportSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `This file is not a supported old-bot export (${issue.path.join('.') || 'file'}: ${issue.message}). Use the exporter from this release.`,
    );
  }
  return { community, fileName: file.name, digest, bundle: parsed.data };
}
document.addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement | HTMLSelectElement;
  if (!input.closest?.('[data-kind="legacy-import"]') || !lastSnapshot) return;
  invalidateLegacyImport();
  if (input.name === 'gameId' || input.name === 'ladder') {
    choose(
      lastSnapshot,
      input.name === 'gameId' ? input.value : choice?.gameId,
      input.name === 'ladder' ? input.value : choice?.ladder,
    );
    const box = document.querySelector('[data-legacy-mapping]');
    if (box) box.innerHTML = mapping(lastSnapshot);
  } else if (input.name.startsWith('queue:') && choice) {
    const key = input.name.slice('queue:'.length);
    if (input.value) choice.queues[key] = input.value;
    else delete choice.queues[key];
  }
});
async function previewMove(data: FormData, snapshot: Snapshot, h: Helpers) {
  invalidateLegacyImport();
  completed = null;
  const file = data.get('file') as File | null;
  if (file?.size) {
    loaded = await readExport(file, snapshot.communityId);
    choose(snapshot, String(data.get('gameId') ?? ''));
  }
  if (!loaded || !choice) throw new Error('Choose the export file first.');
  if (!choice.gameId) throw new Error('Add a game with a queue in Setup before importing.');
  const build = buildLegacyImport(loaded.bundle, {
    ladder: choice.ladder,
    gameId: choice.gameId,
    queues: choice.queues,
    digest: loaded.digest,
  });
  const preview = await send<LegacyPreview>(h, 'import/legacy/preview', build.plan);
  review = { build, preview, community: snapshot.communityId };
  refresh(snapshot, '#legacy-review-heading');
}
function progress(text: string) {
  const box = document.querySelector('#legacy-import-progress');
  if (box) box.textContent = text;
}
/** POST with patience: a 429 waits out the limiter, a transient failure retries the same step. */
async function send<T>(h: Helpers, suffix: string, body: unknown, step = '') {
  for (let attempt = 0; ; attempt++) {
    try {
      return await h.api<T>(h.url(suffix), { method: 'POST', body: JSON.stringify(body) });
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      // Every write rechecks the organizer's Discord permissions; Discord can slow that down too.
      const discord = error instanceof ApiError && error.code === 'discord_rate_limited';
      if ((status === 429 || discord) && attempt < 30) {
        const wait = Number(
          /(?:Wait|after) (\d+) seconds/.exec((error as Error).message)?.[1] ??
            (discord ? 5 : RATE_WINDOW),
        );
        for (let left = wait; left > 0; left--) {
          progress(
            `Waiting ${left} s: ${discord ? 'Discord asked us to slow down' : 'imports are limited to 10 requests a minute'}.${step ? ` ${step} is next.` : ''}`,
          );
          await sleep(1000);
        }
        continue;
      }
      if ((status === 0 || status >= 500) && attempt < 3) {
        progress(`Connection problem; retrying${step ? ` ${step.toLowerCase()}` : ''}…`);
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      throw error;
    }
  }
}
async function startMove(snapshot: Snapshot, h: Helpers) {
  const current = review;
  if (!current || !loaded || current.community !== snapshot.communityId || !current.preview.ok)
    throw new Error('Preview the move first.');
  const { build } = current;
  const total = build.chunks.length;
  let sent = 0;
  try {
    progress('Starting…');
    const started = await send<{ sessionId: string; received: number[]; alreadyImported: boolean }>(
      h,
      'import/legacy/start',
      { plan: build.plan, target: current.preview.target },
      'Starting',
    );
    const pending = build.chunks.filter((c) => !started.received.includes(c.seq));
    sent = total - pending.length;
    for (const chunk of pending) {
      const label = `Part ${chunk.seq + 1} of ${total}`;
      progress(
        `${label}: ${chunk.kind === 'matches' ? `${chunk.rows.length} matches` : `${chunk.rows.length} rating changes`}…`,
      );
      await send(h, `import/legacy/${started.sessionId}/chunk`, chunk, label);
      sent++;
    }
    progress('Finishing: setting final ratings and profile links…');
    const summary = await send<LegacySummary & { alreadyImported: boolean }>(
      h,
      `import/legacy/${started.sessionId}/commit`,
      {},
      'The final step',
    );
    completed = { community: snapshot.communityId, fileName: loaded.fileName, summary };
    review = null;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Try again.';
    progress('');
    throw new Error(
      `The move paused after ${sent} of ${total} parts: ${message} Nothing is lost: preview the same file again and continue.`,
    );
  }
  refresh(snapshot, '[data-legacy-result-heading]');
  let refreshError = '';
  try {
    await h.reload();
  } catch (error) {
    refreshError = error instanceof Error ? error.message : 'Try again.';
  }
  h.notice(
    `Move complete: ${(completed.summary.counts.createdMatches ?? 0) + (completed.summary.counts.replacedMatches ?? 0)} matches imported.${refreshError ? ` Records could not refresh (${refreshError}); reload the page.` : ''}`,
  );
}
/** Handles this section's two forms; false for every other form. */
export async function legacyImportSubmit(
  form: HTMLFormElement,
  data: FormData,
  snapshot: Snapshot,
  h: Helpers,
) {
  if (form.dataset.kind === 'legacy-import') {
    await previewMove(data, snapshot, h);
    return true;
  }
  if (form.dataset.kind === 'legacy-start') {
    await startMove(snapshot, h);
    return true;
  }
  return false;
}
