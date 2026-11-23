import { buildInfo } from '../build-info';
import { retryDelay } from '../games/transport';
import type { ProviderResult, ReplayReference } from '../games/types';

/**
 * Optional replay archive: one provider replay file per bot match, kept in R2 for later parsing.
 * Off unless a game turns on "Save replay files" and the installation binds an R2 bucket.
 * R2 Standard storage costs about US$0.015 per GB-month (first 10 GB-month free per account);
 * one AoE2 team-game replay is typically 1–3 MB. See docs/connectors/aoe2.md.
 */
export const replayHosts = new Set(['aoe.ms']);
export const replayMaxBytes = 25 * 1024 * 1024;
/** Retry delays after a failed download; the last failure gives up and is shown as failed. */
export const replayRetryMs = [5 * 60000, 30 * 60000, 2 * 3600000];

function safeHttps(input: string, hosts?: Set<string>): URL | null {
  try {
    const u = new URL(input);
    return u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      (!hosts || hosts.has(u.hostname))
      ? u
      : null;
  } catch {
    return null;
  }
}
export const allowedReplayUrl = (input: string) => !!safeHttps(input, replayHosts);

export function replayKey(
  communityId: string,
  matchId: string,
  adapterId: string,
  nativeId: string,
  perspectiveId?: string,
) {
  const part = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return `replays/${part(communityId)}/${part(matchId)}/${part(adapterId)}-${part(nativeId)}${perspectiveId ? `-${part(perspectiveId)}` : ''}`;
}

/** Prefer a linked roster player's own recording, then any available one. */
export function chooseReplay(
  references: ReplayReference[],
  linkedProfiles: string[],
  now = Date.now(),
): ReplayReference | undefined {
  const usable = references.filter(
    (r) =>
      r.availability === 'available' &&
      !!r.sourceUrl &&
      allowedReplayUrl(r.sourceUrl) &&
      (!r.expiresAt || r.expiresAt > now),
  );
  return (
    usable.find((r) => r.perspectiveId && linkedProfiles.includes(r.perspectiveId)) ?? usable[0]
  );
}

/**
 * A bounded binary download. The first URL must be an allowed replay host; at most three HTTPS
 * redirects are followed by hand (the provider's short link points at its file storage). Text
 * pages are rejected rather than archived.
 */
export async function downloadReplay(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderResult<{ bytes: Uint8Array; contentType: string }>> {
  let target = safeHttps(url, replayHosts);
  if (!target) return { status: 'invalid_response' };
  try {
    for (let hop = 0; hop < 4; hop++) {
      const response: Response = await fetchImpl(target.toString(), {
        headers: {
          'User-Agent': `CommunityGames/${buildInfo.version} (+https://github.com/ddk220-light/NammaPUBobot)`,
          Accept: 'application/zip, application/octet-stream',
        },
        signal: AbortSignal.timeout(30000),
        redirect: 'manual',
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const next: string | null = response.headers.get('Location');
        target = next ? safeHttps(new URL(next, target).toString()) : null;
        if (!target || hop === 3) return { status: 'invalid_response' };
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        const status =
          response.status === 404
            ? 'not_found'
            : response.status === 429
              ? 'throttled'
              : [401, 403].includes(response.status)
                ? 'authentication_required'
                : 'unavailable';
        const retryAfterMs = retryDelay(response.headers.get('Retry-After'));
        return {
          status,
          ...(retryAfterMs || status === 'throttled'
            ? { retryAfterMs: retryAfterMs ?? 120000 }
            : {}),
        };
      }
      const type = (response.headers.get('Content-Type') ?? '').toLowerCase();
      if (/text\/|json|xml/.test(type)) {
        await response.body?.cancel();
        return { status: 'invalid_response' };
      }
      const declared = Number(response.headers.get('Content-Length'));
      if (Number.isFinite(declared) && declared > replayMaxBytes) {
        await response.body?.cancel();
        return { status: 'invalid_response' };
      }
      const reader = response.body?.getReader();
      if (!reader) return { status: 'invalid_response' };
      const parts: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > replayMaxBytes) return { status: 'invalid_response' };
          parts.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!length) return { status: 'invalid_response' };
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
      return {
        status: 'ok',
        value: { bytes, contentType: zip ? 'application/zip' : 'application/octet-stream' },
      };
    }
  } catch {
    return { status: 'unavailable' };
  }
  return { status: 'invalid_response' };
}

/** Deletes every saved replay file for a community (part of deleting its data). */
export async function deleteReplayFiles(bucket: R2Bucket | undefined, communityId: string) {
  if (!bucket) return 0;
  const prefix = replayKey(communityId, 'x', 'x', 'x').split('/').slice(0, 2).join('/') + '/';
  let deleted = 0,
    cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    const keys = page.objects.map((o) => o.key);
    if (keys.length) await bucket.delete(keys);
    deleted += keys.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}
