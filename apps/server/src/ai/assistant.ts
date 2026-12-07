import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client';
import { type AssistantPending, aiActions, assistantThreads } from '../db/schema';
import {
  aiErrorText,
  chatStep,
  recordUsage,
  type StoredBlock,
  type StoredMessage,
  type Tool,
  workspaceAi,
} from './client';
import { SYSTEM_PROMPT } from './prompt';

// The in-app assistant: a tool loop over the app's own API, on whichever AI provider the
// workspace chose. Reading tools run right away; changing tools wait for the person to approve
// them, and questions wait for their answer (the loop stops, the thread is saved, and it carries
// on from there). The conversation is append-only, as the APIs require.

type ToolUse = StoredBlock & { type: 'tool_use'; id: string; name: string; input: unknown };
type ToolResult = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
const isToolUse = (b: StoredBlock): b is ToolUse =>
  b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string';

/** Calls this install's own API as the signed-in person (their permissions apply). */
export type ApiCall = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
) => Promise<{ status: number; body: unknown }>;

export type AssistantDeps = {
  db: Db;
  appSecret: string;
  api: ApiCall;
  workspaceId: string;
  userId: string;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

const MAX_STEPS = 12;
const anyObject = { type: 'object' as const, properties: {} };
const graphSchema = {
  type: 'object',
  description: 'The whole flow: {"nodes":[...],"edges":[...]} in the format from the instructions.',
  properties: {
    nodes: { type: 'array', items: { type: 'object' } },
    edges: { type: 'array', items: { type: 'object' } },
  },
  required: ['nodes', 'edges'],
};
const id = (description: string) => ({ type: 'string', description });
const ACCOUNTS_PARAM = {
  type: 'array',
  items: { type: 'string' },
  description:
    'Which connected accounts it listens on, by @username (Instagram) or Page name (Facebook), as get_overview lists them. Leave it out (or empty) for every account.',
};

export const TOOLS: Tool[] = [
  {
    name: 'get_overview',
    description:
      'What is set up: connected Instagram accounts and their problems, webhooks, whether DMs are going out, the last event from Instagram, and counts of flows, contacts and conversations.',
    input_schema: anyObject,
  },
  {
    name: 'list_flows',
    description:
      'All flows: id, name, whether published (and unpublished changes), trigger and run counts.',
    input_schema: anyObject,
  },
  {
    name: 'get_flow',
    description:
      "One flow's draft graph, its triggers (with ids), its wiring problems, and its published version.",
    input_schema: {
      type: 'object',
      properties: { flowId: id('The flow id') },
      required: ['flowId'],
    },
  },
  {
    name: 'list_posts',
    description:
      'Recent Instagram posts (id, account, caption, kind, date, link), newest first, for comment triggers on specific posts. Every connected account unless `account` names one. When the person pastes a post or reel link, pass it as `link` to get that exact post, however old, on whichever account it is.',
    input_schema: {
      type: 'object',
      properties: {
        account: {
          type: 'string',
          description: 'Optional: just this account’s posts, by @username',
        },
        link: {
          type: 'string',
          description:
            'Optional: a post or reel link the person pasted (instagram.com/p/… or /reel/…)',
        },
      },
    },
  },
  {
    name: 'find_earlier_comments',
    description:
      'For a live comment trigger: how many people commented before it was on (or while it was off) and have not been answered, within the 7 days Instagram allows a private reply. Read only.',
    input_schema: {
      type: 'object',
      properties: { triggerId: id('The comment trigger id (from get_flow)') },
      required: ['triggerId'],
    },
  },
  {
    name: 'find_contacts',
    description:
      'Search contacts by name, email, phone or @username. Empty query lists recent ones.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  {
    name: 'get_contact_history',
    description:
      "A contact's recent conversation (what they sent, what was sent or refused and why), their flow runs and errors, tags, fields and whether the bot is paused for them.",
    input_schema: {
      type: 'object',
      properties: { contactId: id('The contact id') },
      required: ['contactId'],
    },
  },
  {
    name: 'get_setup_guide',
    description:
      'The step-by-step guide for connecting Instagram (Meta app, login, webhooks, permissions).',
    input_schema: anyObject,
  },
  {
    name: 'check_file_link',
    description:
      'Whether Instagram will send a link as a document (a direct PDF up to 25 MB) or as a button.',
    input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'open_page',
    description:
      'Shows a page of the app beside this chat, so the person sees what you mean or what you just built. Paths: / (Today), /automations, /automations/<flowId> (the builder), /contacts, /contacts/<contactId>, /inbox, /inbox/<contactId>, /channels, /channels/instagram (Instagram setup), /channels/facebook (Facebook Pages), /simulator, /settings, /settings/<section> (general, team, notifications, replies for saved replies, ai, data for fields and tags).',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'ask_user',
    description:
      'Asks the person one question and waits for the answer, shown as a card they fill in or a choice they tap. Use it to gather what you need one thing at a time; ask it on its own, not alongside other tools.',
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One short question.' },
        help: {
          type: 'string',
          description: 'One or two sentences: why you need it, an example, or where to find it.',
        },
        kind: {
          type: 'string',
          enum: ['text', 'long_text', 'url', 'email', 'number', 'choice'],
          description: 'The input to show. Defaults to text.',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'For choice: 2 to 6 short options. They can also type their own answer.',
        },
        placeholder: { type: 'string', description: 'An example answer for the empty field.' },
        overview: {
          type: 'array',
          items: { type: 'string' },
          description:
            'On the first question of a bigger job: your plan as 3 to 5 short steps (a few words each), shown above the question with their progress. Send it again only if the plan changes.',
        },
        step: { type: 'integer', description: 'Which step of your plan this is, from 1.' },
        steps: { type: 'integer', description: 'How many steps your plan has.' },
      },
      required: ['question'],
    },
  },
  {
    name: 'create_flow',
    description:
      'Proposes a new flow (saved as a draft, not published). The person approves it first. Returns the new flow id and any wiring problems.',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string' }, graph: graphSchema },
      required: ['name', 'graph'],
    },
  },
  {
    name: 'update_flow',
    description:
      "Proposes replacing a flow's draft with a new graph (and optionally renaming it). Send the whole graph; keep existing steps' positions. The person approves it first.",
    input_schema: {
      type: 'object',
      properties: { flowId: id('The flow id'), name: { type: 'string' }, graph: graphSchema },
      required: ['flowId', 'graph'],
    },
  },
  {
    name: 'add_trigger',
    description: 'Proposes adding a trigger to a flow. The person approves it first.',
    input_schema: {
      type: 'object',
      properties: {
        flowId: id('The flow id'),
        config: { type: 'object', description: 'The trigger, as in the instructions.' },
        channels: {
          type: 'array',
          items: { type: 'string', enum: ['instagram', 'facebook', 'webchat'] },
          description: 'Which platforms it listens on. Leave it out for every platform.',
        },
        accounts: ACCOUNTS_PARAM,
      },
      required: ['flowId', 'config'],
    },
  },
  {
    name: 'set_trigger_accounts',
    description:
      'Proposes limiting an existing trigger to some of the connected accounts, or (with an empty list) letting it listen on every account. The person approves it first.',
    input_schema: {
      type: 'object',
      properties: { triggerId: id('The trigger id'), accounts: ACCOUNTS_PARAM },
      required: ['triggerId', 'accounts'],
    },
  },
  {
    name: 'set_trigger_enabled',
    description: 'Proposes turning a trigger on or off. The person approves it first.',
    input_schema: {
      type: 'object',
      properties: { triggerId: id('The trigger id'), enabled: { type: 'boolean' } },
      required: ['triggerId', 'enabled'],
    },
  },
  {
    name: 'answer_earlier_comments',
    description:
      'Proposes sending a live comment trigger’s automation to the people find_earlier_comments found, as if they had just commented (private reply, plus any public reply). Up to 150 people a go. The person approves it first.',
    input_schema: {
      type: 'object',
      properties: {
        flowId: id('The automation the trigger belongs to'),
        triggerId: id('The comment trigger id'),
      },
      required: ['flowId', 'triggerId'],
    },
  },
  {
    name: 'publish_flow',
    description:
      'Proposes publishing a flow, so its triggers start answering real people. The person approves it first.',
    input_schema: {
      type: 'object',
      properties: { flowId: id('The flow id') },
      required: ['flowId'],
    },
  },
];

