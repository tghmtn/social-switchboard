import {
  matchCommentTrigger,
  matchTrigger,
  type TriggerConfig,
  triggerConfig,
} from '@social-switchboard/flow';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type ApiCall,
  accountIds,
  accountNames,
  describeTrigger,
  failed,
  runTool,
  TOOLS,
} from '../ai/assistant';
import type { Db } from '../db/client';
import { type Seen, seesContact } from '../routes/accounts';

// The MCP connector's tools: the in-app assistant's (same names and the same code path, so its
// guide fits) plus contacts, the Inbox, the Simulator and the rest of what the app's pages do.
// Everything goes through the app's own API as the person who connected, so their role's limits
// and every check the pages get apply here too. Channel setup is left out on purpose.

export type McpContext = {
  api: ApiCall;
  db: Db;
  workspaceId: string;
  /** The channels the person sees; their activity lists only people on those. */
  accounts: Seen;
  user: { id: string; name: string; email: string };
};
type Result = { text: string; isError?: boolean };
type Annotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};
export type McpTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Annotations;
  run: (ctx: McpContext, input: Record<string, unknown>) => Promise<Result>;
};

const READ: Annotations = { readOnlyHint: true, openWorldHint: false };
const CHANGE: Annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const REMOVE: Annotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const SEND: Annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const ok = (data: unknown): Result => ({ text: JSON.stringify(data, null, 1) });
const refused = (r: { status: number; body: unknown }): Result => ({
  text: failed(r),
  isError: true,
});
const problem = (text: string): Result => ({ text, isError: true });
const enc = encodeURIComponent;

/** One of the in-app assistant's tools, as it runs there, under a description for this side. */
function shared(name: string, title: string, description: string, annotations: Annotations) {
  const original = TOOLS.find((t) => t.name === name);
  if (!original) throw new Error(`no assistant tool ${name}`);
  return {
    name,
    title,
    description,
    inputSchema: original.input_schema as Record<string, unknown>,
    annotations,
    run: async (ctx: McpContext, input: Record<string, unknown>) => {
      const r = await runTool(ctx.api, name, input);
      return { text: r.content, isError: !r.ok };
    },
  } satisfies McpTool;
}

/** A tool with its input checked by a zod schema (also its JSON schema). */
function tool<S extends z.ZodObject>(def: {
  name: string;
  title: string;
  description: string;
  input: S;
  annotations: Annotations;
  run: (ctx: McpContext, input: z.infer<S>) => Promise<Result>;
}): McpTool {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(def.input, { io: 'input' });
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema,
    annotations: def.annotations,
    run: async (ctx, raw) => {
      const parsed = def.input.safeParse(raw);
      if (!parsed.success)
        return problem(
          `The input wasn't right: ${parsed.error.issues
            .slice(0, 6)
            .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
            .join('; ')}`,
        );
      return def.run(ctx, parsed.data);
    },
  };
}

const id = (what: string) => z.uuid().describe(what);
const flowId = id('The automation’s id (from list_flows)');
const contactId = id('The contact’s id (from find_contacts or list_conversations)');
const triggerId = id('The trigger’s id (from get_flow or list_triggers)');

// ---------------------------------------------------------------- shared helpers

const name = (c: { firstName?: unknown; lastName?: unknown }) =>
  [c.firstName, c.lastName].filter(Boolean).join(' ') || null;

type Content = {
  kind?: string;
  text?: string;
  payload?: string;
  ref?: string;
  comment?: unknown;
  story?: { kind?: string };
  attachments?: { type?: string }[];
  message?: {
    parts?: { type: string; text?: string; url?: string; name?: string }[];
    buttons?: { kind: string; label: string; url?: string }[];
    quickReplies?: { label: string }[];
  };
  privateReplyTo?: string;
  publicReplyTo?: string;
};

/** A message as one readable line: what they sent, or what went out with its buttons. */
function render(raw: unknown): string {
  const c = (raw ?? {}) as Content;
  if (c.kind === 'in') {
    if (c.comment) return `(commented) ${c.text ?? ''}`;
    if (c.story?.kind === 'mention') return '(mentioned you in their story)';
    if (c.story?.kind === 'reply') return `(replied to your story) ${c.text ?? ''}`;
    if (c.ref) return `(opened the link with ref=${c.ref})`;
    if (c.payload) return `(tapped) ${c.text ?? ''}`;
    const attached = c.attachments?.length ? `(sent ${c.attachments[0]?.type ?? 'a file'})` : '';
    return [c.text, attached].filter(Boolean).join(' ') || '(something with no text)';
  }
  const m = c.message ?? {};
  const parts = (m.parts ?? []).map((p) =>
    p.type === 'text'
      ? p.text
      : p.type === 'file'
        ? `[file ${p.name}: ${p.url}]`
        : `[image ${p.url}]`,
  );
  const buttons = (m.buttons ?? []).map((b) =>
    b.kind === 'url' ? `[button “${b.label}” → ${b.url}]` : `[button “${b.label}”]`,
  );
  const quick = (m.quickReplies ?? []).map((q) => `(${q.label})`);
  const where = c.publicReplyTo
    ? '(public reply under their comment) '
    : c.privateReplyTo
      ? '(private reply to their comment) '
      : '';
  return `${where}${[...parts, ...buttons, ...quick].join(' ')}`;
}

/** Tag names to ids (the Inbox filters by id); a string: what's wrong. */
async function tagIdOf(api: ApiCall, tag: string) {
  const r = await api('GET', '/api/tags');
  if (r.status !== 200) return failed(r);
  const list = (r.body as { tags: { id: string; name: string }[] }).tags;
  const found = list.find((t) => t.name.toLowerCase() === tag.trim().toLowerCase());
  return found ? { id: found.id } : `There's no tag called “${tag}”.`;
}

