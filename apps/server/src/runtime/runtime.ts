import { randomUUID } from 'node:crypto';
import {
  type AdvanceResult,
  advance,
  type EngineEvent,
  type FlowGraph,
  matchCommentTrigger,
  matchTrigger,
  type RunState,
} from '@social-switchboard/flow';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { Db, Tx } from '../db/client';
import {
  consents,
  contactIdentities,
  contacts,
  flows,
  flowVersions,
  type InboundAttachment,
  type InboundStory,
  linkTaps,
  messages,
  type OutboundContent,
  runSteps,
  runs,
  triggers,
  workspaces,
} from '../db/schema';
import type { Notice } from '../notify';
import type { ChannelRegistry, SendResult } from './channels';
import {
  addTag,
  findOrCreateContact,
  loadSnapshot,
  lockContact,
  type Profile,
  recordEvent,
  removeTag,
  saveFields,
} from './contacts';
import { withTrackedLinks } from './links';

// The host side of the engine: finds or creates the contact, routes each inbound event to the
// waiting run or a trigger, persists what the engine decided, and delivers queued messages
// after the transaction commits (an outbox, so a crash never sends a message twice or loses one).

export type RuntimeDeps = {
  db: Db;
  channels: ChannelRegistry;
  now?: () => Date;
  /**
   * This install's public address. Link buttons go through it on the way, which counts the tap
   * (see links.ts); without it they go straight to the link.
   */
  linkBase?: string;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  /** Push notifications (best effort; see notify.ts). */
  notify?: (n: Notice) => void;
  /** An AI step's next turn (see ai/flow-step.ts). Without it, AI steps hand off to a person. */
  aiTurn?: (t: AiTurn) => Promise<AiTurnResult>;
  /** An AI sort step's pick (see ai/flow-step.ts). Without it, sorts go through "else". */
  aiRoute?: (t: AiRoute) => Promise<{ intent?: string }>;
};

export type AiTurn = {
  workspaceId: string;
  contactId: string;
  runId: string;
  nodeId: string;
  token: string;
  /** Replies the step has sent so far. */
  turns: number;
  /** A comment started this and its one private reply is unused: the AI's reply goes there. */
  commentId?: string;
};
export type AiTurnResult = Omit<Extract<EngineEvent, { type: 'ai_result' }>, 'type' | 'token'>;
/** An AI sort step reading their latest message. `commentId`: what it leads to may use the reply. */
export type AiRoute = Omit<AiTurn, 'turns'>;
/** AI work found during a transaction, done once it commits. */
type AiJob = ({ kind: 'turn' } & AiTurn) | ({ kind: 'route' } & AiRoute);

const notifyAll = (deps: RuntimeDeps, notices: Notice[]) => {
  for (const n of notices) deps.notify?.(n);
};

export type Inbound = {
  workspaceId: string;
  channel: string;
  externalId: string;
  profile?: Profile;
  text?: string;
  /** Echo of a quick reply / button payload we sent. */
  payload?: string;
  /** Entry-link ref, e.g. from ig.me/m/you?ref=spring. */
  ref?: string;
  /** A reply to one of our stories, or a mention of us in theirs (Instagram). */
  story?: InboundStory;
  /** Photos, shared posts, cards and the like that came with (or instead of) words. */
  attachments?: InboundAttachment[];
  /** Which of our connected accounts this arrived on (e.g. the Instagram account id). */
  accountRef?: string;
};

export type InboundComment = {
  workspaceId: string;
  channel: string;
  /** The commenter's id on the channel (the same id they'd DM from). */
  externalId: string;
  accountRef?: string;
  profile?: Profile;
  commentId: string;
  mediaId?: string;
  text: string;
};

type Version = { id: string; flowId: string; graph: FlowGraph };
type RunRow = typeof runs.$inferSelect;
type Ctx = {
  deps: RuntimeDeps;
  tx: Tx;
  workspaceId: string;
  contactId: string;
  channel: string;
  timeZone: string;
  now: Date;
  /** Message ids to deliver once the transaction commits. */
  queued: string[];
  /** Push notifications to send once the transaction commits. */
  notices: Notice[];
  /** AI step turns and sorts to run once the transaction commits. */
  aiJobs: AiJob[];
  /** How many "go to flow" hops this event has taken, to stop flows that call each other forever. */
  hops: number;
  /** Set when a comment started this: the first message is the comment's one private reply. */
  commentReply?: { commentId: string; used: boolean };
};

const MAX_FLOW_HOPS = 5;
// Waits a fresh message can answer: a question, a choice, an AI step's conversation, or an AI
// sort still reading (the message joins what it reads).
const CONVERSATION_WAITS = ['input', 'choice', 'ai', 'route'];

// Payloads ride along on quick replies and flow buttons and come back when they're tapped.
const PAYLOAD_VERSION = 'ssw1';
export const encodePayload = (versionId: string, nodeId: string, handle: string) =>
  [PAYLOAD_VERSION, versionId, nodeId, handle].join('|');