export const CHANGING_TOOLS = new Set([
  'create_flow',
  'update_flow',
  'add_trigger',
  'set_trigger_accounts',
  'set_trigger_enabled',
  'answer_earlier_comments',
  'publish_flow',
]);
/** Waits for the person's answer. */
export const ASK_TOOL = 'ask_user';
const waitsForPerson = (name: string) => CHANGING_TOOLS.has(name) || name === ASK_TOOL;

/** Pages the assistant may open. */
export const PAGE_PATH =
  /^\/((automations|flows)(\/[\w-]{1,64})?|contacts(\/[\w-]{1,64})?|inbox(\/[\w-]{1,64})?|channels(\/(instagram|facebook))?|simulator|settings(\/(general|team|notifications|replies|ai|data))?)?$/;

// ---------------------------------------------------------------- tool inputs

const inputs = {
  get_flow: z.object({ flowId: z.string().min(1) }),
  find_contacts: z.object({ query: z.string().max(200) }),
  list_posts: z.object({
    account: z.string().max(100).optional(),
    link: z.string().max(2000).optional(),
  }),
  find_earlier_comments: z.object({ triggerId: z.string().min(1) }),
  answer_earlier_comments: z.object({ flowId: z.string().min(1), triggerId: z.string().min(1) }),
  get_contact_history: z.object({ contactId: z.string().min(1) }),
  check_file_link: z.object({ url: z.string().min(1).max(2000) }),
  open_page: z.object({ path: z.string().regex(PAGE_PATH) }),
  create_flow: z.object({
    name: z.string().trim().min(1).max(100),
    graph: z.object({ nodes: z.array(z.unknown()), edges: z.array(z.unknown()) }),
  }),
  update_flow: z.object({
    flowId: z.string().min(1),
    name: z.string().trim().min(1).max(100).optional(),
    graph: z.object({ nodes: z.array(z.unknown()), edges: z.array(z.unknown()) }),
  }),
  add_trigger: z.object({
    flowId: z.string().min(1),
    config: z.record(z.string(), z.unknown()),
    channels: z
      .array(z.enum(['instagram', 'facebook', 'webchat']))
      .min(1)
      .optional(),
    accounts: z.array(z.string().max(200)).max(10).optional(),
  }),
  set_trigger_enabled: z.object({ triggerId: z.string().min(1), enabled: z.boolean() }),
  set_trigger_accounts: z.object({
    triggerId: z.string().min(1),
    accounts: z.array(z.string().max(200)).max(10),
  }),
  publish_flow: z.object({ flowId: z.string().min(1) }),
};