/** Teammates by id, and finding one by name or email. */
async function team(api: ApiCall) {
  const r = await api('GET', '/api/team');
  const members =
    r.status === 200
      ? (
          r.body as {
            members: { userId: string; firstName: string; lastName: string; email: string }[];
          }
        ).members
      : [];
  const label = (m: (typeof members)[number]) => name(m) ?? m.email;
  return {
    nameOf: (userId: unknown) => {
      const m = members.find((x) => x.userId === userId);
      return m ? label(m) : null;
    },
    find: (who: string) => {
      const q = who.trim().toLowerCase();
      return members.find(
        (m) =>
          m.email.toLowerCase() === q ||
          label(m).toLowerCase() === q ||
          m.firstName.toLowerCase() === q,
      );
    },
    list: members.map(label),
  };
}

type TriggerRow = {
  id: string;
  flowId: string;
  flowName: string;
  flowPublished: boolean;
  enabled: boolean;
  position: number;
  config: TriggerConfig;
  channels: string[] | null;
  accounts: string[] | null;
};
async function allTriggers(api: ApiCall) {
  const r = await api('GET', '/api/triggers');
  return r.status === 200 ? (r.body as { triggers: TriggerRow[] }).triggers : null;
}

/** The Simulator's transcript and the pretend contact, as Claude reads it. */
function simulatorView(body: unknown, last = 20) {
  const s = body as {
    contact: {
      tags: string[];
      fields: Record<string, unknown>;
      followsUs: boolean;
      automationPausedAt: string | null;
    } | null;
    messages: { direction: string; status: string; error: string | null; content: unknown }[];
    runs: {
      flowName: string;
      test: boolean;
      status: string;
      waitKind: string | null;
      error: string | null;
    }[];
  };
  return {
    transcript: s.messages.slice(-last).map((m) => ({
      from: m.direction === 'in' ? 'you (as the contact)' : 'automation',
      says: render(m.content),
      ...(m.status === 'failed' || m.status === 'blocked' ? { notSent: m.error ?? m.status } : {}),
    })),
    contact: s.contact && {
      tags: s.contact.tags,
      fields: s.contact.fields,
      follows: s.contact.followsUs,
      botPaused: Boolean(s.contact.automationPausedAt),
    },
    runs: s.runs.slice(0, 5).map((r) => ({
      automation: r.flowName,
      version: r.test ? 'draft' : 'published',
      status: r.status,
      waitingFor: r.waitKind,
      error: r.error,
    })),
  };
}

// ---------------------------------------------------------------- tools