export function decodePayload(payload: string) {
  const [v, versionId, nodeId, handle] = payload.split('|');
  return v === PAYLOAD_VERSION && versionId && nodeId && handle
    ? { versionId, nodeId, handle }
    : null;
}

/** Handles one inbound message, tap or entry-link visit from a contact. */
/**
 * A new message brings a conversation back to the inbox: as Bot while a flow has it in hand, or
 * still Open if a person already has it. needsPerson moves it to Open.
 */
const BACK_IN_INBOX = sql`(case when ${contacts.conversationStatus} = 'open' then 'open'
  else 'bot' end)::conversation_status`;

/** Someone on the team should look (nothing answered them, a hand-off, the bot is paused). */
async function needsPerson(tx: Tx, contactId: string) {
  await tx.update(contacts).set({ conversationStatus: 'open' }).where(eq(contacts.id, contactId));
}

export async function receive(deps: RuntimeDeps, input: Inbound) {
  const queued: string[] = [];
  const notices: Notice[] = [];
  const aiJobs: AiJob[] = [];
  const contactId = await deps.db.transaction(async (tx) => {
    const { contactId, isNew } = await findOrCreateContact(
      tx,
      input.workspaceId,
      input.channel,
      input.externalId,
      { ...input.profile, accountRef: input.accountRef },
    );
    await lockContact(tx, contactId);
    // New until anything has passed between you, even if the contact was made first (Test
    // chat's "Follows you" switch makes one before the first message).
    const [earlier] = isNew
      ? []
      : await tx
          .select({ id: messages.id })
          .from(messages)
          .where(eq(messages.contactId, contactId))
          .limit(1);
    const now = deps.now?.() ?? new Date();
    const [contact] = await tx
      .update(contacts)
      // A new message brings it back to the inbox, and ends a snooze.
      .set({
        lastSeenAt: now,
        // A first message starts as Bot; the routing below opens it if a person is needed.
        conversationStatus: earlier ? BACK_IN_INBOX : 'bot',
        snoozedUntil: null,
        snoozedBy: null,
      })
      .where(eq(contacts.id, contactId))
      .returning({ pausedAt: contacts.automationPausedAt });
    await tx.insert(messages).values({
      workspaceId: input.workspaceId,
      contactId,
      channel: input.channel,
      direction: 'in',
      status: 'received',
      content: {
        kind: 'in',
        text: input.text,
        payload: input.payload,
        ref: input.ref,
        ...(input.story ? { story: input.story } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      },
    });
    // A person has taken over this conversation: record the message, but don't automate.
    if (contact?.pausedAt) {
      await needsPerson(tx, contactId);
      notices.push({
        workspaceId: input.workspaceId,
        contactId,
        channel: input.channel,
        kind: 'paused',
        text: input.text,
      });
      return contactId;
    }

    const ctx = await context(
      deps,
      tx,
      input.workspaceId,
      contactId,
      input.channel,
      now,
      queued,
      notices,
      aiJobs,
    );
    await route(ctx, input, !earlier);
    return contactId;
  });
  await deliver(deps, queued);
  notifyAll(deps, notices);
  await runAiJobs(deps, aiJobs);
  return { contactId };
}

/** A repeat comment sooner than this is a burst (tagging friends), not a missed reply. */
const RETRY_AFTER_MS = 30_000;

/** Whether they've tapped, written or opened a link since an automation's run for them started. */
async function heardBack(tx: Tx, contactId: string, run: { id: string; startedAt: Date }) {
  const [message] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.contactId, contactId),
        eq(messages.direction, 'in'),
        gt(messages.createdAt, run.startedAt),
        sql`${messages.content} -> 'comment' is null`,
      ),
    )
    .limit(1);
  if (message) return true;
  const [tap] = await tx
    .select({ id: linkTaps.id })
    .from(linkTaps)
    .where(eq(linkTaps.runId, run.id))
    .limit(1);
  return Boolean(tap);
}

/**
 * Handles a public comment. If a comment trigger matches, its flow starts and the first message
 * goes out as the comment's one private reply (plus an optional public reply under the comment).
 */
