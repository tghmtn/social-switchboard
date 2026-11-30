import { and, eq, inArray, isNotNull, lt, lte } from 'drizzle-orm';
import type { Db } from '../db/client';
import { contacts, type InboundAttachment, messages, sentMessageIds } from '../db/schema';
import {
  findOrCreateContact,
  lockContact,
  pauseForPerson,
  recordEvent,
  TAKEOVER_PAUSE,
} from '../runtime/contacts';
import { attachmentParts } from './attachments';

export { TAKEOVER_PAUSE };

// Human takeover. Instagram echoes every message the account sends, ours and ones typed in the
// Instagram app alike, without saying which app sent it. We remember the id of each message we
// send; an echo we don't recognize is a person replying, and pauses automation for that contact.

/**
 * An echo can arrive before we've saved the id of the message it echoes, so an unknown echo
 * waits this long before it counts as a person. Swappable for tests.
 */
let echoGraceMs = 30_000;
export function setEchoGraceMs(ms: number) {
  echoGraceMs = ms;
}

/** Called right after Instagram accepts a message from us. */
export async function rememberSent(db: Db, workspaceId: string, externalId: string) {
  await db.insert(sentMessageIds).values({ workspaceId, externalId }).onConflictDoNothing();
}

export async function sentByUs(db: Db, externalId: string) {
  const [row] = await db
    .select({ id: sentMessageIds.externalId })
    .from(sentMessageIds)
    .where(eq(sentMessageIds.externalId, externalId));
  return Boolean(row);
}

/** True while an echo we don't recognize might still be ours, its id not saved yet. */
export async function tooSoonToTell(db: Db, receivedAt: Date, echoIds: string[]) {
  if (echoIds.length === 0 || Date.now() - receivedAt.getTime() >= echoGraceMs) return false;
  const known = await db
    .select({ id: sentMessageIds.externalId })
    .from(sentMessageIds)
    .where(inArray(sentMessageIds.externalId, echoIds));
  return known.length < new Set(echoIds).size;
}

/** A person replied from the Instagram app: keep their message and pause automation. */
export async function personReplied(
  db: Db,
  input: {
    workspaceId: string;
    accountRef: string;
    igsid: string;
    mid?: string;
    text?: string;
    /** A photo, shared reel or card they sent along with (or instead of) words. */
    attachments?: InboundAttachment[];
    /** instagram (default) or facebook: the same echo rules apply to Messenger. */
    channel?: string;
  },
) {
  await db.transaction(async (tx) => {
    const { contactId } = await findOrCreateContact(
      tx,
      input.workspaceId,
      input.channel ?? 'instagram',
      input.igsid,
      {
        accountRef: input.accountRef,
      },
    );
    await lockContact(tx, contactId);
    const now = new Date();
    const until = await pauseForPerson(tx, contactId, now);
    const sent = attachmentParts(input.attachments ?? []);
    const parts = input.text
      ? [{ type: 'text' as const, text: input.text }, ...sent.parts]
      : sent.parts;
    await tx.insert(messages).values({
      workspaceId: input.workspaceId,
      contactId,
      channel: input.channel ?? 'instagram',
      direction: 'out',
      status: 'sent',
      sentAt: now,
      externalId: input.mid,
      content: {
        kind: 'out',
        message: {
          parts: parts.length ? parts : [{ type: 'text', text: '(a photo or attachment)' }],
          buttons: sent.buttons,
          quickReplies: [],
        },
        payloads: {},
        byPerson: true,
      },
    });
    await recordEvent(tx, input.workspaceId, contactId, 'person_replied', {
      pausedUntil: until?.toISOString() ?? null,
    });
  });
}

/** Ends person-replied pauses whose time is up. Run by the worker. */
export async function resumeDue(db: Db, now = new Date()) {
  const resumed = await db
    .update(contacts)
    .set({ automationPausedAt: null, automationResumeAt: null, updatedAt: now })
    .where(and(isNotNull(contacts.automationResumeAt), lte(contacts.automationResumeAt, now)))
    .returning({ id: contacts.id, workspaceId: contacts.workspaceId });
  for (const c of resumed)
    await db.transaction((tx) =>
      recordEvent(tx, c.workspaceId, c.id, 'automation_resumed', { automatic: true }),
    );
  return resumed.length;
}

/** Sent ids only matter for the minute their echo takes; keep two days. */
export async function forgetSentIds(db: Db, now = new Date()) {
  await db
    .delete(sentMessageIds)
    .where(lt(sentMessageIds.createdAt, new Date(now.getTime() - 2 * 24 * 3_600_000)));
}