export const MCP_TOOLS: McpTool[] = [
  // ------------------------------------------------ overview
  tool({
    name: 'get_overview',
    title: 'Check the setup',
    description:
      '[READ] Who you are signed in as, the connected Instagram accounts and Facebook Pages (by the names triggers use) and whether they work, whether DMs are going out, and counts of automations, contacts and conversations. Start here.',
    input: z.object({}),
    annotations: READ,
    run: async (ctx) => {
      const r = await runTool(ctx.api, 'get_overview', {});
      if (!r.ok) return problem(r.content);
      const { list, label } = await accountNames(ctx.api);
      return ok({
        you: ctx.user,
        accounts: list.map((a) => ({ name: label(a), platform: a.channel })),
        ...(JSON.parse(r.content) as object),
      });
    },
  }),

  // ------------------------------------------------ automations
  shared(
    'list_flows',
    'List automations',
    '[READ] Every automation: id, name, whether it is published (publishedNumber), on, has unpublished changes, how many triggers, people in it now (activeRuns) and in total.',
    READ,
  ),
  shared(
    'get_flow',
    'Open an automation',
    '[READ] One automation: its draft steps (the graph), its triggers with ids, wiring problems, and which version is published. Read this before changing it.',
    READ,
  ),
  tool({
    name: 'get_flow_activity',
    title: 'See who went through an automation',
    description:
      '[READ] Who an automation answered recently and how it went: counts by outcome over a number of days (in it now, finished, failed, timed out, stopped) and how many tapped a link, then the latest runs with the person, outcome, error and whether they tapped a link. Simulator tests are left out.',
    input: z.object({
      flowId,
      days: z.number().int().min(1).max(365).default(30).describe('How far back the counts go'),
      limit: z.number().int().min(1).max(100).default(25).describe('How many recent runs to list'),
    }),
    annotations: READ,
    run: async (ctx, input) => {
      const flow = await ctx.api('GET', `/api/flows/${input.flowId}`);
      if (flow.status !== 200) return refused(flow);
      const since = new Date(Date.now() - input.days * 86_400_000);
      const [counts, recent] = await Promise.all([
        ctx.db.execute<{ status: string; n: number; tapped: number }>(sql`
          select r.status, count(*)::int as n,
            count(*) filter (where exists (select 1 from link_taps t where t.run_id = r.id))::int as tapped
          from runs r
          where r.workspace_id = ${ctx.workspaceId} and r.flow_id = ${input.flowId}
            and r.channel <> 'simulator' and r.started_at >= ${since}
            and ${seesContact(sql`r.contact_id`, ctx.accounts)}
          group by r.status`),
        ctx.db.execute<{
          contact_id: string;
          first_name: string | null;
          last_name: string | null;
          username: string | null;
          status: string;
          started_at: string;
          ended_at: string | null;
          error: string | null;
          tapped: boolean;
        }>(sql`
          select r.contact_id, c.first_name, c.last_name,
            (select ci.username from contact_identities ci
              where ci.contact_id = c.id and ci.username is not null limit 1) as username,
            r.status, r.started_at, r.ended_at, r.error,
            exists (select 1 from link_taps t where t.run_id = r.id) as tapped
          from runs r join contacts c on c.id = r.contact_id
          where r.workspace_id = ${ctx.workspaceId} and r.flow_id = ${input.flowId}
            and r.channel <> 'simulator' and ${seesContact(sql`r.contact_id`, ctx.accounts)}
          order by r.started_at desc limit ${input.limit}`),
      ]);
      const by = Object.fromEntries(counts.rows.map((r) => [r.status, r.n]));
      return ok({
        lastDays: input.days,
        counts: {
          started: counts.rows.reduce((n, r) => n + r.n, 0),
          inItNow: by.waiting ?? 0,
          finished: by.completed ?? 0,
          failed: by.failed ?? 0,
          timedOut: by.expired ?? 0,
          stopped: by.cancelled ?? 0,
          tappedALink: counts.rows.reduce((n, r) => n + r.tapped, 0),
        },
        recent: recent.rows.map((r) => ({
          contactId: r.contact_id,
          name: name({ firstName: r.first_name, lastName: r.last_name }),
          username: r.username,
          status: r.status,
          startedAt: new Date(r.started_at).toISOString(),
          endedAt: r.ended_at && new Date(r.ended_at).toISOString(),
          error: r.error,
          tappedLink: r.tapped,
        })),
      });
    },
  }),
  shared(
    'create_flow',
    'Create an automation',
    '[DRAFT] Creates a new automation from a graph (see get_automation_guide for the format), saved as an unpublished draft: nothing reaches anyone until publish_flow. Returns its id and any wiring problems. Add its triggers with add_trigger.',
    CHANGE,
  ),
  tool({
    name: 'copy_flow',
    title: 'Copy an automation',
    description:
      '[DRAFT] Copies an automation’s draft steps and its triggers into a new, unpublished automation, the quickest way to make "the same thing for another post or keyword". Returns the copy’s id and its triggers (with ids) to change with update_trigger before publish_flow. The original keeps answering meanwhile: the copy’s triggers only fire once it is published, and come after the original’s in order.',
    input: z.object({
      flowId: flowId.describe('The automation to copy'),
      name: z.string().trim().min(1).max(100).optional().describe('A name for the copy'),
    }),
    annotations: CHANGE,
    run: async (ctx, input) => {
      const made = await ctx.api('POST', `/api/flows/${input.flowId}/duplicate`, {});
      if (made.status >= 300) return refused(made);
      const copy = (made.body as { flow: { id: string; name: string } }).flow;
      if (input.name) {
        const renamed = await ctx.api('PATCH', `/api/flows/${copy.id}`, { name: input.name });
        if (renamed.status >= 300) return refused(renamed);
      }
      const detail = await ctx.api('GET', `/api/flows/${copy.id}`);
      const triggers =
        detail.status === 200
          ? (detail.body as { triggers: { id: string; config: TriggerConfig; enabled: boolean }[] })
              .triggers
          : [];
      return ok({
        flowId: copy.id,
        name: input.name ?? copy.name,
        published: false,
        triggers: triggers.map((t) => ({
          id: t.id,
          enabled: t.enabled,
          says: describeTrigger(t.config),
          config: t.config,
        })),
      });
    },
  }),
  shared(
    'update_flow',
    'Change an automation’s steps',
    '[DRAFT] Replaces an automation’s draft with a new graph (send the whole graph, keeping existing steps’ ids and positions; read it with get_flow first), and optionally renames it. People keep getting the published version until publish_flow.',
    CHANGE,
  ),
  tool({
    name: 'rename_flow',
    title: 'Rename an automation',
    description: '[LIVE] Renames an automation. Only the team sees the name.',
    input: z.object({ flowId, name: z.string().trim().min(1).max(100) }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      const r = await ctx.api('PATCH', `/api/flows/${input.flowId}`, { name: input.name });
      return r.status < 300 ? ok({ renamed: input.name }) : refused(r);
    },
  }),
  shared(
    'publish_flow',
    'Publish an automation',
    '[LIVE] Publishes an automation’s draft, so its triggers start answering real people with it (and switches it on). Refused while the draft has wiring errors. Publish only when the person asked or agreed.',
    { ...CHANGE, openWorldHint: true },
  ),
  tool({
    name: 'set_flow_on',
    title: 'Switch an automation on or off',
    description:
      '[LIVE] Switches a published automation off (it answers nothing, and people in the middle of it are stopped) or back on. Its steps and triggers stay as they are.',
    input: z.object({ flowId, on: z.boolean() }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      const r = await ctx.api('PATCH', `/api/flows/${input.flowId}`, { on: input.on });
      return r.status < 300 ? ok({ on: input.on }) : refused(r);
    },
  }),
  tool({
    name: 'archive_flow',
    title: 'Delete an automation',
    description:
      '[LIVE] [NO UNDO] Deletes an automation from the list: it stops answering and people in the middle of it are stopped. Its history stays in contacts’ timelines, but it can’t be brought back here. Say which automation and get a clear yes first.',
    input: z.object({ flowId }),
    annotations: REMOVE,
    run: async (ctx, input) => {
      const r = await ctx.api('DELETE', `/api/flows/${input.flowId}`);
      return r.status < 300 ? ok({ deleted: true }) : refused(r);
    },
  }),

  // ------------------------------------------------ triggers
  tool({
    name: 'list_triggers',
    title: 'List triggers',
    description:
      '[READ] Every trigger in every automation, in the order they are checked: what starts it (in words and as config), its automation, and whether it is live (automation published and on, trigger on). Filter by automation or by a keyword. Use it to find which automations listen for a word, or what watches a post.',
    input: z.object({
      flowId: flowId.optional().describe('Only this automation’s triggers'),
      keyword: z.string().max(100).optional().describe('Only triggers with this keyword'),
      postId: z.string().max(64).optional().describe('Only comment triggers on this post id'),
    }),
    annotations: READ,
    run: async (ctx, input) => {
      const rows = await allTriggers(ctx.api);
      if (!rows) return problem('Couldn’t read the triggers.');
      const { byId } = await accountNames(ctx.api);
      const word = input.keyword?.trim().toLowerCase();
      return ok(
        rows
          .filter((t) => !input.flowId || t.flowId === input.flowId)
          .filter(
            (t) =>
              !word ||
              ('keywords' in t.config && t.config.keywords.some((k) => k.toLowerCase() === word)),
          )
          .filter(
            (t) =>
              !input.postId ||
              (t.config.type === 'comment' && t.config.mediaIds.includes(input.postId)),
          )
          .map((t) => ({
            id: t.id,
            automation: t.flowName,
            flowId: t.flowId,
            live: t.flowPublished && t.enabled,
            enabled: t.enabled,
            says: describeTrigger(t.config),
            config: t.config,
            platforms: t.channels ?? 'every platform',
            accounts: t.accounts?.map((a) => byId.get(a) ?? a) ?? 'every account',
          })),
      );
    },
  }),
  shared(
    'add_trigger',
    'Add a trigger',
    '[LIVE when the automation is published] Adds what starts an automation: a comment word on a post, a DM keyword, a first message, a story reply, an entry link (config formats in get_automation_guide; real post ids from list_posts). On a published automation it starts answering right away.',
    CHANGE,
  ),
  tool({
    name: 'update_trigger',
    title: 'Change a trigger',
    description:
      '[LIVE when the automation is published] Changes a trigger: give only what changes (keywords, match, posts, public replies, story ids, ref, every-comment) and the rest stays. Can also move it to another automation or change its platforms. On a published automation the change applies right away. For accounts use set_trigger_accounts; to switch it on or off, set_trigger_enabled.',
    input: z.object({
      triggerId,
      keywords: z.array(z.string().max(100)).max(50).optional(),
      match: z.enum(['exact', 'contains', 'starts_with']).optional(),
      mediaIds: z
        .array(z.string().max(64))
        .max(50)
        .optional()
        .describe('Comment triggers: the posts it watches, from list_posts (empty: any post)'),
      publicReplies: z
        .array(z.string().max(300))
        .max(10)
        .optional()
        .describe('Comment triggers: replies posted under the comment, one picked at random'),
      everyComment: z.boolean().optional().describe('Comment triggers: answer every comment'),
      storyIds: z.array(z.string().max(64)).max(50).optional(),
      ref: z.string().max(64).optional().describe('Entry link triggers: the ref'),
      moveToFlowId: id('Move it to this automation').optional(),
      channels: z
        .array(z.enum(['instagram', 'facebook', 'webchat']))
        .min(1)
        .nullable()
        .optional()
        .describe('Which platforms it listens on; null for every platform'),
    }),
    annotations: CHANGE,
    run: async (ctx, input) => {
      const rows = await allTriggers(ctx.api);
      const current = rows?.find((t) => t.id === input.triggerId);
      if (!current) return problem('There’s no trigger with that id.');
      const { triggerId: _, moveToFlowId, channels, ...changes } = input;
      const given = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
      const config = triggerConfig.safeParse({ ...current.config, ...given });
      if (!config.success)
        return problem(
          `That doesn’t fit a ${current.config.type} trigger: ${config.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      const r = await ctx.api('PATCH', `/api/triggers/${input.triggerId}`, {
        config: config.data,
        ...(moveToFlowId ? { flowId: moveToFlowId } : {}),
        ...(channels !== undefined ? { channels } : {}),
      });
      if (r.status >= 300) return refused(r);
      const saved = (r.body as { trigger: TriggerRow }).trigger;
      return ok({ says: describeTrigger(saved.config), config: saved.config });
    },
  }),
  shared(
    'set_trigger_accounts',
    'Limit a trigger to accounts',
    '[LIVE when the automation is published] Limits a trigger to some of the connected accounts (by the names get_overview lists), or with an empty list lets it listen on every account.',
    { ...CHANGE, idempotentHint: true },
  ),
  shared(
    'set_trigger_enabled',
    'Switch a trigger on or off',
    '[LIVE when the automation is published] Switches one trigger on or off; the automation’s other triggers keep working.',
    { ...CHANGE, idempotentHint: true },
  ),
  tool({
    name: 'delete_trigger',
    title: 'Remove a trigger',
    description:
      '[LIVE] [NO UNDO] Removes a trigger from its automation (read it first with get_flow or list_triggers; to pause it instead, set_trigger_enabled).',
    input: z.object({ triggerId }),
    annotations: REMOVE,
    run: async (ctx, input) => {
      const r = await ctx.api('DELETE', `/api/triggers/${input.triggerId}`);
      return r.status < 300 ? ok({ removed: true }) : refused(r);
    },
  }),
  tool({
    name: 'which_automation',
    title: 'Check which automation answers',
    description:
      '[READ] Which live automation would answer a comment on a post, a DM, a story reply or an entry link, using the same matching as real messages (a trigger on that exact post wins over "any post" ones, then the trigger order). Also lists the other triggers that match the words, live or not, to spot clashes. Nothing is sent.',
    input: z.object({
      kind: z.enum(['comment', 'dm', 'story_reply', 'link']).default('comment'),
      text: z.string().max(2000).default('').describe('What they write (not needed for a link)'),
      postId: z.string().max(64).optional().describe('Comments: the post id, from list_posts'),
      postLink: z
        .string()
        .max(2000)
        .optional()
        .describe('Comments: or the post or reel link, to look the post up'),
      ref: z.string().max(64).optional().describe('Links: the ref in ig.me/m/<account>?ref=…'),
      account: z
        .string()
        .max(200)
        .optional()
        .describe('The account it happens on, by name; needed with several accounts'),
      platform: z.enum(['instagram', 'facebook', 'webchat']).default('instagram'),
      firstMessage: z
        .boolean()
        .default(false)
        .describe('DMs: this is the person’s first message ever'),
    }),
    annotations: READ,
    run: async (ctx, input) => {
      const rows = await allTriggers(ctx.api);
      if (!rows) return problem('Couldn’t read the triggers.');
      const { list, label, byId } = await accountNames(ctx.api);
      let postId = input.postId;
      let accountRef: string | undefined;
      if (input.postLink) {
        const r = await ctx.api(
          'GET',
          `/api/instagram/media/find?${new URLSearchParams({ link: input.postLink })}`,
        );
        if (r.status !== 200) return refused(r);
        const found = r.body as { post: { id: string }; account: { igUserId: string } };
        postId = found.post.id;
        accountRef = found.account.igUserId;
      }
      if (input.account) {
        const ids = await accountIds(ctx.api, [input.account]);
        if (typeof ids === 'string') return problem(ids);
        accountRef = ids?.[0];
      }
      const onPlatform = list.filter((a) => a.channel === input.platform);
      if (!accountRef && onPlatform.length === 1) accountRef = onPlatform[0]?.id;
      if (!accountRef && onPlatform.length > 1)
        return problem(
          `Say which account: ${onPlatform.map(label).join(', ')} (or give the post link).`,
        );

      const live = rows.filter((t) => t.flowPublished && t.enabled);
      const pick = (set: TriggerRow[]) =>
        input.kind === 'comment'
          ? matchCommentTrigger(set, {
              channel: input.platform,
              text: input.text,
              mediaId: postId,
              accountRef,
            })
          : matchTrigger(set, {
              channel: input.platform,
              accountRef,
              isNewContact: input.firstMessage,
              ...(input.kind === 'link'
                ? { ref: input.ref ?? '' }
                : input.kind === 'story_reply'
                  ? { text: input.text, story: { kind: 'reply' as const } }
                  : { text: input.text }),
            });
      const winner = pick(live);
      // The rest that would match if the ones before them weren't there.
      const others: TriggerRow[] = [];
      let left = rows.filter((t) => t.id !== winner?.id);
      for (let found = pick(left); found && others.length < 8; found = pick(left)) {
        others.push(found);
        left = left.filter((t) => t.id !== found?.id);
      }
      const show = (t: TriggerRow) => ({
        automation: t.flowName,
        flowId: t.flowId,
        triggerId: t.id,
        says: describeTrigger(t.config),
        live: t.flowPublished && t.enabled,
        ...(t.flowPublished ? {} : { why: 'its automation isn’t published or is off' }),
        ...(t.enabled ? {} : { why: 'the trigger is off' }),
        accounts: t.accounts?.map((a) => byId.get(a) ?? a) ?? 'every account',
      });
      return ok({
        answeredBy: winner ? show(winner) : null,
        ...(winner ? {} : { note: 'No live automation answers this.' }),
        alsoMatching: others.map(show),
        checkedFor: {
          postId: postId ?? null,
          account: accountRef ? (byId.get(accountRef) ?? accountRef) : null,
        },
      });
    },
  }),
  shared(
    'list_posts',
    'List posts',
    '[READ] Recent Instagram posts and reels (id, account, caption, kind, date, link), newest first, for comment triggers. Pass `link` with a pasted post or reel link to get that exact post, however old.',
    READ,
  ),
  shared(
    'find_earlier_comments',
    'Find earlier commenters',
    '[READ] For a live comment trigger: how many people commented before it was on (or while it was off) and haven’t been answered, within the 7 days Instagram allows a private reply.',
    READ,
  ),
  shared(
    'answer_earlier_comments',
    'Answer earlier commenters',
    '[SENDS MESSAGES] Sends a live comment trigger’s automation to the people find_earlier_comments found, as if they had just commented (private reply, plus any public reply), up to 150 a go. Say how many people and get a yes first.',
    SEND,
  ),
  shared(
    'check_file_link',
    'Check a file link',
    '[READ] Whether Instagram will send a link as a document (a direct PDF up to 25 MB) or as a button.',
    READ,
  ),
  tool({
    name: 'simulate',
    title: 'Test in the Simulator',
    description:
      '[TEST] The app’s Simulator: a pretend conversation where you are the contact, run by the real engine, so nothing goes to Instagram. Actions: "start" runs an automation from the top (its draft by default, or the published version); "comment" makes a comment (on postId) and "dm" sends a DM, both going through the live triggers like a real person; "tap" taps a button or quick reply by its label; "fast_forward" skips waiting delays and timeouts; "follows" sets whether the pretend contact follows; "reset" starts over as a brand-new contact. Returns the latest transcript, the pretend contact’s tags and fields, and the runs.',
    input: z.object({
      action: z.enum(['start', 'comment', 'dm', 'tap', 'fast_forward', 'follows', 'reset', 'look']),
      flowId: flowId.optional().describe('start: the automation'),
      version: z.enum(['draft', 'published']).default('draft').describe('start: which version'),
      text: z.string().max(2000).optional().describe('comment and dm: what you write'),
      postId: z.string().max(64).optional().describe('comment: the post id (from list_posts)'),
      label: z.string().max(100).optional().describe('tap: the button or quick reply’s label'),
      follows: z.boolean().optional().describe('follows: true or false'),
      fresh: z
        .boolean()
        .default(true)
        .describe('start: reset first, as a brand-new contact (default true)'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (ctx, input) => {
      const call = async (url: string, payload?: object) => {
        const r = await ctx.api(payload ? 'POST' : 'GET', `/api/simulator${url}`, payload);
        return r.status < 300 ? ok(simulatorView(r.body)) : refused(r);
      };
      switch (input.action) {
        case 'look':
          return call('');
        case 'reset':
          return call('/reset', {});
        case 'start': {
          if (!input.flowId) return problem('Say which automation (flowId) to start.');
          if (input.fresh) {
            const r = await ctx.api('POST', '/api/simulator/reset', {});
            if (r.status >= 300) return refused(r);
          }
          return call('/start', { flowId: input.flowId, version: input.version });
        }
        case 'comment':
          if (!input.text) return problem('Say what the comment says (text).');
          return call('/comment', { text: input.text, mediaId: input.postId });
        case 'dm':
          if (!input.text) return problem('Say what the DM says (text).');
          return call('/send', { text: input.text });
        case 'fast_forward':
          return call('/fast-forward', {});
        case 'follows':
          if (input.follows === undefined) return problem('Say follows: true or false.');
          return call('/follows', { follows: input.follows });
        case 'tap': {
          if (!input.label) return problem('Say which button or quick reply to tap (label).');
          const r = await ctx.api('GET', '/api/simulator');
          if (r.status !== 200) return refused(r);
          const messages = (
            r.body as {
              messages: {
                content: {
                  kind: string;
                  payloads?: Record<string, string>;
                  message?: {
                    buttons: { id: string; label: string }[];
                    quickReplies: { id: string; label: string }[];
                  };
                };
              }[];
            }
          ).messages;
          const wanted = input.label.trim().toLowerCase();
          for (const m of [...messages].reverse()) {
            if (m.content.kind !== 'out' || !m.content.message) continue;
            const choice = [...m.content.message.buttons, ...m.content.message.quickReplies].find(
              (b) => b.label.trim().toLowerCase() === wanted,
            );
            const payload = choice && m.content.payloads?.[choice.id];
            if (choice && payload) return call('/tap', { payload, label: choice.label });
          }
          return problem(
            `No message in the Simulator has a tappable “${input.label}”. Link buttons open a page instead; use the label exactly as shown.`,
          );
        }
      }
    },
  }),

  // ------------------------------------------------ contacts
  tool({
    name: 'find_contacts',
    title: 'Find contacts',
    description:
      '[READ] Searches contacts by name, email, phone or @username, and/or by tag or account; empty lists the most recently active. Returns the total and a page of them (use offset for more).',
    input: z.object({
      query: z.string().max(200).optional(),
      tag: z.string().max(50).optional().describe('Only contacts with this tag'),
      account: z.string().max(200).optional().describe('Only people talking to this account'),
      limit: z.number().int().min(1).max(200).default(25),
      offset: z.number().int().min(0).default(0),
    }),
    annotations: READ,
    run: async (ctx, input) => {
      const params = new URLSearchParams({
        limit: String(input.limit),
        offset: String(input.offset),
      });
      if (input.query) params.set('q', input.query);
      if (input.tag) params.set('tag', input.tag);
      if (input.account) {
        const ids = await accountIds(ctx.api, [input.account]);
        if (typeof ids === 'string') return problem(ids);
        if (ids) params.set('account', ids.join(','));
      }
      const r = await ctx.api('GET', `/api/contacts?${params}`);
      if (r.status !== 200) return refused(r);
      const b = r.body as { contacts: Record<string, unknown>[]; total: number };
      return ok({
        total: b.total,
        shown: `${input.offset + 1}–${input.offset + b.contacts.length}`,
        contacts: b.contacts.map((c) => ({
          id: c.id,
          name: name(c),
          username: c.username,
          email: c.email,
          phone: c.phone,
          tags: c.tags,
          platforms: c.channels,
          account: c.account,
          botPaused: Boolean(c.automationPausedAt),
          lastSeenAt: c.lastSeenAt,
        })),
      });
    },
  }),
  shared(
    'get_contact_history',
    'Open a contact',
    '[READ] Everything about one contact: profile, fields, tags, consent, their Instagram/Facebook identities (follows, follower count), recent events, the automations they went through (with errors), and the latest conversation, including what was refused and why. Use it for "why didn’t they get a reply?".',
    READ,
  ),
  tool({
    name: 'update_contact',
    title: 'Edit a contact',
    description:
      '[LIVE] Changes a contact’s name, email, phone, custom fields (by key, null clears one) or email/SMS consent. Automations see the change right away.',
    input: z.object({
      contactId,
      firstName: z.string().max(200).nullable().optional(),
      lastName: z.string().max(200).nullable().optional(),
      email: z.string().max(254).nullable().optional(),
      phone: z.string().max(200).nullable().optional(),
      fields: z
        .record(z.string(), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]))
        .optional()
        .describe('Custom fields by key, like {"interest":"yw"}'),
      emailConsent: z.boolean().optional(),
      smsConsent: z.boolean().optional(),
    }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      const { contactId: cid, emailConsent, smsConsent, ...profile } = input;
      const changed: string[] = [];
      if (Object.values(profile).some((v) => v !== undefined)) {
        const r = await ctx.api('PATCH', `/api/contacts/${cid}`, profile);
        if (r.status >= 300) return refused(r);
        changed.push(
          ...Object.keys(profile).filter((k) => profile[k as keyof typeof profile] !== undefined),
        );
      }
      for (const [channel, granted] of [
        ['email', emailConsent],
        ['sms', smsConsent],
      ] as const) {
        if (granted === undefined) continue;
        const r = await ctx.api('POST', `/api/contacts/${cid}/consent`, { channel, granted });
        if (r.status >= 300) return refused(r);
        changed.push(`${channel} consent`);
      }
      return changed.length ? ok({ changed }) : problem('Nothing to change was given.');
    },
  }),
  tool({
    name: 'tag_contacts',
    title: 'Tag contacts',
    description:
      '[LIVE] Adds and/or removes tags on one or many contacts (up to 200 at once). New tag names are created as needed. Automations that check tags see it right away.',
    input: z.object({
      contactIds: z.array(z.uuid()).min(1).max(200),
      add: z.array(z.string().max(50)).max(20).default([]),
      remove: z.array(z.string().max(50)).max(20).default([]),
    }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      if (!input.add.length && !input.remove.length) return problem('Give tags to add or remove.');
      const problems: string[] = [];
      let done = 0;
      for (const cid of input.contactIds) {
        let fine = true;
        for (const tag of input.add) {
          const r = await ctx.api('POST', `/api/contacts/${cid}/tags`, { tag });
          if (r.status >= 300) {
            fine = false;
            problems.push(`${cid} +${tag}: ${failed(r)}`);
          }
        }
        for (const tag of input.remove) {
          const r = await ctx.api('DELETE', `/api/contacts/${cid}/tags/${enc(tag)}`);
          if (r.status >= 300) {
            fine = false;
            problems.push(`${cid} −${tag}: ${failed(r)}`);
          }
        }
        if (fine) done++;
      }
      return { text: JSON.stringify({ contactsDone: done, problems }), isError: done === 0 };
    },
  }),
  tool({
    name: 'set_contact_bot',
    title: 'Pause or resume the bot for someone',
    description:
      '[LIVE] Pauses automations for one person (like a hand-off: they get no automated messages, and any automation they are in stops, until resumed) or resumes them.',
    input: z.object({ contactId, paused: z.boolean() }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      const r = await ctx.api(
        'POST',
        `/api/contacts/${input.contactId}/${input.paused ? 'pause' : 'resume'}-automation`,
        {},
      );
      return r.status < 300 ? ok({ botPaused: input.paused }) : refused(r);
    },
  }),
  tool({
    name: 'delete_contact',
    title: 'Delete a contact',
    description:
      '[NO UNDO] Permanently deletes a contact and everything about them: messages, history, fields, tags. Only for a clear request (like a data deletion request): say who and get a clear yes first.',
    input: z.object({ contactId }),
    annotations: REMOVE,
    run: async (ctx, input) => {
      const r = await ctx.api('DELETE', `/api/contacts/${input.contactId}`);
      return r.status < 300 ? ok({ deleted: true }) : refused(r);
    },
  }),
  tool({
    name: 'list_tags_and_fields',
    title: 'List tags and fields',
    description:
      '[READ] Every tag with how many contacts have it, and every contact field (built-in and custom, with keys for {{variables}} and conditions).',
    input: z.object({}),
    annotations: READ,
    run: async (ctx) => {
      const [tags, fields] = await Promise.all([
        ctx.api('GET', '/api/tags'),
        ctx.api('GET', '/api/fields'),
      ]);
      if (tags.status !== 200) return refused(tags);
      if (fields.status !== 200) return refused(fields);
      const f = fields.body as {
        system: { key: string; label: string }[];
        fields: { key: string; label: string; type: string }[];
      };
      return ok({
        tags: (tags.body as { tags: { name: string; contacts: number }[] }).tags.map((t) => ({
          name: t.name,
          contacts: t.contacts,
        })),
        fields: [
          ...f.system.map((x) => ({ key: x.key, label: x.label, builtIn: true })),
          ...f.fields.map((x) => ({ key: x.key, label: x.label, type: x.type })),
        ],
      });
    },
  }),

  // ------------------------------------------------ inbox
  tool({
    name: 'list_conversations',
    title: 'List Inbox conversations',
    description:
      '[READ] The Inbox: conversations newest first, with the counts per view. Views: open (default), unread, mine (assigned to you), bot (the bot is handling them), attention (bot paused, waiting for a person), snoozed, closed, all. Narrow by search text, tag or account.',
    input: z.object({
      view: z
        .enum(['open', 'unread', 'mine', 'bot', 'attention', 'snoozed', 'closed', 'all'])
        .default('open'),
      query: z.string().max(200).optional().describe('Name, @username or email'),
      tag: z.string().max(50).optional(),
      account: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(200).default(30),
    }),
    annotations: READ,
    run: async (ctx, input) => {
      const params = new URLSearchParams({ view: input.view, limit: String(input.limit) });
      if (input.query) params.set('q', input.query);
      if (input.tag) {
        const tag = await tagIdOf(ctx.api, input.tag);
        if (typeof tag === 'string') return problem(tag);
        params.set('tag', tag.id);
      }
      if (input.account) {
        const ids = await accountIds(ctx.api, [input.account]);
        if (typeof ids === 'string') return problem(ids);
        if (ids) params.set('account', ids.join(','));
      }
      const [r, people] = await Promise.all([
        ctx.api('GET', `/api/inbox?${params}`),
        team(ctx.api),
      ]);
      if (r.status !== 200) return refused(r);
      const b = r.body as { conversations: Record<string, unknown>[]; counts: unknown };
      return ok({
        counts: b.counts,
        conversations: b.conversations.map((c) => {
          const last = c.last as { direction: string; text: string; byPerson: boolean; at: string };
          return {
            contactId: c.contactId,
            name: name(c),
            username: c.username,
            platform: c.channel,
            account: c.account,
            status: c.status,
            assignedTo: people.nameOf(c.assignedUserId),
            unread: c.unread,
            snoozedUntil: c.snoozedUntil,
            botPaused: Boolean(c.automationPausedAt),
            tags: c.tags,
            last: {
              from: last.direction === 'in' ? 'them' : last.byPerson ? 'a person' : 'automation',
              text: last.text,
              at: last.at,
            },
            tappedLink: c.tappedLink,
          };
        }),
      });
    },
  }),
  tool({
    name: 'get_conversation',
    title: 'Read a conversation',
    description:
      '[READ] One Inbox conversation: the messages (who sent each: them, the automation, or a teammate; what didn’t go out and why), the team’s internal notes, its status, who it’s assigned to, snooze, whether the bot is paused, and whether a reply can be sent now (Instagram allows replies only within 24 hours of their last DM).',
    input: z.object({
      contactId,
      limit: z.number().int().min(1).max(200).default(40).describe('How many recent messages'),
    }),
    annotations: READ,
    run: async (ctx, input) => {
      const r = await ctx.api('GET', `/api/inbox/${input.contactId}`);
      if (r.status !== 200) return refused(r);
      const b = r.body as {
        contact: Record<string, unknown>;
        identities: {
          channel: string;
          username: string | null;
          followsUs: boolean | null;
          account: string | null;
        }[];
        replyWindowEndsAt: string | null;
        alwaysOpen: boolean;
        messages: {
          at: string;
          by: string;
          status: string;
          error: string | null;
          content: unknown;
        }[];
        notes: { text: string; by: string; at: string }[];
        team: { id: string; name: string }[];
      };
      const ends = b.replyWindowEndsAt ? new Date(b.replyWindowEndsAt) : null;
      const c = b.contact;
      return ok({
        contact: {
          id: c.id,
          name: name(c),
          email: c.email,
          tags: c.tags,
          fields: c.fields,
          identities: b.identities,
        },
        status: c.status,
        assignedTo: b.team.find((t) => t.id === c.assignedUserId)?.name ?? null,
        snoozedUntil: c.snoozedUntil,
        botPaused: Boolean(c.automationPausedAt),
        botResumesAt: c.automationResumeAt,
        canReplyNow: b.alwaysOpen || Boolean(ends && ends > new Date()),
        replyWindowEndsAt: b.alwaysOpen ? 'never (web chat)' : (ends?.toISOString() ?? null),
        messages: b.messages.slice(-input.limit).map((m) => ({
          at: m.at,
          from: m.by,
          says: render(m.content),
          ...(m.status === 'failed' || m.status === 'blocked'
            ? { notSent: m.error ?? m.status }
            : m.status === 'queued'
              ? { status: 'waiting to send' }
              : {}),
        })),
        notes: b.notes,
      });
    },
  }),
  tool({
    name: 'send_reply',
    title: 'Send a reply',
    description:
      '[SENDS MESSAGES] Sends a DM to the contact as the business, from the Inbox (Instagram: only within 24 hours of their last DM; get_conversation says). Like replying from the Instagram app, it pauses automations for them for 12 hours. Show the exact words and get a yes first, unless the person dictated them.',
    input: z.object({ contactId, text: z.string().trim().min(1).max(1000) }),
    annotations: SEND,
    run: async (ctx, input) => {
      const r = await ctx.api('POST', `/api/inbox/${input.contactId}/reply`, { text: input.text });
      if (r.status >= 300) return refused(r);
      const m = (r.body as { message: { status?: string; error?: string | null } }).message;
      return m.status === 'sent'
        ? ok({ sent: true })
        : problem(`It didn’t go out (${m.status ?? 'unknown'}): ${m.error ?? 'no reason given'}`);
    },
  }),
  tool({
    name: 'add_note',
    title: 'Add an internal note',
    description:
      '[LIVE] Adds an internal note to a conversation: the team sees it in the Inbox, the contact never does.',
    input: z.object({ contactId, text: z.string().trim().min(1).max(2000) }),
    annotations: CHANGE,
    run: async (ctx, input) => {
      const r = await ctx.api('POST', `/api/inbox/${input.contactId}/note`, { text: input.text });
      return r.status < 300 ? ok({ noted: true }) : refused(r);
    },
  }),
  tool({
    name: 'set_conversation_status',
    title: 'Close or reopen a conversation',
    description: '[LIVE] Closes a conversation (done) or reopens it.',
    input: z.object({ contactId, status: z.enum(['open', 'closed']) }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      const r = await ctx.api('POST', `/api/inbox/${input.contactId}/status`, {
        status: input.status,
      });
      return r.status < 300 ? ok({ status: input.status }) : refused(r);
    },
  }),
  tool({
    name: 'snooze_conversation',
    title: 'Snooze a conversation',
    description:
      '[LIVE] Hides a conversation from the open list until a time (it comes back then, or sooner if they write), or with until null ends the snooze. Give the time with its UTC offset, in the workspace’s time zone unless told otherwise.',
    input: z.object({
      contactId,
      until: z.iso
        .datetime({ offset: true })
        .nullable()
        .describe('Like 2026-12-08T09:00:00-07:00, or null to un-snooze'),
    }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      const r = await ctx.api('POST', `/api/inbox/${input.contactId}/snooze`, {
        until: input.until,
      });
      return r.status < 300 ? ok(r.body) : refused(r);
    },
  }),
  tool({
    name: 'assign_conversation',
    title: 'Assign a conversation',
    description:
      '[LIVE] Assigns a conversation to a teammate (by name or email; "me" for yourself), or with null unassigns it.',
    input: z.object({ contactId, to: z.string().max(200).nullable() }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      let userId: string | null = null;
      if (input.to !== null) {
        if (input.to.trim().toLowerCase() === 'me') userId = ctx.user.id;
        else {
          const people = await team(ctx.api);
          const found = people.find(input.to);
          if (!found)
            return problem(`No teammate called ${input.to}. The team: ${people.list.join(', ')}.`);
          userId = found.userId;
        }
      }
      const r = await ctx.api('POST', `/api/inbox/${input.contactId}/assign`, { userId });
      return r.status < 300 ? ok({ assignedTo: input.to }) : refused(r);
    },
  }),
  tool({
    name: 'mark_read',
    title: 'Mark a conversation read',
    description: '[LIVE] Marks a conversation read for you (others’ unread counts are their own).',
    input: z.object({ contactId }),
    annotations: { ...CHANGE, idempotentHint: true },
    run: async (ctx, input) => {
      const r = await ctx.api('POST', `/api/inbox/${input.contactId}/read`, {});
      return r.status < 300 ? ok({ read: true }) : refused(r);
    },
  }),
  tool({
    name: 'list_saved_replies',
    title: 'List saved replies',
    description:
      '[READ] The team’s saved replies for the Inbox ({{variables}} like {{first_name | there}} are filled in from the contact when used in the app; fill them in yourself before send_reply).',
    input: z.object({}),
    annotations: READ,
    run: async (ctx) => {
      const r = await ctx.api('GET', '/api/saved-replies');
      return r.status === 200 ? ok(r.body) : refused(r);
    },
  }),
  tool({
    name: 'save_reply',
    title: 'Save a reply',
    description:
      '[LIVE] Adds a saved reply for the team’s Inbox, or with replyId changes one. {{first_name | there}} and other field keys work as variables.',
    input: z.object({
      replyId: id('A saved reply to change (from list_saved_replies)').optional(),
      title: z.string().trim().min(1).max(60),
      text: z.string().trim().min(1).max(1000),
    }),
    annotations: CHANGE,
    run: async (ctx, input) => {
      const body = { title: input.title, text: input.text };
      const r = input.replyId
        ? await ctx.api('PUT', `/api/saved-replies/${input.replyId}`, body)
        : await ctx.api('POST', '/api/saved-replies', body);
      return r.status < 300 ? ok(r.body) : refused(r);
    },
  }),
];