export async function receiveComment(deps: RuntimeDeps, input: InboundComment) {
  const queued: string[] = [];
  const notices: Notice[] = [];
  const aiJobs: AiJob[] = [];
  const result = await deps.db.transaction(async (tx) => {
    const { contactId, isNew } = await findOrCreateContact(
      tx,
      input.workspaceId,
      input.channel,
      input.externalId,
      {
        ...input.profile,
        accountRef: input.accountRef,
      },
    );
    await lockContact(tx, contactId);
    const now = deps.now?.() ?? new Date();
    const [contact] = await tx
      .update(contacts)
      // A new message brings it back to the inbox, and ends a snooze.
      .set({
        lastSeenAt: now,
        conversationStatus: isNew ? 'bot' : BACK_IN_INBOX,
        snoozedUntil: null,
        snoozedBy: null,
      })
      .where(eq(contacts.id, contactId))
      .returning({ pausedAt: contacts.automationPausedAt });
    // A comment answered later (it came in before its automation was on) is already in the
    // conversation: it isn't shown twice.
    const [seen] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.contactId, contactId),
          eq(messages.direction, 'in'),
          eq(messages.externalId, input.commentId),
        ),
      )
      .limit(1);
    if (!seen)
      await tx.insert(messages).values({
        workspaceId: input.workspaceId,
        contactId,
        channel: input.channel,
        direction: 'in',
        status: 'received',
        content: {
          kind: 'in',
          text: input.text,
          comment: { id: input.commentId, mediaId: input.mediaId },
        },
        externalId: input.commentId,
      });
    if (contact?.pausedAt) {
      await needsPerson(tx, contactId);
      return { contactId, triggered: false };
    }

    const rows = await tx
      .select({
        id: triggers.id,
        config: triggers.config,
        channels: triggers.channels,
        accounts: triggers.accounts,
        versionId: flows.publishedVersionId,
      })
      .from(triggers)
      .innerJoin(flows, eq(flows.id, triggers.flowId))
      .where(
        and(
          eq(triggers.workspaceId, input.workspaceId),
          eq(triggers.enabled, true),
          isNull(flows.archivedAt),
          isNull(flows.disabledAt),
          isNotNull(flows.publishedVersionId),
        ),
      )
      .orderBy(asc(triggers.position), asc(triggers.createdAt));
    const trigger = matchCommentTrigger(rows, {
      channel: input.channel,
      text: input.text,
      mediaId: input.mediaId,
      accountRef: input.accountRef,
    });
    const version = trigger?.versionId
      ? await loadVersion(tx, input.workspaceId, trigger.versionId)
      : undefined;
    if (!trigger || !version) return { contactId, triggered: false };
    // One answer per person unless the trigger says every comment, with one more try when they
    // comment again a while later without having tapped or written since: the private reply
    // often sits unseen in their message requests, and each comment allows its own. Test chat
    // answers every time, so an automation can be tried again.
    if (
      trigger.config.type === 'comment' &&
      !trigger.config.everyComment &&
      input.channel !== 'simulator'
    ) {
      const before = await tx
        .select({ id: runs.id, startedAt: runs.startedAt })
        .from(runs)
        .where(and(eq(runs.triggerId, trigger.id), eq(runs.contactId, contactId)))
        .orderBy(desc(runs.startedAt))
        .limit(2);
      const [first] = before;
      if (
        first &&
        (before.length > 1 ||
          now.getTime() - first.startedAt.getTime() < RETRY_AFTER_MS ||
          (await heardBack(tx, contactId, first)))
      )
        return { contactId, triggered: false };
    }

    const ctx = await context(
      deps,
      tx,
      input.workspaceId,
      contactId,
      input.channel,
      now,
      queued,
      notices,
      aiJobs,
    );
    ctx.commentReply = { commentId: input.commentId, used: false };
    await cancelConversationRuns(ctx);
    await begin(ctx, version, { type: 'start' }, trigger.id);

    const replies = trigger.config.type === 'comment' ? trigger.config.publicReplies : [];
    const publicReply = replies[Math.floor(Math.random() * replies.length)];
    if (publicReply) {
      const [m] = await tx
        .insert(messages)
        .values({
          workspaceId: input.workspaceId,
          contactId,
          channel: input.channel,
          direction: 'out',
          status: 'queued',
          content: {
            kind: 'out',
            message: {
              parts: [{ type: 'text', text: publicReply }],
              buttons: [],
              quickReplies: [],
            },
            payloads: {},
            publicReplyTo: input.commentId,
          },
        })
        .returning({ id: messages.id });
      if (m) queued.push(m.id);
    }
    return { contactId, triggered: true };
  });
  await deliver(deps, queued);
  notifyAll(deps, notices);
  await runAiJobs(deps, aiJobs);
  return result;
}

