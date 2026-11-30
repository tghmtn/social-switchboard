import { and, eq, isNotNull, min, ne, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import {
  contactEvents,
  contactIdentities,
  contacts,
  type InboundContent,
  type InboundStory,
  instagramAccounts,
  messages,
  type OutboundContent,
} from '../db/schema';
import { findOrCreateContact, lockContact } from '../runtime/contacts';
import { historyAttachments, sentMessage } from './attachments';
import { type Conversation, conversations, type HistoryMessage, userProfile } from './graph';
import { newContactProfile, saveAvatar, saveProfile } from './profiles';
import { decryptOptional } from './settings';

// Brings an Instagram account's recent DMs into the inbox from Meta's conversations API: the
// conversations it had before Switchboard was connected (ManyChat's, say). Meta shows only a
// conversation's 20 most recent messages in full, so a long thread arrives cut short. What comes
// in reads as history: it never counts as unread, sorts before anything Switchboard received
// itself, and a new contact arrives closed, reopening when they next write.
// Run with: docker compose exec app node dist/cli.js import-history <username> [days]

const DAY = 24 * 3_600_000;
/**
 * A message Switchboard received is stamped when it was handled, which can be a while after
 * Instagram's own time for it (a retried delivery), so history stops this far short of it.
 */
const LIVE_LAG = 10 * 60_000;

/**
 * Imported messages take seqs below zero, in time order, so they sort before live messages
 * (which count up from 1) and stay below every teammate's last-read mark.
 */
const historySeq = (at: Date) => at.getTime() - 4_000_000_000_000;

type Deps = {
  db: Db;
  appSecret: string;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};
type Account = typeof instagramAccounts.$inferSelect;

function story(m: HistoryMessage): InboundStory | undefined {
  const reply = m.story?.reply_to;
  const mention = m.story?.mention;
  if (reply) return { kind: 'reply', id: reply.id, url: reply.link || undefined };
  if (mention) return { kind: 'mention', id: mention.id, url: mention.link || undefined };
  return undefined;
}

function contentOf(m: HistoryMessage, account: Account): InboundContent | OutboundContent {
  const attachments = historyAttachments(m);
  if (m.from?.id === account.igUserId)
    return {
      kind: 'out',
      message: sentMessage(m.message, attachments),
      payloads: {},
      imported: true,
    };
  const replied = story(m);
  return {
    kind: 'in',
    text: m.message || undefined,
    ...(replied ? { story: replied } : {}),
    ...(attachments.length ? { attachments } : {}),
    imported: true,
  };
}

/** One conversation's messages since `since`, kept only where Switchboard has nothing yet. */
async function importConversation(
  deps: Deps,
  account: Account,
  token: string,
  c: Conversation,
  since: number,
) {
  const igsid = c.participants?.data?.find((p) => p.id !== account.igUserId)?.id;
  const username = c.participants?.data?.find((p) => p.id === igsid)?.username;
  const wanted = (c.messages?.data ?? [])
    .filter((m) => Date.parse(m.created_time) >= since)
    .sort((a, b) => Date.parse(a.created_time) - Date.parse(b.created_time));
  if (!igsid || wanted.length === 0) return { messages: 0, isNew: false };

  const host = account.apiHost === 'facebook' ? 'facebook' : 'instagram';
  const [known] = await deps.db
    .select({ contactId: contactIdentities.contactId })
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.workspaceId, account.workspaceId),
        eq(contactIdentities.channel, 'instagram'),
        eq(contactIdentities.externalId, igsid),
      ),
    );
  // A new face gets their name and picture, as when they message (instagram/events.ts).
  const profile = known ? undefined : await userProfile(token, igsid, host);

  const result = await deps.db.transaction(async (tx) => {
    const { contactId, isNew } = await findOrCreateContact(
      tx,
      account.workspaceId,
      'instagram',
      igsid,
      { username, ...newContactProfile(profile), accountRef: account.igUserId },
    );
    await lockContact(tx, contactId);
    // Only what came before Switchboard's own record of them, so nothing arrives twice.
    const [first] = await tx
      .select({ at: min(messages.createdAt) })
      .from(messages)
      .where(and(eq(messages.contactId, contactId), ne(messages.channel, 'simulator')));
    const kept = await tx
      .select({ id: messages.externalId })
      .from(messages)
      .where(and(eq(messages.contactId, contactId), isNotNull(messages.externalId)));
    const ids = new Set(kept.map((k) => k.id));
    const before = first?.at ? first.at.getTime() - LIVE_LAG : Number.POSITIVE_INFINITY;
    const fresh = wanted.filter((m) => Date.parse(m.created_time) < before && !ids.has(m.id));
    for (const m of fresh) {
      const at = new Date(m.created_time);
      const content = contentOf(m, account);
      const out = content.kind === 'out';
      await tx.execute(sql`
        insert into messages (seq, workspace_id, contact_id, channel, direction, status, content,
          external_id, created_at, sent_at)
        overriding system value
        values (${historySeq(at)}, ${account.workspaceId}, ${contactId}, 'instagram',
          ${out ? 'out' : 'in'}, ${out ? 'sent' : 'received'}, ${JSON.stringify(content)}::jsonb,
          ${m.id}, ${at}, ${out ? at : null})`);
    }
    const start = fresh[0];
    if (isNew && start) {
      // They go back as far as their history does, read and closed.
      const firstAt = new Date(start.created_time);
      const lastIn = fresh.filter((m) => m.from?.id !== account.igUserId).at(-1);
      await tx
        .update(contacts)
        .set({
          createdAt: firstAt,
          lastSeenAt: lastIn ? new Date(lastIn.created_time) : null,
          conversationStatus: 'closed',
        })
        .where(eq(contacts.id, contactId));
      await tx
        .update(contactEvents)
        .set({ createdAt: firstAt })
        .where(
          and(eq(contactEvents.contactId, contactId), eq(contactEvents.type, 'contact_created')),
        );
    }
    return { messages: fresh.length, isNew };
  });
  if (profile) {
    await saveProfile(deps.db, account.workspaceId, igsid, profile);
    await saveAvatar(deps.db, account.workspaceId, igsid, profile.profile_pic);
  }
  return result;
}

/** Brings in the account's conversations from the last `days` days. Safe to run again. */
export async function importHistory(deps: Deps, accountId: string, days: number) {
  const [account] = await deps.db
    .select()
    .from(instagramAccounts)
    .where(eq(instagramAccounts.id, accountId));
  if (!account) throw new Error('No such Instagram account.');
  const token = decryptOptional(deps.appSecret, account.accessTokenEnc);
  if (!token) throw new Error(`No token for @${account.username}: reconnect it on Channels.`);
  const host = account.apiHost === 'facebook' ? 'facebook' : 'instagram';
  const since = Date.now() - days * DAY;
  const totals = { conversations: 0, newContacts: 0, messages: 0, failed: 0 };
  let after: string | undefined;
  do {
    const page = await conversations(token, account.igUserId, host, after);
    for (const c of page.conversations) {
      // Most recently active first: the rest are older still.
      if (Date.parse(c.updated_time) < since) return totals;
      try {
        const done = await importConversation(deps, account, token, c, since);
        totals.conversations++;
        totals.messages += done.messages;
        if (done.isNew) totals.newContacts++;
        if (totals.conversations % 25 === 0) deps.log?.('history import', totals);
      } catch (err) {
        totals.failed++;
        deps.log?.('history import: a conversation failed', {
          conversation: c.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    after = page.after;
  } while (after);
  return totals;
}