type Node = { id?: unknown; type?: unknown; data?: Record<string, unknown>; position?: unknown };
type Edge = { id?: unknown; source?: unknown; sourceHandle?: unknown; target?: unknown };

/**
 * Fills in what the assistant may leave out: edge ids, and positions for new steps (laid out
 * left to right by distance from the start; existing steps keep theirs).
 */
export function layOut(graph: { nodes: unknown[]; edges: unknown[] }) {
  const nodes = graph.nodes.map((n) => ({ ...(n as Node) }));
  const edges = graph.edges.map((e, i) => {
    const edge = e as Edge;
    return {
      ...edge,
      id:
        edge.id ??
        `${String(edge.source)}-${String(edge.sourceHandle)}-${String(edge.target)}-${i}`,
    };
  });
  const depth = new Map<unknown, number>();
  const start = nodes.find((n) => n.type === 'start');
  const queue: unknown[] = start ? [start.id] : [];
  if (start) depth.set(start.id, 0);
  while (queue.length > 0) {
    const current = queue.shift();
    for (const e of edges)
      if (e.source === current && !depth.has(e.target)) {
        depth.set(e.target, (depth.get(current) ?? 0) + 1);
        queue.push(e.target);
      }
  }
  const rows = new Map<number, number>();
  const placed = (p: unknown) =>
    typeof p === 'object' && p !== null && 'x' in p && 'y' in p ? p : undefined;
  for (const n of nodes) {
    if (placed(n.position)) continue;
    const d = depth.get(n.id) ?? Math.max(0, ...depth.values()) + 1;
    const row = rows.get(d) ?? 0;
    rows.set(d, row + 1);
    n.position = { x: d * 320, y: row * 220 };
  }
  return { nodes, edges };
}

const short = (s: unknown, n = 80) => {
  const text = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};