async function route(ctx: Ctx, input: Inbound, isNew: boolean) {
  const payload = input.payload ? decodePayload(input.payload) : null;
  if (payload) {
    const waiting = await waitingRun(ctx, ['choice']);
    if (
      waiting &&
      waiting.flowVersionId === payload.versionId &&
      waiting.state.wait?.nodeId === payload.nodeId &&
      (await step(ctx, waiting, { type: 'choice', nodeId: payload.nodeId, handle: payload.handle }))
    ) {
      return;
    }
    // A button on an earlier message: carry on from that button in a fresh run, unless its
    // automation has since been switched off or deleted.
    const version = await tappableVersion(ctx.tx, ctx.workspaceId, payload.versionId);
    if (version) {
      await cancelConversationRuns(ctx);
      await begin(ctx, version, {
        type: 'start',
        from: { nodeId: payload.nodeId, handle: payload.handle },
      });
      return;
    }
  }

  if (input.text !== undefined) {
    const waiting = await waitingRun(ctx, CONVERSATION_WAITS);
    if (waiting && (await step(ctx, waiting, { type: 'message', text: input.text }))) return;
  }

  const rows = await ctx.tx
    .select({
      id: triggers.id,
      config: triggers.config,
      channels: triggers.channels,
      accounts: triggers.accounts,
      versionId: flows.publishedVersionId,
    })
    .from(triggers)
    .innerJoin(flows, eq(flows.id, triggers.flowId))
    .where(
      and(
        eq(triggers.workspaceId, ctx.workspaceId),
        eq(triggers.enabled, true),
        isNull(flows.archivedAt),
        isNull(flows.disabledAt),
        isNotNull(flows.publishedVersionId),
      ),
    )
    .orderBy(asc(triggers.position), asc(triggers.createdAt));
  const trigger = matchTrigger(rows, {
    channel: ctx.channel,
    accountRef: input.accountRef,
    text: input.text,
    ref: input.ref,
    story: input.story,
    isNewContact: isNew,
  });
  if (!trigger?.versionId) {
    // They wrote instead of tapping the one button an automation just sent: carry on as if they'd
    // tapped it. Their message is what lets us send what comes next.
    if (input.text !== undefined && (await carryOnFromButton(ctx))) return;
    // Nothing answers this one: someone should see it.
    await needsPerson(ctx.tx, ctx.contactId);
    const text =
      input.text ?? (input.story?.kind === 'mention' ? 'Mentioned you in their story' : undefined);
    if (text !== undefined)
      ctx.notices.push({
        workspaceId: ctx.workspaceId,
        contactId: ctx.contactId,
        channel: ctx.channel,
        kind: 'unanswered',
        text,
      });
    return;
  }
  const version = await loadVersion(ctx.tx, ctx.workspaceId, trigger.versionId);
  if (!version) return needsPerson(ctx.tx, ctx.contactId);
  await cancelConversationRuns(ctx);
  await begin(ctx, version, { type: 'start' }, trigger.id);
}

/** How long after an automation's one-button message writing back still counts as tapping it. */
const TYPED_TAP_MS = 24 * 3_600_000;

/**
 * Carries on from the button of the last message an automation sent them, when that message has
 * exactly one flow button (and no quick replies), went out within the last day, and hasn't been
 * tapped: people often type the keyword again instead of tapping "Send me the link".
 */
async function carryOnFromButton(ctx: Ctx) {
  const [last] = await ctx.tx
    .select({
      content: messages.content,
      createdAt: messages.createdAt,
      runId: messages.runId,
      status: messages.status,
    })
    .from(messages)
    .where(
      and(
        eq(messages.contactId, ctx.contactId),
        eq(messages.direction, 'out'),
        // A public reply under their comment isn't something they could tap.
        sql`${messages.content} ->> 'publicReplyTo' is null`,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.seq))
    .limit(1);
  if (!last?.runId || last.status === 'failed' || last.status === 'blocked') return false;
  if (ctx.now.getTime() - last.createdAt.getTime() > TYPED_TAP_MS) return false;
  const content = last.content as OutboundContent;
  const buttons = content.message?.buttons.filter((b) => b.kind === 'flow') ?? [];
  const [button] = buttons;
  if (!button || buttons.length > 1 || content.message.quickReplies.length > 0) return false;
  const payload = content.payloads[button.id];
  const target = payload ? decodePayload(payload) : null;
  if (!payload || !target) return false;
  const [tapped] = await ctx.tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.contactId, ctx.contactId),
        eq(messages.direction, 'in'),
        gt(messages.createdAt, last.createdAt),
        sql`${messages.content} ->> 'payload' = ${payload}`,
      ),
    )
    .limit(1);
  if (tapped) return false;
  const version = await tappableVersion(ctx.tx, ctx.workspaceId, target.versionId);
  if (!version) return false;
  await cancelConversationRuns(ctx);
  await begin(ctx, version, {
    type: 'start',
    from: { nodeId: target.nodeId, handle: target.handle },
  });
  return true;
}

/** Starts a specific flow version for a contact (the simulator's "Run this flow"). */
export async function startFlow(
  deps: RuntimeDeps,
  args: { workspaceId: string; contactId: string; channel: string; versionId: string },
) {
  const queued: string[] = [];
  const notices: Notice[] = [];
  const aiJobs: AiJob[] = [];
  const runId = await deps.db.transaction(async (tx) => {
    await lockContact(tx, args.contactId);
    const ctx = await context(
      deps,
      tx,
      args.workspaceId,
      args.contactId,
      args.channel,
      deps.now?.() ?? new Date(),
      queued,
      notices,
      aiJobs,
    );
    const version = await loadVersion(tx, args.workspaceId, args.versionId);
    if (!version) throw new Error(`flow version ${args.versionId} not found`);
    await cancelConversationRuns(ctx);
    return begin(ctx, version, { type: 'start' });
  });
  await deliver(deps, queued);
  notifyAll(deps, notices);
  await runAiJobs(deps, aiJobs);
  return runId;
}

