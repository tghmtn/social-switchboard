import { and, asc, desc, eq, inArray, lte, ne, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { aiErrorText, plainText, recordUsage, workspaceAi } from '../ai/client';
import type { RequestWorkspace, RouteDeps } from '../app';
import type { Tx } from '../db/client';
import {
  contactEvents,
  contactIdentities,
  contacts,
  conversationReads,
  type InboundAttachment,
  messages,
  users,
  workspaceMembers,
  workspaces,
} from '../db/schema';
import { attachmentLine } from '../instagram/attachments';
import { loadSnapshot, lockContact, pauseForPerson, recordEvent } from '../runtime/contacts';
import { deliver } from '../runtime/runtime';
import {
  accountIdsParam,
  accountNamer,
  inAccounts,
  mustSeeContact,
  type Seen,
  seesAccount,
  seesContact,
} from './accounts';
import { conflict, notFound, requireWorkspace, who } from './guard';

// The inbox: every conversation on the real channels (the simulator stays out), newest first,
// with read state per teammate, open/closed, snooze, an assignee, internal notes, and replies
// typed here.

const VIEWS = ['open', 'unread', 'mine', 'bot', 'attention', 'snoozed', 'closed', 'all'] as const;
type View = (typeof VIEWS)[number];
const DAY = 24 * 3_600_000;

/** Whether a teammate who sees `seen` sees this identity's channel (web chat has no account). */
const seesIdentity = (seen: Seen, i: { channel: string; accountRef: string | null }) =>
  seesAccount(seen, i.accountRef ?? i.channel);

/** Raw SQL hands timestamps back in Postgres's own format; the browser gets ISO 8601. */
const iso = (v: string | null) => (v === null ? null : new Date(v).toISOString());

type Row = {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  username: string | null;
  channel: string | null;
  account_ref: string | null;
  avatar_version: string | null;
  conversation_status: 'open' | 'bot' | 'closed';
  assigned_user_id: string | null;
  snoozed_until: string | null;
  snoozed: boolean;
  tags: string[] | null;
  automation_paused_at: string | null;
  automation_resume_at: string | null;
  last_seq: string;
  last_direction: 'in' | 'out';
  last_status: string;
  last_content: unknown;
  last_at: string;
  unread: number;
};

/** One line of text for a message, for the conversation list. */
function preview(content: unknown): string {
  const c = content as {
    kind?: string;
    text?: string;
    ref?: string;
    comment?: unknown;
    story?: { kind?: string };
    attachments?: InboundAttachment[];
    message?: { parts?: { type: string; text?: string; name?: string }[] };
    publicReplyTo?: string;
  };
  if (c.kind === 'in') {
    const attached = c.attachments?.[0] && attachmentLine(c.attachments[0]);
    if (c.comment) return `Commented: ${c.text ?? ''}`;
    if (c.story?.kind === 'mention') return 'Mentioned you in their story';
    if (c.story?.kind === 'reply')
      return `Replied to your story: ${c.text ?? attached ?? '(a photo or sticker)'}`;
    return c.text ?? attached ?? (c.ref ? `Opened a link (${c.ref})` : '(a photo or attachment)');
  }
  const parts = c.message?.parts ?? [];
  const text = parts.find((p) => p.type === 'text')?.text;
  const shown =
    text ?? (parts[0]?.type === 'file' ? `📄 ${parts[0].name}` : parts[0] ? '(a photo)' : '');
  return c.publicReplyTo ? `Replied under the comment: ${shown}` : shown;
}

const SUGGEST_SYSTEM = `You draft replies to Instagram DMs for a small business or creator. Write the next message the business should send: plain text, usually one to three short sentences, warm and natural, in the same language and tone as the conversation. Answer what they last asked. Don't promise anything the conversation and notes don't support; where you'd need a detail you don't have (a price, a date, a link), put a placeholder in [square brackets] for the person to fill in. Skip greetings in the middle of a conversation. Reply with only the message.`;

export const inboxRoutes =
  ({ db, runtime, config }: RouteDeps): FastifyPluginAsync =>
  async (app) => {
    app.addHook('preHandler', requireWorkspace);

    /**
     * The latest real-channel message per contact, with unread counts for this teammate. Snoozed
     * means hidden until a time that hasn't come; once it has, the conversation sorts as if it
     * had just come in. Only the ones on channels this teammate sees.
     */
    const conversations = (workspaceId: string, userId: string, seen: Seen) => sql`
      select c.id, c.first_name, c.last_name, c.email, c.conversation_status, c.assigned_user_id,
        c.automation_paused_at, c.automation_resume_at, c.snoozed_until,
        coalesce(c.snoozed_until > now(), false) as snoozed,
        (select array_agg(t.name order by lower(t.name)) from contact_tags ct
          join tags t on t.id = ct.tag_id where ct.contact_id = c.id) as tags,
        (select array_agg(ct.tag_id) from contact_tags ct where ct.contact_id = c.id) as tag_ids,
        (select ci.username from contact_identities ci
          where ci.contact_id = c.id and ci.username is not null limit 1) as username,
        (select ci.channel from contact_identities ci
          where ci.contact_id = c.id and ci.channel <> 'simulator' limit 1) as channel,
        (select ci.account_ref from contact_identities ci
          where ci.contact_id = c.id and ci.channel <> 'simulator' limit 1) as account_ref,
        (select floor(extract(epoch from ca.updated_at))::bigint from contact_avatars ca
          where ca.contact_id = c.id) as avatar_version,
        lm.seq as last_seq, lm.direction as last_direction, lm.status as last_status,
        lm.content as last_content, lm.created_at as last_at,
        case when c.snoozed_until <= now() then greatest(lm.created_at, c.snoozed_until)
          else lm.created_at end as sort_at,
        (select count(*)::int from messages m
          where m.contact_id = c.id and m.direction = 'in' and m.channel <> 'simulator'
            and m.seq > coalesce(r.last_read_seq, 0)) as unread
      from contacts c
      join lateral (
        select seq, direction, status, content, created_at from messages m
        where m.contact_id = c.id and m.channel <> 'simulator'
        order by m.created_at desc, m.seq desc limit 1
      ) lm on true
      left join conversation_reads r on r.contact_id = c.id and r.user_id = ${userId}
      where c.workspace_id = ${workspaceId} and ${seesContact(sql`c.id`, seen)}`;

    const viewFilter = (view: View, userId: string) => {
      switch (view) {
        case 'open':
          return sql`conversation_status = 'open' and not snoozed`;
        case 'unread':
          return sql`unread > 0 and conversation_status = 'open' and not snoozed`;
        case 'mine':
          return sql`assigned_user_id = ${userId} and conversation_status = 'open' and not snoozed`;
        case 'bot':
          return sql`conversation_status = 'bot'`;
        case 'attention':
          return sql`automation_paused_at is not null`;
        case 'snoozed':
          return sql`snoozed and conversation_status = 'open'`;
        case 'closed':
          return sql`conversation_status = 'closed'`;
        case 'all':
          return sql`true`;
      }
    };

    app.get('/inbox', async (req) => {
      const { user, workspace } = who(req);
      const q = z
        .object({
          view: z.enum(VIEWS).default('open'),
          q: z.string().trim().max(200).optional(),
          /** A tag's id: only contacts with it. */
          tag: z.uuid().optional(),
          channel: z.enum(['instagram', 'facebook']).optional(),
          /** Connected accounts' ids (Instagram accounts' or Pages'): only their conversations. */
          account: accountIdsParam,
          limit: z.coerce.number().int().min(1).max(200).default(60),
        })
        .parse(req.query);
      const base = conversations(workspace.id, user.id, workspace.accounts);
      const accounts = await accountNamer(db, workspace.id, workspace.accounts);
      const like = q.q ? `%${q.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : undefined;
      const search = like
        ? sql`(coalesce(first_name, '') || ' ' || coalesce(last_name, '') || ' ' ||
            coalesce(username, '') || ' ' || coalesce(email, '')) ilike ${like}`
        : sql`true`;
      // A label, channel or account narrows the counts too, so the tabs say what's in that slice.
      const slice = sql`${q.tag ? sql`${q.tag}::uuid = any(tag_ids)` : sql`true`} and ${
        q.channel ? sql`channel = ${q.channel}` : sql`true`
      } and ${q.account.length ? inAccounts(sql`account_ref`, q.account) : sql`true`}`;
      const [rows, counts] = await Promise.all([
        // Whether we sent them a link button, and whether they tapped one (counted on the way).
        db.execute<Row & { sent_link: boolean; tapped_link: boolean }>(sql`select conv.*,
            exists (select 1 from messages m where m.contact_id = conv.id and m.direction = 'out'
              and m.content -> 'message' -> 'buttons' @> '[{"kind": "url"}]') as sent_link,
            exists (select 1 from link_taps t join messages m on m.id = t.message_id
              where m.contact_id = conv.id) as tapped_link
          from (${base}) conv
          where ${viewFilter(q.view, user.id)} and ${slice} and ${search}
          order by sort_at desc limit ${q.limit}`),
        db.execute<Record<View, number>>(sql`select
            count(*) filter (where ${viewFilter('open', user.id)})::int as open,
            count(*) filter (where ${viewFilter('unread', user.id)})::int as unread,
            count(*) filter (where ${viewFilter('mine', user.id)})::int as mine,
            count(*) filter (where ${viewFilter('bot', user.id)})::int as bot,
            count(*) filter (where ${viewFilter('attention', user.id)})::int as attention,
            count(*) filter (where ${viewFilter('snoozed', user.id)})::int as snoozed,
            count(*) filter (where ${viewFilter('closed', user.id)})::int as closed,
            count(*)::int as all
          from (${base}) conv where ${slice}`),
      ]);
      return {
        conversations: rows.rows.map((r) => ({
          contactId: r.id,
          firstName: r.first_name,
          lastName: r.last_name,
          email: r.email,
          username: r.username,
          channel: r.channel,
          /** The account of ours they talk to, when there's more than one. */
          account: accounts.of(r.account_ref),
          avatarVersion: r.avatar_version === null ? null : Number(r.avatar_version),
          status: r.conversation_status,
          assignedUserId: r.assigned_user_id,
          snoozedUntil: iso(r.snoozed_until),
          /** Its snooze ran out before they wrote again (and nobody has opened it since). */
          backFromSnooze: Boolean(r.snoozed_until && !r.snoozed),
          tags: r.tags ?? [],
          automationPausedAt: iso(r.automation_paused_at),
          automationResumeAt: iso(r.automation_resume_at),
          last: {
            direction: r.last_direction,
            status: r.last_status,
            text: preview(r.last_content).slice(0, 160),
            byPerson: Boolean((r.last_content as { byPerson?: boolean }).byPerson),
            at: iso(r.last_at),
          },
          unread: r.unread,
          /** null: we never sent them a link button. */
          tappedLink: r.sent_link || r.tapped_link ? r.tapped_link : null,
        })),
        counts: counts.rows[0],
        /** For filtering by account: only when there's more than one. */
        accounts: accounts.accounts,
      };
    });

    /** For the nav badge: open conversations with something unread. */
    app.get('/inbox/summary', async (req) => {
      const { user, workspace } = who(req);
      const result = await db.execute<{ n: number }>(sql`select count(*)::int as n
        from (${conversations(workspace.id, user.id, workspace.accounts)}) conv
        where unread > 0 and conversation_status = 'open' and not snoozed`);
      return { unread: result.rows[0]?.n ?? 0 };
    });

    const contactIn = async (workspace: RequestWorkspace, id: string) => {
      const [c] = await db
        .select()
        .from(contacts)
        .where(and(eq(contacts.id, id), eq(contacts.workspaceId, workspace.id)));
      if (!c) throw notFound('Conversation');
      await mustSeeContact(db, workspace, id);
      return c;
    };

    app.get('/inbox/:id', async (req) => {
      const { workspace } = who(req);
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const c = await contactIn(workspace, id);
      const [found, rows, notes, team, avatar, snapshot, accounts] = await Promise.all([
        db
          .select({
            channel: contactIdentities.channel,
            username: contactIdentities.username,
            followsUs: contactIdentities.followsUs,
            accountRef: contactIdentities.accountRef,
          })
          .from(contactIdentities)
          .where(
            and(eq(contactIdentities.contactId, id), ne(contactIdentities.channel, 'simulator')),
          ),
        db
          .select()
          .from(messages)
          .where(and(eq(messages.contactId, id), ne(messages.channel, 'simulator')))
          .orderBy(desc(messages.seq))
          .limit(200),
        db
          .select({ id: contactEvents.id, data: contactEvents.data, at: contactEvents.createdAt })
          .from(contactEvents)
          .where(and(eq(contactEvents.contactId, id), eq(contactEvents.type, 'note')))
          .orderBy(asc(contactEvents.createdAt))
          .limit(100),
        db
          .select({
            id: users.id,
            firstName: users.firstName,
            lastName: users.lastName,
            email: users.email,
            role: workspaceMembers.role,
            accounts: workspaceMembers.accounts,
          })
          .from(workspaceMembers)
          .innerJoin(users, eq(users.id, workspaceMembers.userId))
          .where(eq(workspaceMembers.workspaceId, workspace.id)),
        db.execute<{
          v: string | null;
        }>(sql`select floor(extract(epoch from updated_at))::bigint as v
          from contact_avatars where contact_id = ${id}`),
        db.transaction((tx) => loadSnapshot(tx, id, 'inbox')),
        accountNamer(db, workspace.id, workspace.accounts),
      ]);
      // Which of our accounts each identity talks to, by name (when there's more than one).
      const identities = found.map(({ accountRef, ...i }) => ({
        ...i,
        account: accounts.of(accountRef),
      }));
      const names = new Map(
        team.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email]),
      );
      const lastDm = rows.find(
        (m) => m.direction === 'in' && !(m.content as { comment?: unknown }).comment,
      );
      return {
        contact: {
          id: c.id,
          firstName: c.firstName,
          lastName: c.lastName,
          email: c.email,
          avatarVersion: avatar.rows[0]?.v ? Number(avatar.rows[0].v) : null,
          status: c.conversationStatus,
          assignedUserId: c.assignedUserId,
          automationPausedAt: c.automationPausedAt,
          automationResumeAt: c.automationResumeAt,
          /** Only while it's still ahead. */
          snoozedUntil: c.snoozedUntil && c.snoozedUntil > new Date() ? c.snoozedUntil : null,
          tags: snapshot.tags,
          /** Their fields by key, for filling in a saved reply's {{variables}}. */
          fields: snapshot.fields,
        },
        identities,
        /** Instagram replies are only allowed within 24 hours of their last DM. */
        replyWindowEndsAt: lastDm ? new Date(lastDm.createdAt.getTime() + DAY) : null,
        /** Web chat has no window: the visitor sees a reply whenever they're back on the site. */
        alwaysOpen: identities[0]?.channel === 'webchat',
        messages: rows.reverse().map((m) => {
          const content = m.content as {
            kind: string;
            sentBy?: string;
            byPerson?: boolean;
            imported?: boolean;
            privateReplyTo?: string;
            publicReplyTo?: string;
          };
          return {
            id: m.id,
            seq: m.seq,
            direction: m.direction,
            status: m.status,
            error: m.error,
            /** Waiting out Meta's rate limit: when it tries again. */
            retryAt: m.status === 'queued' ? m.retryAt : null,
            at: m.createdAt,
            content: m.content,
            by:
              m.direction === 'in'
                ? 'them'
                : content.imported
                  ? 'Before Switchboard'
                  : content.byPerson
                    ? (content.sentBy && names.get(content.sentBy)) || 'You (in Instagram)'
                    : 'Automation',
          };
        }),
        notes: notes.map((n) => ({
          id: n.id,
          text: String((n.data as { text?: string }).text ?? ''),
          by: names.get(String((n.data as { by?: string }).by)) ?? 'Someone',
          at: n.at,
        })),
        /** Who it can be given to: the teammates who see one of its channels. */
        team: team
          .filter((u) => u.role === 'owner' || found.some((i) => seesIdentity(u.accounts, i)))
          .map((u) => ({ id: u.id, name: names.get(u.id) ?? u.email })),
      };
    });

    /** Marks everything up to now as read, for this teammate. */
    app.post('/inbox/:id/read', async (req) => {
      const { user, workspace } = who(req);
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      await contactIn(workspace, id);
      const [last] = await db
        .select({ seq: sql<string>`max(${messages.seq})` })
        .from(messages)
        .where(eq(messages.contactId, id));
      const seq = Number(last?.seq ?? 0);
      await db
        .insert(conversationReads)
        .values({ userId: user.id, contactId: id, lastReadSeq: seq })
        .onConflictDoUpdate({
          target: [conversationReads.userId, conversationReads.contactId],
          set: {
            lastReadSeq: sql`greatest(${conversationReads.lastReadSeq}, ${seq})`,
            updatedAt: new Date(),
          },
        });
      // Seen after its snooze ran out: it's an ordinary conversation again.
      await db
        .update(contacts)
        .set({ snoozedUntil: null, snoozedBy: null })
        .where(and(eq(contacts.id, id), lte(contacts.snoozedUntil, new Date())));
      return { ok: true };
    });

    /**
     * A reply typed here. It goes out like a flow's message (same channel rules: Instagram's
     * 24-hour window), and once sent pauses automation like a reply from the Instagram app.
     */
    app.post('/inbox/:id/reply', async (req, reply) => {
      const { user, workspace } = who(req);
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const { text } = z.object({ text: z.string().trim().min(1).max(1000) }).parse(req.body);
      await contactIn(workspace, id);
      const [identity] = await db
        .select({ channel: contactIdentities.channel })
        .from(contactIdentities)
        .where(and(eq(contactIdentities.contactId, id), ne(contactIdentities.channel, 'simulator')))
        .limit(1);
      if (!identity) return reply.code(409).send({ error: 'no_channel' });
      const [queued] = await db
        .insert(messages)
        .values({
          workspaceId: workspace.id,
          contactId: id,
          channel: identity.channel,
          direction: 'out',
          status: 'queued',
          content: {
            kind: 'out',
            message: { parts: [{ type: 'text', text }], buttons: [], quickReplies: [] },
            payloads: {},
            byPerson: true,
            sentBy: user.id,
          },
        })
        .returning({ id: messages.id });
      if (!queued) throw new Error('message insert returned no row');
      await deliver(runtime, [queued.id]);
      const [sent] = await db.select().from(messages).where(eq(messages.id, queued.id));
      if (sent?.status === 'sent')
        await db.transaction(async (tx) => {
          await lockContact(tx, id);
          await tx
            .update(contacts)
            .set({ snoozedUntil: null, snoozedBy: null })
            .where(eq(contacts.id, id));
          const until = await pauseForPerson(tx, id, new Date());
          await recordEvent(tx, workspace.id, id, 'person_replied', {
            by: user.id,
            via: 'inbox',
            pausedUntil: until?.toISOString() ?? null,
          });
        });
      return { message: { id: sent?.id, status: sent?.status, error: sent?.error } };
    });

    const update = (workspace: RequestWorkspace, id: string, fn: (tx: Tx) => Promise<void>) =>
      db.transaction(async (tx) => {
        await lockContact(tx, id);
        const [c] = await tx
          .select({ id: contacts.id })
          .from(contacts)
          .where(and(eq(contacts.id, id), eq(contacts.workspaceId, workspace.id)));
        if (!c) throw notFound('Conversation');
        await mustSeeContact(tx, workspace, id);
        await fn(tx);
      });

    app.post('/inbox/:id/status', async (req) => {
      const { user, workspace } = who(req);
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const { status } = z.object({ status: z.enum(['open', 'closed']) }).parse(req.body);
      await update(workspace, id, async (tx) => {
        await tx
          .update(contacts)
          .set({
            conversationStatus: status,
            ...(status === 'closed' ? { snoozedUntil: null, snoozedBy: null } : {}),
            updatedAt: new Date(),
          })
          .where(eq(contacts.id, id));
        await recordEvent(tx, workspace.id, id, `conversation_${status}`, { by: user.id });
      });
      return { ok: true };
    });

    /**
     * Out of the open views until a time (or null: back now). A new message from them brings it
     * back sooner. Whoever snoozed it is told when it's back (or its assignee, if it has one).
     */
    app.post('/inbox/:id/snooze', async (req) => {
      const { user, workspace } = who(req);
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const { until } = z
        .object({
          until: z.iso
            .datetime({ offset: true })
            .transform((v) => new Date(v))
            .refine((d) => d.getTime() > Date.now(), 'Pick a time that hasn’t passed.')
            .refine((d) => d.getTime() < Date.now() + 366 * DAY, 'Pick a time within a year.')
            .nullable(),
        })
        .parse(req.body);
      await update(workspace, id, async (tx) => {
        await tx
          .update(contacts)
          .set({
            snoozedUntil: until,
            snoozedBy: until ? user.id : null,
            ...(until ? { conversationStatus: 'open' as const } : {}),
            updatedAt: new Date(),
          })
          .where(eq(contacts.id, id));
        await recordEvent(tx, workspace.id, id, until ? 'conversation_snoozed' : 'snooze_ended', {
          by: user.id,
          ...(until ? { until: until.toISOString() } : {}),
        });
      });
      return { ok: true, snoozedUntil: until };
    });

    app.post('/inbox/:id/assign', async (req) => {
      const { user, workspace } = who(req);
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const { userId } = z.object({ userId: z.uuid().nullable() }).parse(req.body);
      if (userId) {
        const [member] = await db
          .select({ role: workspaceMembers.role, accounts: workspaceMembers.accounts })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, workspace.id),
              inArray(workspaceMembers.userId, [userId]),
            ),
          );
        if (!member) throw notFound('Teammate');
        if (member.role !== 'owner' && member.accounts !== null) {
          const sees = await db.execute<{ ok: boolean }>(
            sql`select ${seesContact(sql`${id}::uuid`, member.accounts)} as ok`,
          );
          if (!sees.rows[0]?.ok)
            throw conflict('They don’t see this conversation’s channel (Settings → Team).');
        }
      }
      await update(workspace, id, async (tx) => {
        await tx
          .update(contacts)
          // Given to someone, it's a person's now: Open (and in their Mine).
          .set({
            assignedUserId: userId,
            ...(userId ? { conversationStatus: 'open' as const } : {}),
            updatedAt: new Date(),
          })
          .where(eq(contacts.id, id));
        await recordEvent(tx, workspace.id, id, 'conversation_assigned', {
          by: user.id,
          to: userId,
        });
      });
      // Tell the teammate it's theirs (not when you take it yourself).
      if (userId && userId !== user.id)
        runtime.notify?.({
          workspaceId: workspace.id,
          contactId: id,
          channel: 'inbox',
          kind: 'assigned',
          userId,
          text: `${user.name} gave you this conversation.`,
        });
      return { ok: true };
    });

    /**
     * Drafts the next reply with the workspace's AI, from the conversation and the team's notes.
     * Only a draft: it fills the reply box, and a person edits and sends it.
     */
    app.post('/inbox/:id/suggest', async (req, reply) => {
      const { user, workspace } = who(req);
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const c = await contactIn(workspace, id);
      const ai = await workspaceAi(db, config.appSecret, workspace.id);
      if (!ai) return reply.code(409).send({ error: 'Set up AI in Settings → AI first.' });
      const [ws] = await db
        .select({ name: workspaces.name })
        .from(workspaces)
        .where(eq(workspaces.id, workspace.id));
      const [rows, notes] = await Promise.all([
        db
          .select()
          .from(messages)
          .where(and(eq(messages.contactId, id), ne(messages.channel, 'simulator')))
          .orderBy(desc(messages.seq))
          .limit(30),
        db
          .select({ data: contactEvents.data })
          .from(contactEvents)
          .where(and(eq(contactEvents.contactId, id), eq(contactEvents.type, 'note')))
          .orderBy(desc(contactEvents.createdAt))
          .limit(10),
      ]);
      if (rows.length === 0)
        return reply.code(409).send({ error: 'There’s nothing to reply to yet.' });
      const name = [c.firstName, c.lastName].filter(Boolean).join(' ') || 'them';
      const transcript = rows
        .reverse()
        .map((m) => {
          const who =
            m.direction === 'in'
              ? name
              : (m.content as { byPerson?: boolean }).byPerson
                ? 'Us'
                : 'Us (automated)';
          return `${who}: ${preview(m.content)}${m.status === 'failed' || m.status === 'blocked' ? ' [not delivered]' : ''}`;
        })
        .join('\n');
      const noteText = notes
        .map((n) => `- ${String((n.data as { text?: string }).text ?? '')}`)
        .join('\n');
      try {
        const { text, usage } = await plainText(ai, {
          system: SUGGEST_SYSTEM,
          prompt: `The business: ${ws?.name ?? 'this account'}.\n${noteText ? `Team notes about this person:\n${noteText}\n` : ''}\nThe conversation so far, oldest first:\n${transcript}\n\nDraft our next message to ${name}.`,
          maxTokens: 4000,
          // Someone is waiting on the button, behind a proxy that gives up at 100 seconds.
          timeoutMs: 40_000,
        });
        await recordUsage(db, { workspaceId: workspace.id, userId: user.id }, usage);
        if (!text)
          return reply.code(502).send({ error: 'The AI didn’t suggest anything this time.' });
        return { text };
      } catch (err) {
        return reply.code(502).send({ error: aiErrorText(err) });
      }
    });

    /** An internal note on the conversation: teammates see it, the contact never does. */
    app.post('/inbox/:id/note', async (req) => {
      const { user, workspace } = who(req);
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const { text } = z.object({ text: z.string().trim().min(1).max(2000) }).parse(req.body);
      await update(workspace, id, (tx) =>
        recordEvent(tx, workspace.id, id, 'note', { text, by: user.id }),
      );
      return { ok: true };
    });
  };
