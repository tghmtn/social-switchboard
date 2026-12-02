import { matchCommentTrigger } from '@social-switchboard/flow';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { contactIdentities, flows, messages, runs, triggers, webhookEvents } from '../db/schema';
import { type MediaComment, mediaComments, recentMedia } from './graph';
import { postAccountsOf } from './owners';
import { connectedAccounts } from './settings';

// People who commented before an automation was there, or while it was off. Instagram allows a
// private reply to a comment for 7 days, so they can still get what a new commenter gets: their
// comments go through the normal pipeline as if they'd just arrived.

const DAY = 24 * 3600_000;
/** Instagram's 7 days for a private reply, less a margin so a reply that waits isn't too late. */
const WINDOW_MS = 7 * DAY - 2 * 3600_000;
/** At most this many people a go, so one click can't use up Meta's hourly limit on its own. */
export const MAX_PEOPLE = 150;
/** 50 comments a page. */
const MAX_PAGES = 40;
/** The posts an "any post" trigger looks back over. */
const RECENT_POSTS_MS = 30 * DAY;

export type EarlierComment = {
  commentId: string;
  mediaId: string;
  /** The account the post is on. */
  accountId: string;
  text: string;
  from: { id: string; username?: string };
  at: string;
};

export type Earlier = {
  /** People to answer now, oldest comment first (their time runs out first). */
  due: EarlierComment[];
  /** People past MAX_PEOPLE, for another go. */
  more: number;
  /** Already answered by this automation. */
  answered: number;
  /** Commented too long ago for Instagram to allow a private reply. */
  tooOld: number;
  posts: number;
  /** Why it can't be done. */
  problem?: string;
};

const none = (problem: string): Earlier => ({
  due: [],
  more: 0,
  answered: 0,
  tooOld: 0,
  posts: 0,
  problem,
});

