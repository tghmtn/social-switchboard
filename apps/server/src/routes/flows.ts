import {
  type FlowIssue,
  flowGraph,
  HANDLE_PLACEHOLDER,
  STARTERS,
  type TriggerConfig,
  triggerConfig,
  validateFlow,
} from '@social-switchboard/flow';
import { and, desc, eq, inArray, isNull, max, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { RouteDeps } from '../app';
import type { Db, Tx } from '../db/client';
import { flows, flowVersions, instagramAccounts, runs, triggers } from '../db/schema';
import { answerEarlier, earlierComments } from '../instagram/earlier';
import { MetaError } from '../instagram/graph';
import { postAccountsOf } from '../instagram/owners';
import { accountNamer, accountsOf, type Seen, seesAccount } from './accounts';
import { notFound, requireWorkspace, who } from './guard';

const idParam = z.object({ id: z.uuid() });
// Name the outer row explicitly inside select-list subqueries (see CONTACT_ID in contacts.ts).
const FLOW_ID = sql.raw('"flows"."id"');
const channelList = z.array(z.string().trim().min(1).max(40)).max(20).nullable();
/** Connected accounts a trigger listens on (Instagram account or Facebook Page ids); none: all. */
const accountList = z
  .array(z.string().regex(/^[0-9]{1,64}$/))
  .max(10)
  .nullable()
  .transform((ids) => (ids?.length ? [...new Set(ids)] : null));
/** Trigger types only Instagram has, so they listen there whatever platform is asked for. */
const STORIES = new Set(['story_reply', 'story_mention']);

/** Wiring checks plus the ones that need the database (does the "go to" flow exist?). */
async function checkFlow(
  db: Db | Tx,
  workspaceId: string,
  graph: z.infer<typeof flowGraph>,
): Promise<FlowIssue[]> {
  const issues = validateFlow(graph);
  const targets = graph.nodes.flatMap((n) =>
    n.type === 'goto_flow' ? [{ node: n.id, flow: n.data.flowId }] : [],
  );
  if (targets.length > 0) {
    const ids = targets.map((t) => t.flow).filter((id) => z.uuid().safeParse(id).success);
    const found = ids.length
      ? await db
          .select({ id: flows.id })
          .from(flows)
          .where(
            and(
              eq(flows.workspaceId, workspaceId),
              isNull(flows.archivedAt),
              inArray(flows.id, ids),
            ),
          )
      : [];
    const known = new Set(found.map((f) => f.id));
    for (const t of targets) {
      if (!known.has(t.flow)) {
        issues.push({
          severity: 'error',
          code: 'edge_unknown_node',
          // Nothing picked yet ("choose") isn't an id at all.
          message: z.uuid().safeParse(t.flow).success
            ? 'This step goes to an automation that doesn’t exist any more. Pick another.'
            : 'Pick the automation this step goes to.',
          nodeId: t.node,
        });
      }
    }
  }
  return issues;
}

/** Ends the conversations in the middle of a flow that's been switched off or deleted. */
async function stopRuns(tx: Tx, flowId: string, now: Date) {
  await tx
    .update(runs)
    .set({ status: 'cancelled', endedAt: now, updatedAt: now, wakeAt: null })
    .where(and(eq(runs.flowId, flowId), eq(runs.status, 'waiting')));
}

export const flowRoutes =
  ({ db, config }: RouteDeps): FastifyPluginAsync =>
  async (app) => {
    app.addHook('preHandler', requireWorkspace);

    const ownFlow = async (workspaceId: string, id: string) => {
      const [flow] = await db
        .select()
        .from(flows)
        .where(and(eq(flows.id, id), eq(flows.workspaceId, workspaceId), isNull(flows.archivedAt)));
      if (!flow) throw notFound('Automation');
      return flow;
    };
    /** A trigger's accounts must be this workspace's. */
    const ownAccounts = async (workspaceId: string, ids: string[] | null | undefined) => {
      if (!ids?.length) return;
      const mine = new Set((await accountsOf(db, workspaceId)).map((a) => a.id));
      if (ids.some((id) => !mine.has(id))) throw notFound('Account');
    };

    /**
     * The triggers a teammate sees: not ones limited to accounts they don't see, or whose posts
     * are all on one. Everyone who sees every channel sees them all.
     */
    const seenTriggers = async <T extends { config: TriggerConfig; accounts: string[] | null }>(
      workspaceId: string,
      seen: Seen,
      list: T[],
    ): Promise<T[]> => {
      if (seen === null) return list;
      const watched = (t: T) =>
        t.config.type === 'comment'
          ? t.config.mediaIds
          : t.config.type === 'story_reply'
            ? t.config.storyIds
            : [];
      const owners = await postAccountsOf(db, config.appSecret, workspaceId, list.flatMap(watched));
      return list.filter((t) => {
        if (t.accounts?.length && !t.accounts.some((a) => seesAccount(seen, a))) return false;
        const on = watched(t).flatMap((id) => owners.get(id) ?? []);
        return on.length === 0 || on.some((a) => seesAccount(seen, a));
      });
    };
    /** An automation is out of sight when it has triggers and the teammate sees none of them. */
    const hiddenFlows = async (workspaceId: string, seen: Seen, flowIds?: string[]) => {
      if (seen === null) return new Set<string>();
      const all = await db
        .select({ flowId: triggers.flowId, config: triggers.config, accounts: triggers.accounts })
        .from(triggers)
        .where(
          and(
            eq(triggers.workspaceId, workspaceId),
            flowIds ? inArray(triggers.flowId, flowIds) : undefined,
          ),
        );
      const seenIds = new Set((await seenTriggers(workspaceId, seen, all)).map((t) => t.flowId));
      return new Set(all.map((t) => t.flowId).filter((id) => !seenIds.has(id)));
    };

    app.get('/flow-starters', async () => ({
      starters: STARTERS.map(({ key, name, description, trigger }) => ({
        key,
        name,
        description,
        trigger,
      })),
    }));

    app.get('/flows', async (req) => {
      const { workspace } = who(req);
      const rows = await db
        .select({
          id: flows.id,
          name: flows.name,
          draft: flows.draft,
          published: flowVersions.graph,
          publishedNumber: flowVersions.number,
          disabledAt: flows.disabledAt,
          updatedAt: flows.updatedAt,
          triggers: sql<number>`(select count(*)::int from triggers t where t.flow_id = ${FLOW_ID})`,
          activeRuns: sql<number>`(select count(*)::int from runs r where r.flow_id = ${FLOW_ID} and r.status = 'waiting')`,
          totalRuns: sql<number>`(select count(*)::int from runs r where r.flow_id = ${FLOW_ID})`,
        })
        .from(flows)
        .leftJoin(flowVersions, eq(flowVersions.id, flows.publishedVersionId))
        .where(and(eq(flows.workspaceId, workspace.id), isNull(flows.archivedAt)))
        .orderBy(desc(flows.updatedAt));
      const hidden = await hiddenFlows(workspace.id, workspace.accounts);
      // The posts its comment triggers watch, for a thumbnail on its tile; and every post or story
      // its triggers watch (on or off), for which account it's for.
      const postIds = new Map<string, string[]>();
      const watched = new Map<string, string[]>();
      // And the accounts its triggers are limited to.
      const limited = new Map<string, string[]>();
      const all = await db
        .select({
          flowId: triggers.flowId,
          config: triggers.config,
          enabled: triggers.enabled,
          accounts: triggers.accounts,
        })
        .from(triggers)
        .where(eq(triggers.workspaceId, workspace.id))
        .orderBy(triggers.position, triggers.createdAt);
      const add = (map: Map<string, string[]>, flowId: string, ids: string[]) => {
        const list = map.get(flowId) ?? [];
        for (const id of ids) if (!list.includes(id)) list.push(id);
        map.set(flowId, list);
      };
      for (const t of all) {
        const ids =
          t.config.type === 'comment'
            ? t.config.mediaIds
            : t.config.type === 'story_reply'
              ? t.config.storyIds
              : [];
        add(watched, t.flowId, ids);
        if (t.enabled && t.config.type === 'comment') add(postIds, t.flowId, ids);
        add(limited, t.flowId, t.accounts ?? []);
      }
      const named = await accountNamer(db, workspace.id, workspace.accounts);
      // Only worth working out once there's more than one account to tell apart.
      const owners = named.accounts.length
        ? await postAccountsOf(db, config.appSecret, workspace.id, [...watched.values()].flat())
        : new Map<string, string>();
      return {
        flows: rows
          .filter((r) => !hidden.has(r.id))
          .map(({ draft, published, disabledAt, ...r }) => ({
            ...r,
            // Both sides come back from jsonb, so key order matches and a string compare is enough.
            hasUnpublishedChanges:
              !published || JSON.stringify(draft) !== JSON.stringify(published),
            on: !disabledAt,
            postIds: postIds.get(r.id) ?? [],
            /**
             * The accounts whose posts it watches, or its triggers are limited to; empty: not tied
             * to one (keywords or any story, on every account).
             */
            accounts: [
              ...new Set([
                ...(watched.get(r.id) ?? [])
                  .map((id) => owners.get(id))
                  .filter((a): a is string => Boolean(a)),
                ...(limited.get(r.id) ?? []),
              ]),
            ].filter((a) => seesAccount(workspace.accounts, a)),
          })),
        /** For filtering by account: only when there's more than one. */
        accounts: named.accounts,
      };
    });

    app.post('/flows', async (req, reply) => {
      const { workspace } = who(req);
      const body = z
        .object({
          name: z.string().trim().min(1).max(100),
          starter: z.enum(STARTERS.map((s) => s.key) as [string, ...string[]]).default('blank'),
          /** Which Instagram account it's for (its id), with more than one. */
          account: z.string().max(64).optional(),
        })
        .parse(req.body);
      const starter = STARTERS.find((s) => s.key === body.starter) ?? STARTERS.at(-1);
      // A starter's links to "your" Instagram profile point at the account it's for, else the
      // first connected one.
      const [account] = await db
        .select({ username: instagramAccounts.username })
        .from(instagramAccounts)
        .where(
          and(
            eq(instagramAccounts.workspaceId, workspace.id),
            body.account ? eq(instagramAccounts.igUserId, body.account) : undefined,
          ),
        )
        .orderBy(instagramAccounts.connectedAt)
        .limit(1);
      const handle = account?.username;
      const graph = flowGraph.parse(
        handle
          ? JSON.parse(JSON.stringify(starter?.graph).replaceAll(HANDLE_PLACEHOLDER, handle))
          : starter?.graph,
      );
      const flow = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(flows)
          .values({ workspaceId: workspace.id, name: body.name, draft: graph })
          .returning();
        if (!created) throw new Error('flow insert returned no row');
        // A comment starter checks they follow first, which only Instagram can tell: on a
        // Facebook Page, commenters would never get past the follow nudge.
        if (starter?.trigger) {
          await tx.insert(triggers).values({
            workspaceId: workspace.id,
            flowId: created.id,
            config: starter.trigger,
            channels: starter.trigger.type === 'comment' ? ['instagram'] : null,
          });
        }
        return created;
      });
      return reply.code(201).send({ flow });
    });

    /** Copies the draft and its triggers into a new, unpublished automation. */
    app.post('/flows/:id/duplicate', async (req, reply) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      const original = await ownFlow(workspace.id, id);
      const flow = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(flows)
          .values({
            workspaceId: workspace.id,
            name: `${original.name.slice(0, 93)} (copy)`,
            draft: original.draft,
          })
          .returning();
        if (!created) throw new Error('flow insert returned no row');
        const copies = await tx
          .select()
          .from(triggers)
          .where(eq(triggers.flowId, id))
          .orderBy(triggers.position, triggers.createdAt);
        if (copies.length > 0) {
          // After every other trigger, so the original keeps answering until the copy changes.
          const [last] = await tx
            .select({ n: max(triggers.position) })
            .from(triggers)
            .where(eq(triggers.workspaceId, workspace.id));
          await tx.insert(triggers).values(
            copies.map((t, i) => ({
              workspaceId: workspace.id,
              flowId: created.id,
              config: t.config,
              channels: t.channels,
              accounts: t.accounts,
              enabled: t.enabled,
              position: (last?.n ?? 0) + 1 + i,
            })),
          );
        }
        return created;
      });
      return reply.code(201).send({ flow });
    });

    app.get('/flows/:id', async (req) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      const flow = await ownFlow(workspace.id, id);
      if ((await hiddenFlows(workspace.id, workspace.accounts, [id])).has(id))
        throw notFound('Automation');
      const [issues, flowTriggers, versions] = await Promise.all([
        checkFlow(db, workspace.id, flow.draft),
        db
          .select()
          .from(triggers)
          .where(eq(triggers.flowId, id))
          .orderBy(triggers.position, triggers.createdAt),
        db
          .select({
            id: flowVersions.id,
            number: flowVersions.number,
            createdAt: flowVersions.createdAt,
          })
          .from(flowVersions)
          .where(and(eq(flowVersions.flowId, id), eq(flowVersions.kind, 'published')))
          .orderBy(desc(flowVersions.number))
          .limit(20),
      ]);
      // Whether the draft differs from what's live (the same test as the flows list).
      const [live] = flow.publishedVersionId
        ? await db
            .select({ graph: flowVersions.graph })
            .from(flowVersions)
            .where(eq(flowVersions.id, flow.publishedVersionId))
        : [];
      const hasUnpublishedChanges =
        !live || JSON.stringify(flow.draft) !== JSON.stringify(live.graph);
      return {
        flow,
        issues,
        triggers: flowTriggers,
        versions,
        hasUnpublishedChanges,
        /** The live version's steps, for throwing away edits made since. */
        live: live?.graph ?? null,
      };
    });

    /** Saves the builder's working copy. Wiring problems are returned, not rejected. */
    app.put('/flows/:id/draft', async (req, reply) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      const parsed = flowGraph.safeParse((req.body as { graph?: unknown } | undefined)?.graph);
      if (!parsed.success)
        return reply.code(400).send({ error: 'invalid_graph', issues: parsed.error.issues });
      await ownFlow(workspace.id, id);
      await db
        .update(flows)
        .set({ draft: parsed.data, updatedAt: new Date() })
        .where(eq(flows.id, id));
      return { issues: await checkFlow(db, workspace.id, parsed.data) };
    });

    /** Renames it, or switches it on or off (off: published, but it answers nothing). */
    app.patch('/flows/:id', async (req) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      const { name, on } = z
        .object({ name: z.string().trim().min(1).max(100), on: z.boolean() })
        .partial()
        .refine((b) => b.name !== undefined || b.on !== undefined)
        .parse(req.body);
      await ownFlow(workspace.id, id);
      const now = new Date();
      const flow = await db.transaction(async (tx) => {
        const [flow] = await tx
          .update(flows)
          .set({
            // Switching on or off isn't an edit, so it doesn't move it up the list.
            ...(name !== undefined ? { name, updatedAt: now } : {}),
            ...(on !== undefined ? { disabledAt: on ? null : now } : {}),
          })
          .where(eq(flows.id, id))
          .returning();
        // Off means it stops answering, so conversations in the middle of it end too.
        if (on === false) await stopRuns(tx, id, now);
        return flow;
      });
      return { flow };
    });

    app.post('/flows/:id/publish', async (req, reply) => {
      const { user, workspace } = who(req);
      const { id } = idParam.parse(req.params);
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`flow:${id}`}, 0))`);
        const [flow] = await tx
          .select()
          .from(flows)
          .where(
            and(eq(flows.id, id), eq(flows.workspaceId, workspace.id), isNull(flows.archivedAt)),
          );
        if (!flow) throw notFound('Automation');
        const issues = await checkFlow(tx, workspace.id, flow.draft);
        if (issues.some((i) => i.severity === 'error'))
          return reply.code(422).send({ error: 'flow_has_errors', issues });

        const [last] = await tx
          .select({ n: max(flowVersions.number) })
          .from(flowVersions)
          .where(and(eq(flowVersions.flowId, id), eq(flowVersions.kind, 'published')));
        const [version] = await tx
          .insert(flowVersions)
          .values({
            workspaceId: workspace.id,
            flowId: id,
            kind: 'published',
            number: (last?.n ?? 0) + 1,
            graph: flow.draft,
            createdBy: user.id,
          })
          .returning({ id: flowVersions.id, number: flowVersions.number });
        if (!version) throw new Error('version insert returned no row');
        // Publishing puts it live, so it switches back on too.
        await tx
          .update(flows)
          .set({ publishedVersionId: version.id, disabledAt: null, updatedAt: new Date() })
          .where(eq(flows.id, id));
        return { version, issues };
      });
    });

    /** Archives the flow and stops its runs. History stays for analytics. */
    app.delete('/flows/:id', async (req, reply) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      await ownFlow(workspace.id, id);
      const now = new Date();
      await db.transaction(async (tx) => {
        await tx.update(flows).set({ archivedAt: now, updatedAt: now }).where(eq(flows.id, id));
        await stopRuns(tx, id, now);
      });
      return reply.code(204).send();
    });

    // ------------------------------------------------------------ triggers

    app.get('/triggers', async (req) => {
      const { workspace } = who(req);
      const rows = await db
        .select({
          trigger: triggers,
          flowName: flows.name,
          // Live: published and switched on.
          published: sql<boolean>`${flows.publishedVersionId} is not null and ${flows.disabledAt} is null`,
        })
        .from(triggers)
        .innerJoin(flows, eq(flows.id, triggers.flowId))
        .where(and(eq(triggers.workspaceId, workspace.id), isNull(flows.archivedAt)))
        .orderBy(triggers.position, triggers.createdAt);
      const seen = await seenTriggers(
        workspace.id,
        workspace.accounts,
        rows.map((r) => ({ ...r, config: r.trigger.config, accounts: r.trigger.accounts })),
      );
      return {
        triggers: seen.map((r) => ({
          ...r.trigger,
          flowName: r.flowName,
          flowPublished: r.published,
        })),
      };
    });

    app.post('/triggers', async (req, reply) => {
      const { workspace } = who(req);
      const body = z
        .object({
          flowId: z.uuid(),
          config: triggerConfig,
          channels: channelList.default(null),
          accounts: accountList.default(null),
          enabled: z.boolean().default(true),
        })
        .parse(req.body);
      await ownAccounts(workspace.id, body.accounts);
      if (STORIES.has(body.config.type)) body.channels = ['instagram'];
      await ownFlow(workspace.id, body.flowId);
      const [last] = await db
        .select({ n: max(triggers.position) })
        .from(triggers)
        .where(eq(triggers.workspaceId, workspace.id));
      const [trigger] = await db
        .insert(triggers)
        .values({ ...body, workspaceId: workspace.id, position: (last?.n ?? 0) + 1 })
        .returning();
      return reply.code(201).send({ trigger });
    });

    app.patch('/triggers/:id', async (req) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      const body = z
        .object({
          flowId: z.uuid(),
          config: triggerConfig,
          channels: channelList,
          accounts: accountList,
          enabled: z.boolean(),
          position: z.number().int().min(0),
        })
        .partial()
        .parse(req.body);
      await ownAccounts(workspace.id, body.accounts);
      if (body.flowId) await ownFlow(workspace.id, body.flowId);
      if (body.channels !== undefined || body.config) {
        const [current] = await db
          .select({ config: triggers.config })
          .from(triggers)
          .where(and(eq(triggers.id, id), eq(triggers.workspaceId, workspace.id)));
        const type = (body.config ?? current?.config)?.type;
        if (type && STORIES.has(type)) body.channels = ['instagram'];
      }
      const [trigger] = await db
        .update(triggers)
        .set({ ...body, updatedAt: new Date() })
        .where(and(eq(triggers.id, id), eq(triggers.workspaceId, workspace.id)))
        .returning();
      if (!trigger) throw notFound('Trigger');
      return { trigger };
    });

    /**
     * People who commented before this comment trigger's automation was on, within Instagram's 7
     * days for a private reply: how many (GET), and answering them like new comments (POST).
     */
    const earlier = async (workspaceId: string, id: string) => {
      try {
        const found = await earlierComments(db, config.appSecret, workspaceId, id);
        if (!found) throw notFound('Trigger');
        return found;
      } catch (err) {
        if (err instanceof MetaError) return { problem: err.friendly };
        throw err;
      }
    };
    app.get('/triggers/:id/earlier-comments', async (req) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      const found = await earlier(workspace.id, id);
      if ('problem' in found && found.problem) return { problem: found.problem };
      if (!('due' in found)) return { problem: 'Instagram didn’t answer.' };
      return {
        people: found.due.length,
        more: found.more,
        answered: found.answered,
        tooOld: found.tooOld,
        posts: found.posts,
        /** A few of them, by @username. */
        sample: found.due.flatMap((c) => (c.from.username ? [c.from.username] : [])).slice(0, 5),
      };
    });
    app.post('/triggers/:id/earlier-comments', async (req, reply) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      const found = await earlier(workspace.id, id);
      if ('problem' in found && found.problem)
        return reply.code(409).send({ error: found.problem });
      if (!('due' in found)) return reply.code(502).send({ error: 'Instagram didn’t answer.' });
      return { queued: await answerEarlier(db, found.due), more: found.more };
    });

    app.delete('/triggers/:id', async (req, reply) => {
      const { workspace } = who(req);
      const { id } = idParam.parse(req.params);
      const deleted = await db
        .delete(triggers)
        .where(and(eq(triggers.id, id), eq(triggers.workspaceId, workspace.id)))
        .returning({ id: triggers.id });
      if (deleted.length === 0) throw notFound('Trigger');
      return reply.code(204).send();
    });
  };