/**
 * Runs AI step turns and sorts: asks the AI (outside any transaction, it can take seconds), then
 * feeds the answer to the run like a timer firing. An answer can lead to more AI work; at most
 * 10 jobs here.
 */
async function runAiJobs(deps: RuntimeDeps, jobs: AiJob[]) {
  for (let i = 0; i < jobs.length && i < 10; i++) {
    const job = jobs[i] as AiJob;
    // Without the hook, or when it fails, a turn hands off and a sort goes through "else".
    let event: EngineEvent =
      job.kind === 'turn'
        ? { type: 'ai_result', token: job.token, outcome: 'handoff' }
        : { type: 'ai_route_result', token: job.token };
    try {
      if (job.kind === 'turn' && deps.aiTurn)
        event = { type: 'ai_result', token: job.token, ...(await deps.aiTurn(job)) };
      if (job.kind === 'route' && deps.aiRoute)
        event = { type: 'ai_route_result', token: job.token, ...(await deps.aiRoute(job)) };
    } catch (err) {
      deps.log?.(job.kind === 'turn' ? 'AI step failed: handing off' : 'AI sort failed: no match', {
        runId: job.runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    jobs.push(...(await answerAi(deps, job, event)));
  }
}

async function answerAi(deps: RuntimeDeps, job: AiJob, event: EngineEvent) {
  const queued: string[] = [];
  const notices: Notice[] = [];
  const aiJobs: AiJob[] = [];
  await deps.db.transaction(async (tx) => {
    await lockContact(tx, job.contactId);
    const [run] = await tx.select().from(runs).where(eq(runs.id, job.runId));
    // The run moved on meanwhile (cancelled, timed out, a person took over): drop the answer.
    if (run?.status !== 'waiting' || run.wakeToken !== job.token) return;
    const ctx = await context(
      deps,
      tx,
      run.workspaceId,
      run.contactId,
      run.channel,
      deps.now?.() ?? new Date(),
      queued,
      notices,
      aiJobs,
    );
    if (job.commentId) ctx.commentReply = { commentId: job.commentId, used: false };
    await step(ctx, run, event);
  });
  await deliver(deps, queued);
  notifyAll(deps, notices);
  return aiJobs;
}

/** Fires a due delay or reply timeout. Stale tokens (the run already moved on) are ignored. */
export async function wake(deps: RuntimeDeps, runId: string, token: string) {
  const queued: string[] = [];
  const notices: Notice[] = [];
  const aiJobs: AiJob[] = [];
  await deps.db.transaction(async (tx) => {
    const [peek] = await tx
      .select({ contactId: runs.contactId })
      .from(runs)
      .where(eq(runs.id, runId));
    if (!peek) return;
    await lockContact(tx, peek.contactId);
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (run?.status !== 'waiting' || run.wakeToken !== token) return;
    const now = deps.now?.() ?? new Date();
    const [contact] = await tx
      .select({ pausedAt: contacts.automationPausedAt })
      .from(contacts)
      .where(eq(contacts.id, run.contactId));
    if (contact?.pausedAt) {
      await tx
        .update(runs)
        .set({ status: 'cancelled', endedAt: now, updatedAt: now, wakeAt: null })
        .where(eq(runs.id, run.id));
      return;
    }
    const ctx = await context(
      deps,
      tx,
      run.workspaceId,
      run.contactId,
      run.channel,
      now,
      queued,
      notices,
      aiJobs,
    );
    await step(ctx, run, { type: 'wake', token });
  });
  await deliver(deps, queued);
  notifyAll(deps, notices);
  await runAiJobs(deps, aiJobs);
}

/** Wakes every run whose delay or timeout is due. Returns how many it looked at. */
export async function wakeDue(deps: RuntimeDeps, limit = 50) {
  const now = deps.now?.() ?? new Date();
  const due = await deps.db
    .select({ id: runs.id, token: runs.wakeToken })
    .from(runs)
    .where(and(eq(runs.status, 'waiting'), lte(runs.wakeAt, now)))
    .orderBy(asc(runs.wakeAt))
    .limit(limit);
  for (const r of due) {
    try {
      if (r.token) await wake(deps, r.id, r.token);
    } catch (err) {
      // Fail the run rather than retrying it every tick forever.
      const error = err instanceof Error ? err.message : String(err);
      deps.log?.('wake failed', { runId: r.id, error });
      await deps.db
        .update(runs)
        .set({ status: 'failed', error, endedAt: now, updatedAt: now, wakeAt: null })
        .where(and(eq(runs.id, r.id), eq(runs.status, 'waiting')));
    }
  }
  return due.length;
}

/** Sends queued messages. Also used by the worker to retry anything left queued by a crash. */
/** A send Meta turned away for its rate limit tries again this much later, up to this many times. */
const RETRY_WAIT_MS = 20 * 60_000;
const MAX_ATTEMPTS = 12;

export async function deliver(deps: RuntimeDeps, ids: string[]) {
  // Accounts Meta just rate-limited: the rest of this batch for them waits too, rather than
  // asking again straight away.
  const limited = new Map<string, { retryAt: Date; error: string }>();
  for (const id of ids) {
    const [m] = await deps.db.select().from(messages).where(eq(messages.id, id));
    if (m?.status !== 'queued' || m.content.kind !== 'out') continue;
    const now = deps.now?.() ?? new Date();
    if (m.retryAt && m.retryAt > now) continue;
    const [identity] = await deps.db
      .select({
        externalId: contactIdentities.externalId,
        accountRef: contactIdentities.accountRef,
      })
      .from(contactIdentities)
      .where(
        and(eq(contactIdentities.contactId, m.contactId), eq(contactIdentities.channel, m.channel)),
      )
      // The newest id wins: on Facebook a commenter's Messenger id is linked after their comment
      // id, and only the Messenger id can be messaged.
      .orderBy(desc(contactIdentities.createdAt))
      .limit(1);
    const account = `${m.channel}:${identity?.accountRef ?? ''}`;
    const waiting = limited.get(account);
    if (waiting) {
      await deps.db.update(messages).set(waiting).where(eq(messages.id, id));
      continue;
    }
    const adapter = deps.channels.get(m.channel);
    let result: SendResult;
    if (!adapter) result = { status: 'failed', error: `No "${m.channel}" channel is connected.` };
    else if (!identity)
      result = { status: 'failed', error: `The contact has no ${m.channel} identity.` };
    else {
      result = await adapter
        .send(
          {
            workspaceId: m.workspaceId,
            contactId: m.contactId,
            externalId: identity.externalId,
            accountRef: identity.accountRef,
          },
          deps.linkBase ? withTrackedLinks(m.content, m.id, deps.linkBase) : m.content,
        )
        .catch((err: unknown) => ({
          status: 'failed' as const,
          error: err instanceof Error ? err.message : String(err),
        }));
    }
    const attempts = m.attempts + 1;
    if (result.status === 'failed' && result.retryable) {
      if (attempts < MAX_ATTEMPTS) {
        // Still queued: it goes out once the limit has passed.
        const wait = { retryAt: new Date(now.getTime() + RETRY_WAIT_MS), error: result.error };
        limited.set(account, wait);
        await deps.db
          .update(messages)
          .set({ ...wait, attempts })
          .where(eq(messages.id, id));
        continue;
      }
      result = {
        status: 'failed',
        error: 'Meta’s hourly limit kept turning this away for hours, so it wasn’t sent.',
      };
    }
    await deps.db
      .update(messages)
      .set({
        status: result.status,
        error: 'error' in result ? result.error : null,
        sentAt: result.status === 'sent' ? new Date() : null,
        externalId: result.status === 'sent' ? (result.externalId ?? null) : null,
        retryAt: null,
        attempts,
      })
      .where(eq(messages.id, id));
  }
}

export async function deliverStale(deps: RuntimeDeps, olderThanMs = 30_000) {
  const now = deps.now?.() ?? new Date();
  const before = new Date(now.getTime() - olderThanMs);
  const stale = await deps.db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.status, 'queued'),
        lte(messages.createdAt, before),
        or(isNull(messages.retryAt), lte(messages.retryAt, now)),
      ),
    )
    // In the order they were written, so a conversation's messages keep theirs.
    .orderBy(asc(messages.seq))
    .limit(100);
  await deliver(
    deps,
    stale.map((m) => m.id),
  );
  return stale.length;
}