/** One line per step, for the approval card. */
export function describeGraph(graph: { nodes: unknown[]; edges: unknown[] }): string[] {
  return graph.nodes.map((raw) => {
    const n = raw as Node;
    const d = n.data ?? {};
    switch (n.type) {
      case 'start':
        return 'Start';
      case 'message': {
        const parts = (d.parts as { type: string; text?: string; name?: string }[]) ?? [];
        const text = parts.map((p) =>
          p.type === 'text' ? p.text : p.type === 'file' ? `📄 ${p.name}` : '🖼 image',
        );
        const choices = [
          ...((d.buttons as { label: string }[]) ?? []).map((b) => `[${b.label}]`),
          ...((d.quickReplies as { label: string }[]) ?? []).map((q) => `(${q.label})`),
        ];
        return `Message: ${short(text.join(' · '))}${choices.length ? ` ${choices.join(' ')}` : ''}`;
      }
      case 'ask':
        return `Ask (${String(d.inputType)}): ${short(d.question)}`;
      case 'condition':
        return `Check: ${((d.cases as unknown[]) ?? []).length} case(s), else`;
      case 'action':
        return `Do: ${(
          (d.actions as { type: string; tag?: string; key?: string; message?: string }[]) ?? []
        )
          .map(
            (a) =>
              `${a.type.replace('_', ' ')}${a.tag ? ` “${a.tag}”` : a.key ? ` ${a.key}` : a.message ? ` “${short(a.message, 40)}”` : ''}`,
          )
          .join(', ')}`;
      case 'delay':
        return d.mode === 'duration'
          ? `Wait ${String(d.amount)} ${String(d.unit)}`
          : `Wait until ${String(d.time)}`;
      case 'split':
        return `Split: ${((d.branches as { label: string; weight: number }[]) ?? []).map((b) => `${b.label} ${b.weight}%`).join(' / ')}`;
      case 'goto_flow':
        return 'Go to another automation';
      case 'handoff':
        return `Hand off to a person${d.note ? `: ${short(d.note, 50)}` : ''}`;
      case 'ai':
        return `AI conversation: ${short(d.goal, 70)}`;
      case 'ai_route':
        return `AI sort: ${((d.intents as { label: string }[]) ?? []).map((i) => i.label).join(' / ')}, or none of these`;
      default:
        return String(n.type);
    }
  });
}

/** A trigger config in words, for the approval card. */
export function describeTrigger(c: Record<string, unknown>): string {
  const words = (c.keywords as string[] | undefined)?.length
    ? `“${(c.keywords as string[]).join('”, “')}”`
    : 'any message';
  switch (c.type) {
    case 'comment': {
      const posts = (c.mediaIds as string[] | undefined)?.length ?? 0;
      return `When someone comments ${words === 'any message' ? 'anything' : words} on ${posts ? `${posts} post${posts === 1 ? '' : 's'}` : 'any post, on every connected account'}`;
    }
    case 'keyword':
      return `When someone DMs ${words}`;
    case 'welcome':
      return 'When a new contact messages for the first time';
    case 'default_reply':
      return 'When a DM matches nothing else';
    case 'ref':
      return `When someone opens a link with ref=${String(c.ref)}`;
    case 'story_reply': {
      const stories = (c.storyIds as string[] | undefined)?.length ?? 0;
      return `When someone replies ${words === 'any message' ? 'anything' : words} to ${stories ? `${stories} stor${stories === 1 ? 'y' : 'ies'}` : 'any story'}`;
    }
    case 'story_mention':
      return 'When someone mentions you in their story';
    default:
      return String(c.type);
  }
}

// ---------------------------------------------------------------- running tools

export const failed = (r: { status: number; body: unknown }) => {
  const b = r.body as { error?: string; issues?: { path: unknown[]; message: string }[] } | null;
  const issues = b?.issues?.slice(0, 8).map((i) => `${i.path.join('.')}: ${i.message}`);
  return `The app refused this (${r.status}): ${b?.error ?? 'error'}${issues?.length ? `\n${issues.join('\n')}` : ''}`;
};

/** The connected accounts, named as the person knows them: @username, or the Page's name. */
export async function accountNames(api: ApiCall) {
  const r = await api('GET', '/api/accounts');
  const list =
    r.status === 200
      ? (r.body as { accounts: { id: string; channel: string; name: string }[] }).accounts
      : [];
  const label = (a: { channel: string; name: string }) =>
    a.channel === 'instagram' ? `@${a.name}` : `${a.name} (Facebook Page)`;
  return { list, label, byId: new Map(list.map((a) => [a.id, label(a)])) };
}

/** Account names (as get_overview gives them) to the ids triggers use; a string: what's wrong. */
export async function accountIds(api: ApiCall, names: string[] | undefined) {
  if (!names?.length) return null;
  const { list, label } = await accountNames(api);
  const plain = (s: string) =>
    s
      .trim()
      .replace(/^@/, '')
      .replace(/\s*\(facebook page\)$/i, '')
      .toLowerCase();
  const ids: string[] = [];
  for (const name of names) {
    const found = list.find((a) => plain(a.name) === plain(name));
    if (!found)
      return `There's no connected account called ${name}. The accounts are: ${list.map(label).join(', ')}.`;
    ids.push(found.id);
  }
  return ids;
}

