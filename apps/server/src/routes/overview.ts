import { sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { RouteDeps } from '../app';
import { inAccounts, seesContact } from './accounts';
import { requireWorkspace, who } from './guard';

/**
 * The numbers on the Home page. One round trip, all scoped to the workspace, and to the people
 * on the channels this teammate sees.
 */
export const overviewRoutes =
  ({ db }: RouteDeps): FastifyPluginAsync =>
  async (app) => {
    app.addHook('preHandler', requireWorkspace);

    app.get('/overview', async (req) => {
      const { workspace } = who(req);
      const ws = workspace.id;
      const seen = seesContact(sql`c.id`, workspace.accounts);
      const contactsSeen = sql`contacts c where c.workspace_id = ${ws} and ${seen}`;
      const seenAccounts = workspace.accounts;
      const instagramSeen =
        seenAccounts === null
          ? sql`true`
          : seenAccounts.length
            ? inAccounts(sql`ig_user_id`, seenAccounts)
            : sql`false`;
      const result = await db.execute<{
        contacts: number;
        new_contacts_7d: number;
        live_flows: number;
        active_runs: number;
        sent_7d: number;
        leads: number;
        instagram: number;
      }>(sql`select
        (select count(*)::int from ${contactsSeen}) as contacts,
        (select count(*)::int from ${contactsSeen} and c.created_at > now() - interval '7 days') as new_contacts_7d,
        (select count(*)::int from flows where workspace_id = ${ws} and archived_at is null and disabled_at is null and published_version_id is not null) as live_flows,
        (select count(*)::int from runs r, ${contactsSeen} and c.id = r.contact_id and r.status = 'waiting') as active_runs,
        (select count(*)::int from messages m, ${contactsSeen} and c.id = m.contact_id and m.direction = 'out' and m.status = 'sent' and m.created_at > now() - interval '7 days' and m.content->>'imported' is null) as sent_7d,
        (select count(*)::int from ${contactsSeen} and c.email is not null) as leads,
        (select count(*)::int from instagram_accounts where workspace_id = ${ws} and status = 'connected' and ${instagramSeen}) as instagram`);
      const r = result.rows[0];
      return {
        contacts: r?.contacts ?? 0,
        newContacts7d: r?.new_contacts_7d ?? 0,
        liveFlows: r?.live_flows ?? 0,
        activeRuns: r?.active_runs ?? 0,
        sent7d: r?.sent_7d ?? 0,
        leads: r?.leads ?? 0,
        instagram: r?.instagram ?? 0,
      };
    });
  };
