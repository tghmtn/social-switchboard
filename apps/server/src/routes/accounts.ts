import { and, eq, type SQL, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { RouteDeps } from '../app';
import type { Db } from '../db/client';
import { facebookPages, instagramAccounts } from '../db/schema';
import * as graph from '../instagram/graph';
import { decryptOptional } from '../instagram/settings';
import { notFound, requireWorkspace, who } from './guard';

// The connected accounts (Instagram accounts and Facebook Pages) as the inbox and contacts name
// them: by the id a person's identity carries (account_ref), with the account's own picture.

export type Account = { id: string; channel: 'instagram' | 'facebook'; name: string };

export async function accountsOf(db: Db, workspaceId: string): Promise<Account[]> {
  const [instagram, facebook] = await Promise.all([
    db
      .select({ id: instagramAccounts.igUserId, name: instagramAccounts.username })
      .from(instagramAccounts)
      .where(eq(instagramAccounts.workspaceId, workspaceId)),
    db
      .select({ id: facebookPages.pageId, name: facebookPages.name })
      .from(facebookPages)
      .where(eq(facebookPages.workspaceId, workspaceId)),
  ]);
  return [
    ...instagram.map((a) => ({
      id: a.id,
      channel: 'instagram' as const,
      name: a.name ?? 'Instagram',
    })),
    ...facebook.map((p) => ({
      id: p.id,
      channel: 'facebook' as const,
      name: p.name ?? 'Facebook Page',
    })),
  ];
}

/** A filter by account: one or more account ids, comma-separated (an empty list is all). */
export const accountIdsParam = z
  .string()
  .max(1000)
  .optional()
  .transform((s) => [
    ...new Set(
      (s ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ])
  .pipe(z.array(z.string().regex(/^[\w.-]{1,100}$/)).max(20));

/** `column in (ids)` for a filter by account. */
export const inAccounts = (column: SQL, ids: string[]) =>
  sql`${column} in (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`;

/** Which account someone talks to, named only once there's more than one to tell apart. */
export async function accountNamer(db: Db, workspaceId: string) {
  const all = await accountsOf(db, workspaceId);
  const byId = new Map(all.map((a) => [a.id, a]));
  const several = all.length > 1;
  return {
    /** For filtering by account: empty unless there's more than one. */
    accounts: several ? all : [],
    of: (ref: string | null) => (several && ref ? (byId.get(ref) ?? null) : null),
  };
}

/** Meta's picture links stop working after a few days: `oe` says when, in seconds, as hex. */
function stillGood(url: string | null): url is string {
  if (!url) return false;
  try {
    const oe = new URL(url).searchParams.get('oe');
    return !oe || Number.parseInt(oe, 16) * 1000 > Date.now() + 3_600_000;
  } catch {
    return false;
  }
}

export const accountRoutes =
  ({ db, config }: RouteDeps): FastifyPluginAsync =>
  async (app) => {
    app.addHook('preHandler', requireWorkspace);

    /** Every connected account (Instagram accounts and Facebook Pages), by the id triggers use. */
    app.get('/accounts', async (req) => ({
      accounts: await accountsOf(db, who(req).workspace.id),
    }));

    /** The account's profile picture: Meta's link, asked for again once the saved one runs out. */
    app.get('/accounts/:ref/picture', async (req, reply) => {
      const { workspace } = who(req);
      const { ref } = z.object({ ref: z.string().trim().min(1).max(100) }).parse(req.params);
      const [ig] = await db
        .select()
        .from(instagramAccounts)
        .where(
          and(eq(instagramAccounts.workspaceId, workspace.id), eq(instagramAccounts.igUserId, ref)),
        );
      let url: string | null = null;
      if (ig) {
        url = ig.profilePictureUrl;
        const token = decryptOptional(config.appSecret, ig.accessTokenEnc);
        if (!stillGood(url) && token) {
          try {
            const profile =
              ig.apiHost === 'facebook'
                ? await graph.instagramAccount(token, ref)
                : await graph.me(token);
            if (profile.profile_picture_url) {
              url = profile.profile_picture_url;
              await db
                .update(instagramAccounts)
                .set({ profilePictureUrl: url })
                .where(eq(instagramAccounts.id, ig.id));
            }
          } catch (err) {
            req.log.info({ err: String(err) }, 'account picture: Instagram lookup failed');
          }
        }
      } else {
        const [page] = await db
          .select({ pictureUrl: facebookPages.pictureUrl })
          .from(facebookPages)
          .where(and(eq(facebookPages.workspaceId, workspace.id), eq(facebookPages.pageId, ref)));
        url = page?.pictureUrl ?? null;
      }
      if (!url) throw notFound('Picture');
      return reply.header('cache-control', 'private, max-age=3600').redirect(url);
    });
  };