// ---------------------------------------------------------------- internals

async function context(
  deps: RuntimeDeps,
  tx: Tx,
  workspaceId: string,
  contactId: string,
  channel: string,
  now: Date,
  queued: string[],
  notices: Notice[],
  aiJobs: AiJob[],
): Promise<Ctx> {
  const [ws] = await tx
    .select({ timeZone: workspaces.timeZone })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return {
    deps,
    tx,
    workspaceId,
    contactId,
    channel,
    timeZone: ws?.timeZone ?? 'UTC',
    now,
    queued,
    notices,
    aiJobs,
    hops: 0,
  };
}

async function loadVersion(
  tx: Tx,
  workspaceId: string,
  versionId: string,
): Promise<Version | undefined> {
  const [v] = await tx
    .select({ id: flowVersions.id, flowId: flowVersions.flowId, graph: flowVersions.graph })
    .from(flowVersions)
    .where(and(eq(flowVersions.id, versionId), eq(flowVersions.workspaceId, workspaceId)));
  return v;
}

/** A version a tap may carry on in: its automation still on (Test chat's drafts always are). */
async function tappableVersion(
  tx: Tx,
  workspaceId: string,
  versionId: string,
): Promise<Version | undefined> {
  const [v] = await tx
    .select({ id: flowVersions.id, flowId: flowVersions.flowId, graph: flowVersions.graph })
    .from(flowVersions)
    .innerJoin(flows, eq(flows.id, flowVersions.flowId))
    .where(
      and(
        eq(flowVersions.id, versionId),
        eq(flowVersions.workspaceId, workspaceId),
        or(eq(flowVersions.kind, 'test'), and(isNull(flows.archivedAt), isNull(flows.disabledAt))),
      ),
    );
  return v;
}