/** Who commented earlier and would get this trigger's automation now. Undefined: no such trigger. */
export async function earlierComments(
  db: Db,
  appSecret: string,
  workspaceId: string,
  triggerId: string,
  now = new Date(),
): Promise<Earlier | undefined> {
  const [row] = await db
    .select({
      id: triggers.id,
      config: triggers.config,
      channels: triggers.channels,
      accounts: triggers.accounts,
      enabled: triggers.enabled,
      published: flows.publishedVersionId,
      disabledAt: flows.disabledAt,
    })
    .from(triggers)
    .innerJoin(flows, eq(flows.id, triggers.flowId))
    .where(and(eq(triggers.id, triggerId), eq(triggers.workspaceId, workspaceId)));
  if (!row) return undefined;
  const config = row.config;
  if (config.type !== 'comment') return none('Only a comment trigger can answer earlier comments.');
  if (row.channels?.length && !row.channels.includes('instagram'))
    return none('This works for Instagram comments only.');
  if (!row.published) return none('Publish the automation first, so there’s something to send.');
  if (row.disabledAt) return none('Turn the automation on first.');
  if (!row.enabled) return none('Turn this trigger on first.');

  const accounts = await connectedAccounts(db, appSecret, workspaceId);
  const [first] = accounts;
  if (!first) return none('Connect Instagram first.');

  // The posts to look at, each with the account it's on.
  const posts: { mediaId: string; account: typeof first }[] = [];
  if (config.mediaIds.length) {
    const owners =
      accounts.length > 1
        ? await postAccountsOf(db, appSecret, workspaceId, config.mediaIds)
        : new Map<string, string>();
    for (const mediaId of config.mediaIds)
      posts.push({
        mediaId,
        account: accounts.find((a) => a.igUserId === owners.get(mediaId)) ?? first,
      });
  } else {
    // Only the accounts it listens on.
    for (const account of accounts.filter(
      (a) => !row.accounts?.length || row.accounts.includes(a.igUserId),
    )) {
      const { media } = await recentMedia(account.token, account.host, account.igUserId);
      for (const m of media)
        if (m.timestamp && now.getTime() - Date.parse(m.timestamp) < RECENT_POSTS_MS)
          posts.push({ mediaId: m.id, account });
    }
  }

  // Every live comment trigger, as a new comment would see them: a comment goes to whichever
  // one takes it, which isn't always this one.
  const live = await db
    .select({
      id: triggers.id,
      config: triggers.config,
      channels: triggers.channels,
      accounts: triggers.accounts,
    })
    .from(triggers)
    .innerJoin(flows, eq(flows.id, triggers.flowId))
    .where(
      and(
        eq(triggers.workspaceId, workspaceId),
        eq(triggers.enabled, true),
        isNull(flows.archivedAt),
        isNull(flows.disabledAt),
        isNotNull(flows.publishedVersionId),
      ),
    )
    .orderBy(asc(triggers.position), asc(triggers.createdAt));

  const found: EarlierComment[] = [];
  let tooOld = 0;
  for (const { mediaId, account } of posts) {
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let comments: MediaComment[];
      try {
        ({ comments, after } = await mediaComments(account.token, account.host, mediaId, after));
      } catch {
        break; // deleted, or not readable: nothing to answer there
      }
      let recent = false;
      for (const c of comments) {
        const from = c.from?.id;
        if (!from || from === account.igUserId || !c.timestamp) continue;
        const taken = matchCommentTrigger(live, {
          channel: 'instagram',
          text: c.text ?? '',
          mediaId,
          accountRef: account.igUserId,
        });
        if (taken?.id !== row.id) continue;
        if (now.getTime() - Date.parse(c.timestamp) > WINDOW_MS) {
          tooOld++;
          continue;
        }
        recent = true;
        found.push({
          commentId: c.id,
          mediaId,
          accountId: account.igUserId,
          text: c.text ?? '',
          from: { id: from, username: c.from?.username ?? c.username },
          at: c.timestamp,
        });
      }
      // Newest first: a page with nothing recent means the rest is older still.
      if (
        !after ||
        (!recent &&
          comments.every((c) => c.timestamp && now.getTime() - Date.parse(c.timestamp) > WINDOW_MS))
      )
        break;
    }
  }

  // Already answered: a private reply went to that comment, or (once per person) this
  // automation already started for them. Or it's queued from an earlier go.
  const ids = found.map((c) => c.commentId);
  const replied = new Set(
    ids.length
      ? (
          await db
            .select({ id: sql<string>`${messages.content} ->> 'privateReplyTo'` })
            .from(messages)
            .where(
              and(
                eq(messages.workspaceId, workspaceId),
                inArray(sql`${messages.content} ->> 'privateReplyTo'`, ids),
              ),
            )
        ).map((r) => r.id)
      : [],
  );
  const pending = new Set(
    (
      await db
        .select({
          id: sql<string>`${webhookEvents.payload} -> 'entry' -> 0 -> 'changes' -> 0 -> 'value' ->> 'id'`,
        })
        .from(webhookEvents)
        .where(and(isNull(webhookEvents.processedAt), eq(webhookEvents.source, 'instagram')))
    ).map((r) => r.id),
  );
  const people = [...new Set(found.map((c) => c.from.id))];
  const started = new Set(
    !config.everyComment && people.length
      ? (
          await db
            .selectDistinct({ id: contactIdentities.externalId })
            .from(contactIdentities)
            .innerJoin(runs, eq(runs.contactId, contactIdentities.contactId))
            .where(
              and(
                eq(contactIdentities.workspaceId, workspaceId),
                eq(contactIdentities.channel, 'instagram'),
                inArray(contactIdentities.externalId, people),
                eq(runs.triggerId, row.id),
              ),
            )
        ).map((r) => r.id)
      : [],
  );

  let answered = 0;
  const due = new Map<string, EarlierComment>();
  for (const c of found) {
    if (replied.has(c.commentId) || pending.has(c.commentId) || started.has(c.from.id)) {
      answered++;
      continue;
    }
    // Once per person: their latest comment, the one they'd expect an answer to.
    const key = config.everyComment ? c.commentId : c.from.id;
    const kept = due.get(key);
    if (!kept || Date.parse(c.at) > Date.parse(kept.at)) due.set(key, c);
  }
  const list = [...due.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    due: list.slice(0, MAX_PEOPLE),
    more: Math.max(0, list.length - MAX_PEOPLE),
    answered,
    tooOld,
    posts: posts.length,
  };
}

/** Hands the comments to the webhook pipeline, which answers them like new ones. */
export async function answerEarlier(db: Db, due: EarlierComment[]) {
  if (due.length === 0) return 0;
  const time = Math.floor(Date.now() / 1000);
  await db.insert(webhookEvents).values(
    due.map((c) => ({
      source: 'instagram',
      payload: {
        object: 'instagram',
        entry: [
          {
            id: c.accountId,
            time,
            changes: [
              {
                field: 'comments',
                value: { id: c.commentId, text: c.text, from: c.from, media: { id: c.mediaId } },
              },
            ],
          },
        ],
      },
    })),
  );
  return due.length;
}