/** Runs one tool through the API. Returns the text for Claude and a one-line summary for the log. */
export async function runTool(
  api: ApiCall,
  name: string,
  raw: unknown,
): Promise<{ content: string; ok: boolean; summary: string }> {
  const ok = (data: unknown, summary: string) => ({
    content: JSON.stringify(data),
    ok: true,
    summary,
  });
  const err = (content: string) => ({
    content,
    ok: false,
    summary: content.split('\n')[0] ?? content,
  });
  const parse = <T>(schema: z.ZodType<T>) => {
    const p = schema.safeParse(raw ?? {});
    return p.success ? p.data : undefined;
  };
  const badInput = err(
    'The tool input was missing something or malformed. Check the fields and try again.',
  );

  switch (name) {
    case 'get_overview': {
      const [overview, ig, inbox] = await Promise.all([
        api('GET', '/api/overview'),
        api('GET', '/api/instagram/settings'),
        api('GET', '/api/inbox?view=all&limit=1'),
      ]);
      const s = ig.body as Record<string, unknown> & { accounts?: Record<string, unknown>[] };
      return ok(
        {
          counts: overview.body,
          conversations: (inbox.body as { counts?: unknown }).counts,
          instagram: {
            login: s.loginMode ?? 'not set up',
            metaAppSecretSaved: s.hasFacebookAppSecret,
            webhooksVerifiedAt: s.webhookVerifiedAt,
            lastEventFromInstagramAt: s.lastWebhookAt,
            lastDmAcceptedAt: s.lastSentAt,
            waitingForAccountId: s.accountIdNeeded,
            accounts: (s.accounts ?? []).map((a) => ({
              username: a.username,
              status: a.status,
              problem: a.statusDetail,
              connectedAt: a.connectedAt,
            })),
          },
        },
        'Checked the setup',
      );
    }
    case 'list_flows': {
      const r = await api('GET', '/api/flows');
      return r.status === 200 ? ok(r.body, 'Looked at the automations') : err(failed(r));
    }
    case 'get_flow': {
      const input = parse(inputs.get_flow);
      if (!input) return badInput;
      const r = await api('GET', `/api/flows/${encodeURIComponent(input.flowId)}`);
      if (r.status !== 200) return err(failed(r));
      const b = r.body as {
        flow: { id: string; name: string; draft: unknown; publishedVersionId: string | null };
        issues: unknown;
        triggers: {
          id: string;
          enabled: boolean;
          config: unknown;
          channels: string[] | null;
          accounts: string[] | null;
        }[];
        versions: { number: number }[];
      };
      const named = await accountNames(api);
      return ok(
        {
          id: b.flow.id,
          name: b.flow.name,
          published: b.versions[0] ? `version ${b.versions[0].number}` : 'never published',
          draft: b.flow.draft,
          wiringProblems: b.issues,
          triggers: b.triggers.map((t) => ({
            id: t.id,
            enabled: t.enabled,
            config: t.config,
            platforms: t.channels ?? 'every platform',
            accounts: t.accounts?.map((a) => named.byId.get(a) ?? a) ?? 'every account',
          })),
        },
        `Opened “${b.flow.name}”`,
      );
    }
    case 'list_posts': {
      const input = parse(inputs.list_posts);
      if (!input) return badInput;
      if (input.link) {
        const r = await api(
          'GET',
          `/api/instagram/media/find?${new URLSearchParams({ link: input.link })}`,
        );
        if (r.status !== 200) return err(failed(r));
        const { post: m, account: a } = r.body as {
          post: Record<string, unknown>;
          account: { username: string | null; igUserId: string };
        };
        return ok(
          [
            {
              id: m.id,
              account: `@${a.username ?? a.igUserId}`,
              caption: short(m.caption, 120),
              kind: m.kind,
              date: m.timestamp,
              link: m.permalink,
            },
          ],
          'Found the post',
        );
      }
      const ig = await api('GET', '/api/instagram/settings');
      if (ig.status !== 200) return err(failed(ig));
      const wanted = input.account?.replace(/^@/, '').toLowerCase();
      const accounts = (
        (ig.body as { accounts?: { igUserId: string; username: string | null; status: string }[] })
          .accounts ?? []
      ).filter(
        (a) => a.status === 'connected' && (!wanted || a.username?.toLowerCase() === wanted),
      );
      if (accounts.length === 0)
        return err(wanted ? `No connected account @${wanted}.` : 'No Instagram account connected.');
      // Each account's own posts: a post belongs to one account.
      const media = [];
      for (const a of accounts) {
        const r = await api(
          'GET',
          `/api/instagram/media?${new URLSearchParams({ account: a.igUserId })}`,
        );
        if (r.status !== 200) return err(failed(r));
        for (const m of (r.body as { media: Record<string, unknown>[] }).media)
          media.push({
            id: m.id,
            account: `@${a.username ?? a.igUserId}`,
            caption: short(m.caption, 120),
            kind: m.kind,
            date: m.timestamp,
            link: m.permalink,
          });
      }
      return ok(media, 'Looked at the posts');
    }
    case 'find_contacts': {
      const input = parse(inputs.find_contacts);
      if (!input) return badInput;
      const r = await api(
        'GET',
        `/api/contacts?${new URLSearchParams({ q: input.query, limit: '20' })}`,
      );
      if (r.status !== 200) return err(failed(r));
      const contacts = (r.body as { contacts: Record<string, unknown>[] }).contacts.map((c) => ({
        id: c.id,
        name: [c.firstName, c.lastName].filter(Boolean).join(' ') || null,
        username: c.username,
        email: c.email,
        tags: c.tags,
        channels: c.channels,
        botPaused: Boolean(c.automationPausedAt),
        lastSeenAt: c.lastSeenAt,
      }));
      return ok(
        contacts,
        input.query
          ? `Searched contacts for “${short(input.query, 30)}”`
          : 'Looked at recent contacts',
      );
    }
    case 'get_contact_history': {
      const input = parse(inputs.get_contact_history);
      if (!input) return badInput;
      const [contact, thread] = await Promise.all([
        api('GET', `/api/contacts/${encodeURIComponent(input.contactId)}`),
        api('GET', `/api/inbox/${encodeURIComponent(input.contactId)}`),
      ]);
      if (contact.status !== 200) return err(failed(contact));
      const c = contact.body as Record<string, unknown> & {
        contact: Record<string, unknown>;
        runs: unknown[];
      };
      const t =
        thread.status === 200
          ? (thread.body as { messages: Record<string, unknown>[] })
          : undefined;
      return ok(
        {
          contact: c.contact,
          identities: c.identities,
          recentEvents: (c.events as unknown[] | undefined)?.slice(0, 20),
          flowRuns: c.runs,
          conversation: t?.messages.slice(-40).map((m) => ({
            at: m.at,
            from: m.by,
            status: m.status,
            error: m.error,
            content: m.content,
          })),
        },
        'Read a conversation',
      );
    }
    case 'get_setup_guide': {
      const r = await api('GET', '/api/guides/connect-instagram');
      return r.status === 200
        ? {
            content: String((r.body as { markdown: string }).markdown),
            ok: true,
            summary: 'Read the setup guide',
          }
        : err(failed(r));
    }
    case 'check_file_link': {
      const input = parse(inputs.check_file_link);
      if (!input) return badInput;
      const r = await api('POST', '/api/instagram/check-file', { url: input.url });
      return r.status === 200 ? ok(r.body, 'Checked a file link') : err(failed(r));
    }
    case 'open_page': {
      const input = parse(inputs.open_page);
      if (!input)
        return err('That isn’t a page in the app. Use one of the paths in the tool description.');
      return ok({ opened: input.path }, `Opened ${input.path}`);
    }
    case 'create_flow': {
      const input = parse(inputs.create_flow);
      if (!input) return badInput;
      const made = await api('POST', '/api/flows', { name: input.name, starter: 'blank' });
      if (made.status >= 300) return err(failed(made));
      const flowId = (made.body as { flow: { id: string } }).flow.id;
      const saved = await api('PUT', `/api/flows/${flowId}/draft`, { graph: layOut(input.graph) });
      if (saved.status >= 300)
        return err(
          `The flow “${input.name}” was created (id ${flowId}) but its steps were refused. ${failed(saved)}\nFix the graph and use update_flow on this id.`,
        );
      return ok(
        { flowId, wiringProblems: (saved.body as { issues: unknown }).issues, published: false },
        `Created the automation “${input.name}” (draft)`,
      );
    }
    case 'update_flow': {
      const input = parse(inputs.update_flow);
      if (!input) return badInput;
      const saved = await api('PUT', `/api/flows/${encodeURIComponent(input.flowId)}/draft`, {
        graph: layOut(input.graph),
      });
      if (saved.status >= 300) return err(failed(saved));
      if (input.name) {
        const renamed = await api('PATCH', `/api/flows/${encodeURIComponent(input.flowId)}`, {
          name: input.name,
        });
        if (renamed.status >= 300) return err(failed(renamed));
      }
      return ok(
        { wiringProblems: (saved.body as { issues: unknown }).issues, published: false },
        'Changed the automation’s draft',
      );
    }
    case 'add_trigger': {
      const input = parse(inputs.add_trigger);
      if (!input) return badInput;
      const accounts = await accountIds(api, input.accounts);
      if (typeof accounts === 'string') return err(accounts);
      const r = await api('POST', '/api/triggers', {
        flowId: input.flowId,
        config: input.config,
        channels: input.channels ?? null,
        accounts,
      });
      return r.status < 300
        ? ok(
            { triggerId: (r.body as { trigger: { id: string } }).trigger.id },
            `Added a trigger: ${describeTrigger(input.config)}`,
          )
        : err(failed(r));
    }
    case 'set_trigger_accounts': {
      const input = parse(inputs.set_trigger_accounts);
      if (!input) return badInput;
      const accounts = await accountIds(api, input.accounts);
      if (typeof accounts === 'string') return err(accounts);
      const r = await api('PATCH', `/api/triggers/${encodeURIComponent(input.triggerId)}`, {
        accounts,
      });
      return r.status < 300
        ? ok(
            { accounts: input.accounts.length ? input.accounts : 'every account' },
            input.accounts.length
              ? `Limited a trigger to ${input.accounts.join(', ')}`
              : 'Let a trigger listen on every account',
          )
        : err(failed(r));
    }
    case 'set_trigger_enabled': {
      const input = parse(inputs.set_trigger_enabled);
      if (!input) return badInput;
      const r = await api('PATCH', `/api/triggers/${encodeURIComponent(input.triggerId)}`, {
        enabled: input.enabled,
      });
      return r.status < 300
        ? ok({ enabled: input.enabled }, `Turned a trigger ${input.enabled ? 'on' : 'off'}`)
        : err(failed(r));
    }
    case 'find_earlier_comments': {
      const input = parse(inputs.find_earlier_comments);
      if (!input) return badInput;
      const r = await api(
        'GET',
        `/api/triggers/${encodeURIComponent(input.triggerId)}/earlier-comments`,
      );
      return r.status === 200 ? ok(r.body, 'Looked for earlier comments') : err(failed(r));
    }
    case 'answer_earlier_comments': {
      const input = parse(inputs.answer_earlier_comments);
      if (!input) return badInput;
      const r = await api(
        'POST',
        `/api/triggers/${encodeURIComponent(input.triggerId)}/earlier-comments`,
        {},
      );
      return r.status < 300
        ? ok(
            r.body,
            `Sent the automation to ${(r.body as { queued: number }).queued} earlier commenters`,
          )
        : err(failed(r));
    }
    case 'publish_flow': {
      const input = parse(inputs.publish_flow);
      if (!input) return badInput;
      const r = await api('POST', `/api/flows/${encodeURIComponent(input.flowId)}/publish`, {});
      return r.status < 300 ? ok(r.body, 'Published the automation') : err(failed(r));
    }
    default:
      return err(`There's no tool called ${name}.`);
  }
}