async function waitingRun(ctx: Ctx, kinds: string[]) {
  const [run] = await ctx.tx
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.contactId, ctx.contactId),
        eq(runs.status, 'waiting'),
        inArray(runs.waitKind, kinds),
      ),
    )
    .orderBy(desc(runs.updatedAt))
    .limit(1);
  return run;
}

/** Starting a new conversation abandons any question still waiting for an answer. Delays keep running. */
async function cancelConversationRuns(ctx: Ctx) {
  await ctx.tx
    .update(runs)
    .set({ status: 'cancelled', endedAt: ctx.now, updatedAt: ctx.now, wakeAt: null })
    .where(
      and(
        eq(runs.contactId, ctx.contactId),
        eq(runs.status, 'waiting'),
        inArray(runs.waitKind, CONVERSATION_WAITS),
      ),
    );
}

const runColumns = (state: RunState, now: Date) => ({
  status: state.status,
  state,
  waitKind: state.wait?.kind ?? null,
  wakeAt: state.wait ? new Date(state.wait.until) : null,
  wakeToken: state.wait?.token ?? null,
  error: state.error ?? null,
  updatedAt: now,
  endedAt: state.status === 'waiting' ? null : now,
});

async function begin(ctx: Ctx, version: Version, event: EngineEvent, triggerId?: string) {
  const snapshot = await loadSnapshot(ctx.tx, ctx.contactId, ctx.channel);
  const result = advance(version.graph, null, event, {
    contact: snapshot,
    now: ctx.now,
    timeZone: ctx.timeZone,
  });
  const runId = randomUUID();
  await ctx.tx.insert(runs).values({
    id: runId,
    workspaceId: ctx.workspaceId,
    contactId: ctx.contactId,
    flowId: version.flowId,
    flowVersionId: version.id,
    triggerId,
    channel: ctx.channel,
    // A "go to flow" run starts in the same instant as its caller; nudge it by its hop count
    // so run lists still show it as the later of the two.
    startedAt: new Date(ctx.now.getTime() + ctx.hops),
    ...runColumns(result.state, ctx.now),
  });
  await recordEvent(ctx.tx, ctx.workspaceId, ctx.contactId, 'flow_started', {
    flowId: version.flowId,
    runId,
    triggerId,
  });
  await persist(ctx, { id: runId, flowId: version.flowId, flowVersionId: version.id }, result);
  return runId;
}

async function step(ctx: Ctx, run: RunRow, event: EngineEvent) {
  const version = await loadVersion(ctx.tx, ctx.workspaceId, run.flowVersionId);
  if (!version) return false;
  const snapshot = await loadSnapshot(ctx.tx, ctx.contactId, run.channel);
  const [tap] = await ctx.tx
    .select({ id: linkTaps.id })
    .from(linkTaps)
    .where(eq(linkTaps.runId, run.id))
    .limit(1);
  const result = advance(version.graph, run.state, event, {
    contact: snapshot,
    now: ctx.now,
    timeZone: ctx.timeZone,
    tappedLink: !!tap,
  });
  if (!result.handled) return false;
  await ctx.tx.update(runs).set(runColumns(result.state, ctx.now)).where(eq(runs.id, run.id));
  await persist(ctx, run, result);
  return true;
}

