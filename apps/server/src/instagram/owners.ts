import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client';
import { instagramAccounts, postAccounts } from '../db/schema';
import { mediaOwner } from './graph';
import { decryptOptional } from './settings';

// Which connected account each post belongs to, for telling automations apart by account: a
// comment trigger watches particular posts, and a post is one account's.

/** Posts nobody could place (deleted, or not ours), not asked about again for a while. */
const unplaced = new Map<string, number>();
const RETRY_MS = 3_600_000;

export async function postAccountsOf(
  db: Db,
  appSecret: string,
  workspaceId: string,
  ids: string[],
): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  const unique = [...new Set(ids)];
  // A Facebook Page post's id starts with its Page's.
  for (const id of unique) {
    const page = id.includes('_') ? id.split('_')[0] : undefined;
    if (page) owners.set(id, page);
  }
  const rest = unique.filter((id) => !owners.has(id));
  if (rest.length === 0) return owners;
  const known = await db
    .select({ mediaId: postAccounts.mediaId, accountRef: postAccounts.accountRef })
    .from(postAccounts)
    .where(and(eq(postAccounts.workspaceId, workspaceId), inArray(postAccounts.mediaId, rest)));
  for (const k of known) owners.set(k.mediaId, k.accountRef);

  const now = Date.now();
  const missing = rest.filter(
    (id) => !owners.has(id) && now - (unplaced.get(`${workspaceId}:${id}`) ?? 0) > RETRY_MS,
  );
  if (missing.length === 0) return owners;
  const accounts = (
    await db
      .select()
      .from(instagramAccounts)
      .where(
        and(
          eq(instagramAccounts.workspaceId, workspaceId),
          eq(instagramAccounts.status, 'connected'),
        ),
      )
  )
    .map((a) => ({ ...a, token: decryptOptional(appSecret, a.accessTokenEnc) }))
    .filter((a) => a.token);
  const ask = async (id: string) => {
    for (const a of accounts) {
      try {
        const owner = await mediaOwner(
          a.token as string,
          a.apiHost === 'facebook' ? 'facebook' : 'instagram',
          id,
        );
        // Instagram login only reads your own posts, sometimes without saying whose.
        return owner ?? a.igUserId;
      } catch {
        // Not readable with this account's token: try the next.
      }
    }
    return undefined;
  };
  // A few at a time, so a long list doesn't flood Meta.
  for (let i = 0; i < missing.length; i += 6) {
    const batch = missing.slice(i, i + 6);
    const found = await Promise.all(batch.map(async (id) => [id, await ask(id)] as const));
    for (const [id, owner] of found) {
      if (owner) owners.set(id, owner);
      else unplaced.set(`${workspaceId}:${id}`, now);
    }
    const save = found.filter((f): f is readonly [string, string] => Boolean(f[1]));
    if (save.length)
      await db
        .insert(postAccounts)
        .values(save.map(([mediaId, accountRef]) => ({ workspaceId, mediaId, accountRef })))
        .onConflictDoNothing();
  }
  return owners;
}