// ---------------------------------------------------------------- the loop

async function save(
  db: Db,
  threadId: string,
  fields: Partial<typeof assistantThreads.$inferInsert>,
) {
  await db
    .update(assistantThreads)
    .set({ ...fields, updatedAt: new Date() })
    .where(eq(assistantThreads.id, threadId));
}

async function log(
  deps: AssistantDeps,
  threadId: string,
  tool: string,
  input: unknown,
  decision: 'auto' | 'approved' | 'declined',
  result: { ok: boolean; summary: string },
) {
  await deps.db.insert(aiActions).values({
    workspaceId: deps.workspaceId,
    threadId,
    userId: deps.userId,
    tool,
    input: input as object,
    decision,
    ok: result.ok,
    summary: result.summary.slice(0, 500),
  });
}

/**
 * Runs the conversation forward from where it is: calls the AI, runs reading tools, and stops
 * when it's done, proposes a change, or asks a question (status "waiting").
 */
export async function advance(deps: AssistantDeps, threadId: string) {
  const [thread] = await deps.db
    .select()
    .from(assistantThreads)
    .where(eq(assistantThreads.id, threadId));
  if (!thread) return;
  const ai = await workspaceAi(deps.db, deps.appSecret, deps.workspaceId);
  if (!ai) {
    await save(deps.db, threadId, { status: 'error', error: 'Set up AI in Settings → AI first.' });
    return;
  }
  const messages = thread.messages as StoredMessage[];

  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const r = await chatStep(ai, { system: SYSTEM_PROMPT, tools: TOOLS, messages });
      await recordUsage(
        deps.db,
        { workspaceId: deps.workspaceId, userId: deps.userId, threadId },
        r.usage,
      );
      messages.push({ role: 'assistant', content: r.content });
      await save(deps.db, threadId, { messages });

      if (r.stop === 'refusal') {
        await save(deps.db, threadId, {
          status: 'error',
          error: 'The AI declined to help with that. Try asking differently.',
        });
        return;
      }
      if (r.stop === 'pause') continue;
      const uses = r.content.filter(isToolUse);
      if (uses.length === 0) break;
      if (r.stop === 'max_tokens') {
        // A cut-off tool call may parse as a partial input: never run it.
        messages.push({
          role: 'user',
          content: uses.map((u) => ({
            type: 'tool_result',
            tool_use_id: u.id,
            is_error: true,
            content:
              'Your message was cut off before this finished. Make the change in smaller pieces.',
          })),
        });
        continue;
      }

      const reading = uses.filter((u) => !waitsForPerson(u.name));
      const waiting = uses.filter((u) => waitsForPerson(u.name));
      const results: ToolResult[] = await Promise.all(
        reading.map(async (u) => {
          const r = await runTool(deps.api, u.name, u.input);
          await log(deps, threadId, u.name, u.input, 'auto', r);
          return {
            type: 'tool_result' as const,
            tool_use_id: u.id,
            content: r.content,
            is_error: !r.ok,
          };
        }),
      );
      if (waiting.length > 0) {
        const pending: AssistantPending = {
          calls: waiting.map((u) => ({ id: u.id, name: u.name, input: u.input })),
          results: results.map((r) => ({
            tool_use_id: r.tool_use_id,
            content: r.content,
            is_error: r.is_error,
          })),
        };
        await save(deps.db, threadId, { messages, pending, status: 'waiting', error: null });
        return;
      }
      messages.push({ role: 'user', content: results });
      await save(deps.db, threadId, { messages });
    }
    await save(deps.db, threadId, { messages, status: 'idle', error: null });
  } catch (err) {
    deps.log?.('assistant failed', { error: err instanceof Error ? err.message : String(err) });
    await save(deps.db, threadId, { messages, status: 'error', error: aiErrorText(err) });
  }
}