/** Applies what the engine decided: messages to the outbox, tags, fields, consent, events. */
async function persist(
  ctx: Ctx,
  run: { id: string; flowId: string; flowVersionId: string },
  result: AdvanceResult,
) {
  const { tx, workspaceId, contactId } = ctx;
  if (result.visited.length > 0) {
    await tx.insert(runSteps).values(
      result.visited.map((nodeId) => ({
        workspaceId,
        runId: run.id,
        flowVersionId: run.flowVersionId,
        nodeId,
      })),
    );
  }

  let fieldsChanged = false;
  const nextFlows: string[] = [];
  for (const e of result.effects) {
    switch (e.type) {
      case 'send': {
        const payloads: Record<string, string> = {};
        for (const q of e.message.quickReplies)
          payloads[q.id] = encodePayload(run.flowVersionId, e.nodeId, q.id);
        for (const b of e.message.buttons)
          if (b.kind === 'flow') payloads[b.id] = encodePayload(run.flowVersionId, e.nodeId, b.id);
        // After a comment, Instagram allows one private reply until the person writes back.
        // Hold anything after it, with the reason, instead of letting Instagram reject it.
        const reply = ctx.commentReply;
        const held = reply?.used === true;
        const [m] = await tx
          .insert(messages)
          .values({
            workspaceId,
            contactId,
            channel: ctx.channel,
            direction: 'out',
            status: held ? 'blocked' : 'queued',
            error: held
              ? 'Instagram allows one reply to a comment until the person writes back. Put a quick reply or button on the first message so they can continue.'
              : null,
            content: {
              kind: 'out',
              message: e.message,
              payloads,
              ...(reply && !held ? { privateReplyTo: reply.commentId } : {}),
            },
            runId: run.id,
            nodeId: e.nodeId,
          })
          .returning({ id: messages.id });
        if (reply) reply.used = true;
        if (m && !held) ctx.queued.push(m.id);
        break;
      }
      case 'add_tag':
        if (await addTag(tx, workspaceId, contactId, e.tag))
          await recordEvent(tx, workspaceId, contactId, 'tag_added', { tag: e.tag, runId: run.id });
        break;
      case 'remove_tag':
        if (await removeTag(tx, workspaceId, contactId, e.tag))
          await recordEvent(tx, workspaceId, contactId, 'tag_removed', {
            tag: e.tag,
            runId: run.id,
          });
        break;
      case 'set_field':
      case 'clear_field':
        fieldsChanged = true;
        await recordEvent(tx, workspaceId, contactId, 'field_set', {
          key: e.key,
          value: e.type === 'set_field' ? e.value : null,
          runId: run.id,
        });
        break;
      case 'set_consent':
        await tx.insert(consents).values({
          workspaceId,
          contactId,
          channel: e.channel,
          granted: e.granted,
          source: `flow:${run.flowId}`,
        });
        await recordEvent(tx, workspaceId, contactId, 'consent_changed', {
          channel: e.channel,
          granted: e.granted,
          runId: run.id,
        });
        break;
      case 'notify_team':
        await recordEvent(tx, workspaceId, contactId, 'team_notified', {
          message: e.message,
          runId: run.id,
        });
        await needsPerson(tx, contactId);
        ctx.notices.push({
          workspaceId,
          contactId,
          channel: ctx.channel,
          kind: 'team',
          text: e.message,
        });
        break;
      case 'handoff':
        await tx
          .update(contacts)
          .set({ automationPausedAt: ctx.now, automationResumeAt: null })
          .where(eq(contacts.id, contactId));
        await tx
          .update(runs)
          .set({ status: 'cancelled', endedAt: ctx.now, updatedAt: ctx.now, wakeAt: null })
          .where(
            and(
              eq(runs.contactId, contactId),
              eq(runs.status, 'waiting'),
              sql`${runs.id} <> ${run.id}`,
            ),
          );
        await recordEvent(tx, workspaceId, contactId, 'handoff', { note: e.note, runId: run.id });
        await needsPerson(tx, contactId);
        ctx.notices.push({
          workspaceId,
          contactId,
          channel: ctx.channel,
          kind: 'handoff',
          text: e.note,
        });
        break;
      case 'start_flow':
        nextFlows.push(e.flowId);
        break;
      case 'ai_turn':
      case 'ai_route': {
        const wait = result.state.wait;
        if (wait?.kind !== 'ai' && wait?.kind !== 'route') break;
        // Keep the comment's private reply for what follows the AI's answer, after this commits.
        const reply = ctx.commentReply;
        const commentId = reply && !reply.used ? reply.commentId : undefined;
        if (reply) reply.used = true;
        const job = {
          workspaceId,
          contactId,
          runId: run.id,
          nodeId: e.nodeId,
          token: wait.token,
          commentId,
        };
        ctx.aiJobs.push(
          wait.kind === 'ai'
            ? { kind: 'turn', ...job, turns: wait.turns }
            : { kind: 'route', ...job },
        );
        break;
      }
    }
  }
  if (fieldsChanged) await saveFields(tx, workspaceId, contactId, result.contact.fields);

  const { status, error } = result.state;
  if (status !== 'waiting') {
    await recordEvent(tx, workspaceId, contactId, `flow_${status}`, {
      flowId: run.flowId,
      runId: run.id,
      ...(error ? { error } : {}),
    });
  }

  for (const flowId of nextFlows) {
    if (ctx.hops >= MAX_FLOW_HOPS) {
      await recordEvent(tx, workspaceId, contactId, 'flow_failed', {
        flowId,
        error: `Stopped after ${MAX_FLOW_HOPS} "go to automation" steps in a row.`,
      });
      continue;
    }
    const [target] = await tx
      .select({ versionId: flows.publishedVersionId })
      .from(flows)
      .where(
        and(
          eq(flows.id, flowId),
          eq(flows.workspaceId, workspaceId),
          isNull(flows.archivedAt),
          isNull(flows.disabledAt),
        ),
      );
    const version = target?.versionId
      ? await loadVersion(tx, workspaceId, target.versionId)
      : undefined;
    if (!version) {
      await recordEvent(tx, workspaceId, contactId, 'flow_failed', {
        flowId,
        error: 'The automation to go to isn’t published, or is switched off.',
      });
      continue;
    }
    ctx.hops++;
    await begin(ctx, version, { type: 'start' });
  }
}