/**
 * The person decided: apply the approved changes, pass on their answers to questions, and
 * carry on.
 */
export async function decide(
  deps: AssistantDeps,
  threadId: string,
  approved: Set<string>,
  answers: Record<string, string> = {},
) {
  const [thread] = await deps.db
    .select()
    .from(assistantThreads)
    .where(eq(assistantThreads.id, threadId));
  if (!thread?.pending) return;
  const results: ToolResult[] = thread.pending.results.map((r) => ({
    type: 'tool_result',
    tool_use_id: r.tool_use_id,
    content: r.content,
    is_error: r.is_error,
  }));
  for (const call of thread.pending.calls) {
    if (call.name === ASK_TOOL) {
      const answer = answers[call.id]?.trim();
      results.push({
        type: 'tool_result',
        tool_use_id: call.id,
        content: answer
          ? `${ANSWERED}${answer}`
          : `${SKIPPED} Carry on with a sensible default, or ask differently.`,
      });
    } else if (approved.has(call.id)) {
      const r = await runTool(deps.api, call.name, call.input);
      await log(deps, threadId, call.name, call.input, 'approved', r);
      results.push({
        type: 'tool_result',
        tool_use_id: call.id,
        content: r.content,
        is_error: !r.ok,
      });
    } else {
      await log(deps, threadId, call.name, call.input, 'declined', {
        ok: true,
        summary: 'Declined',
      });
      results.push({
        type: 'tool_result',
        tool_use_id: call.id,
        content: DECLINED,
      });
    }
  }
  const messages: StoredMessage[] = [
    ...(thread.messages as StoredMessage[]),
    { role: 'user', content: results },
  ];
  await save(deps.db, threadId, { messages, pending: null, status: 'working', error: null });
  await advance(deps, threadId);
}

/** How tool results for questions and declined changes start (the panel reads them back). */
export const ANSWERED = 'They answered: ';
export const SKIPPED = 'They skipped this question.';
export const DECLINED =
  'The person declined this change, so nothing was saved. Ask what they’d like instead.';
