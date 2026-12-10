import { createECDH } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { encryptSecret } from './crypto';
import { createDb, runMigrations } from './db/client';
import * as schema from './db/schema';
import { setHttp } from './instagram/graph';
import { type Notice, notifier } from './notify';
import { defaultChannels } from './runtime/channels';
import { receive, receiveComment } from './runtime/runtime';
import { wakeSnoozed } from './runtime/snooze';
import { type PushTarget, setWebPushSender, vapidKeys } from './webpush';

// Inbox basics: saved replies, labels and channels as filters, snooze, and Switchboard's own
// notifications on a device (Web Push).

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('inbox basics', () => {
  const base = loadConfig({ NODE_ENV: 'test', PUBLIC_URL: 'https://social.example.test' });
  const config = { ...base, databaseUrl: databaseUrl ?? '' };
  const { db, pool } = createDb(config.databaseUrl);
  let app: FastifyInstance;
  let owner: Record<string, string> = {};
  let ownerId = '';
  let workspaceId = '';
  let setups = 0;
  let sent: { target: PushTarget; payload: Record<string, unknown>; topic?: string }[] = [];
  /** Endpoints the fake push service says are gone. */
  let gone = new Set<string>();

  beforeAll(async () => {
    await runMigrations(db, config.migrationsDir);
    app = await buildApp({ db, config }, false);
    setWebPushSender(async (target, payload, { topic }) => {
      if (gone.has(target.endpoint)) throw Object.assign(new Error('Gone'), { statusCode: 410 });
      sent.push({ target, payload: JSON.parse(payload), topic });
    });
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(async () => {
    sent = [];
    gone = new Set();
    await db.execute(sql`truncate workspaces, users cascade`);
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup',
      remoteAddress: `10.0.4.${++setups}`,
      payload: {
        firstName: 'Todd',
        email: 'owner@example.test',
        password: 'a long enough password',
        workspaceName: 'Test',
      },
    });
    const session = res.cookies.find((c) => c.name === 'ss_session');
    owner = session ? { ss_session: session.value } : {};
    const me = await call<{ user: { id: string }; workspaces: { id: string }[] }>(
      owner,
      'GET',
      '/api/me',
    );
    ownerId = me.body.user.id;
    workspaceId = me.body.workspaces[0]?.id ?? '';
  });

  const call = async <T = Record<string, unknown>>(
    cookies: Record<string, string>,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    headers?: Record<string, string>,
  ) => {
    const res = await app.inject({ method, url, payload, cookies, headers });
    return {
      status: res.statusCode,
      body: (res.body ? res.json() : undefined) as T,
    };
  };

  type Row = {
    contactId: string;
    status: string;
    tappedLink: boolean | null;
    tags: string[];
    snoozedUntil: string | null;
    backFromSnooze: boolean;
  };
  type List = { conversations: Row[]; counts: Record<string, number> };

  const dm = (externalId: string, text: string, channel = 'instagram', notify?: Notice[]) =>
    receive(
      {
        db,
        channels: defaultChannels(),
        notify: notify ? (n) => void notify.push(n) : undefined,
      },
      { workspaceId, channel, externalId, profile: { username: externalId }, text },
    );

  it('keeps saved replies for the team', async () => {
    const made = await call<{ reply: { id: string } }>(owner, 'POST', '/api/saved-replies', {
      title: 'Pricing',
      text: 'Hi {{first_name | there}}! Mugs are $28.',
    });
    expect(made.status).toBe(201);
    await call(owner, 'POST', '/api/saved-replies', { title: 'hours', text: 'Open 9 to 5.' });
    expect((await call(owner, 'POST', '/api/saved-replies', { title: '', text: 'x' })).status).toBe(
      400,
    );

    const list = await call<{ replies: { title: string }[] }>(owner, 'GET', '/api/saved-replies');
    expect(list.body.replies.map((r) => r.title)).toEqual(['hours', 'Pricing']);

    const id = made.body.reply.id;
    const changed = await call<{ reply: { text: string } }>(
      owner,
      'PUT',
      `/api/saved-replies/${id}`,
      { title: 'Pricing', text: 'Mugs are $30.' },
    );
    expect(changed.body.reply.text).toBe('Mugs are $30.');
    expect((await call(owner, 'DELETE', `/api/saved-replies/${id}`)).status).toBe(204);
    expect((await call(owner, 'DELETE', `/api/saved-replies/${id}`)).status).toBe(404);
  });

  it('filters by label and channel, with the counts to match', async () => {
    const { contactId: mugs } = await dm('mug_fan', 'Blue mug?');
    await dm('bowl_fan', 'Any bowls?');
    const { contactId: fb } = await dm('fb-123', 'Hello from Facebook', 'facebook');
    expect(
      (await call(owner, 'POST', `/api/contacts/${mugs}/tags`, { tag: 'Wholesale' })).status,
    ).toBe(200);
    await call(owner, 'POST', `/api/contacts/${fb}/tags`, { tag: 'Wholesale' });
    await call(owner, 'POST', `/api/contacts/${fb}/tags`, { tag: 'VIP' });
    const tags = await call<{ tags: { id: string; name: string }[] }>(owner, 'GET', '/api/tags');
    const wholesale = tags.body.tags.find((t) => t.name === 'Wholesale')?.id ?? '';

    const all = await call<List>(owner, 'GET', '/api/inbox');
    expect(all.body.counts.open).toBe(3);
    expect(all.body.conversations.find((c) => c.contactId === fb)?.tags).toEqual([
      'VIP',
      'Wholesale',
    ]);

    const labelled = await call<List>(owner, 'GET', `/api/inbox?tag=${wholesale}`);
    expect(labelled.body.conversations.map((c) => c.contactId).sort()).toEqual([mugs, fb].sort());
    expect(labelled.body.counts.open).toBe(2);

    const both = await call<List>(owner, 'GET', `/api/inbox?tag=${wholesale}&channel=facebook`);
    expect(both.body.conversations.map((c) => c.contactId)).toEqual([fb]);
    expect(both.body.counts.all).toBe(1);
    expect((await call(owner, 'GET', '/api/inbox?channel=tiktok')).status).toBe(400);
  });

  it('keeps Open for what needs a person; what an automation answered goes to Bot', async () => {
    const automation = async (keyword: string, step: object) => {
      const { body } = await call<{ flow: { id: string } }>(owner, 'POST', '/api/flows', {
        name: keyword,
        starter: 'blank',
      });
      await call(owner, 'PUT', `/api/flows/${body.flow.id}/draft`, {
        graph: {
          nodes: [
            { id: 'start', type: 'start' },
            { id: 'a', ...step },
          ],
          edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
        },
      });
      await call(owner, 'POST', `/api/flows/${body.flow.id}/publish`, {});
      await call(owner, 'POST', '/api/triggers', {
        flowId: body.flow.id,
        config: { type: 'keyword', keywords: [keyword], match: 'exact' },
      });
    };
    await automation('hours', {
      type: 'message',
      data: {
        parts: [{ type: 'text', text: 'Open 9 to 5.' }],
        buttons: [{ id: 'b1', kind: 'url', label: 'Directions', url: 'https://example.test' }],
      },
    });
    await automation('refund', { type: 'handoff', data: { note: 'Wants a refund' } });

    const { contactId: answered } = await dm('hours_fan', 'hours');
    const { contactId: unanswered } = await dm('question_fan', 'Do you ship to Canada?');
    const { contactId: handedOff } = await dm('refund_fan', 'refund');
    const status = async (id: string) =>
      (await call<List>(owner, 'GET', '/api/inbox?view=all')).body.conversations.find(
        (c) => c.contactId === id,
      );
    expect((await status(answered))?.status).toBe('bot');
    expect((await status(unanswered))?.status).toBe('open');
    expect((await status(handedOff))?.status).toBe('open');

    const open = await call<List>(owner, 'GET', '/api/inbox');
    expect(open.body.conversations.map((c) => c.contactId).sort()).toEqual(
      [unanswered, handedOff].sort(),
    );
    // Unread and the nav badge are about Open too.
    expect(open.body.counts).toMatchObject({ open: 2, bot: 1, unread: 2 });
    expect((await call(owner, 'GET', '/api/inbox/summary')).body).toEqual({ unread: 2 });
    const bot = await call<List>(owner, 'GET', '/api/inbox?view=bot');
    // We sent them a link button; they haven't tapped it.
    expect(bot.body.conversations).toEqual([
      expect.objectContaining({ contactId: answered, tappedLink: false }),
    ]);
    expect((await status(unanswered))?.tappedLink).toBeNull();

    // Writing again: still Bot while an automation answers; Open once nothing does.
    await dm('hours_fan', 'hours');
    expect((await status(answered))?.status).toBe('bot');
    await dm('hours_fan', 'Is parking free?');
    expect((await status(answered))?.status).toBe('open');
    // Once a person has it, an automation answering doesn't take it out of Open.
    await dm('hours_fan', 'hours');
    expect((await status(answered))?.status).toBe('open');

    // Closed comes back as Bot when an automation answers; giving it to someone opens it.
    await call(owner, 'POST', `/api/inbox/${answered}/status`, { status: 'closed' });
    await dm('hours_fan', 'hours');
    expect((await status(answered))?.status).toBe('bot');
    await call(owner, 'POST', `/api/inbox/${answered}/assign`, { userId: ownerId });
    expect((await status(answered))?.status).toBe('open');
  });

  it('answers a repeat comment once more when they missed the first', async () => {
    const { body } = await call<{ flow: { id: string } }>(owner, 'POST', '/api/flows', {
      name: 'Reel',
      starter: 'blank',
    });
    await call(owner, 'PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          {
            id: 'a',
            type: 'message',
            data: {
              parts: [{ type: 'text', text: 'So happy you’re here!' }],
              buttons: [{ id: 'b1', kind: 'flow', label: 'Send me the link' }],
            },
          },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    await call(owner, 'POST', `/api/flows/${body.flow.id}/publish`, {});
    await call(owner, 'POST', '/api/triggers', {
      flowId: body.flow.id,
      config: { type: 'comment', mediaIds: ['5550001'] },
    });
    const channels = defaultChannels();
    channels.set('instagram', { id: 'instagram', send: async () => ({ status: 'sent' }) });
    // The test's clock runs behind the database's, so what's stored with now() counts as later.
    let clock = Date.now() - 3_600_000;
    const deps = { db, channels, now: () => new Date(clock) };
    let n = 0;
    const comment = (who: string) =>
      receiveComment(deps, {
        workspaceId,
        channel: 'instagram',
        externalId: who,
        commentId: `c-${++n}`,
        mediaId: '5550001',
        text: 'temple',
      });
    const answers = async (contactId: string) =>
      Number(
        (
          await db.execute<{ n: string }>(
            sql`select count(*) as n from messages where contact_id = ${contactId}
              and content ->> 'privateReplyTo' is not null`,
          )
        ).rows[0]?.n,
      );

    const first = await comment('quiet');
    expect(first.triggered).toBe(true);
    // Straight away again (tagging friends): no.
    expect((await comment('quiet')).triggered).toBe(false);
    // A while later, having never tapped or written: one more try, on the new comment.
    clock += 5 * 60_000;
    expect((await comment('quiet')).triggered).toBe(true);
    expect(await answers(first.contactId)).toBe(2);
    // But only the one.
    clock += 5 * 60_000;
    expect((await comment('quiet')).triggered).toBe(false);

    // Someone who wrote back after the first already has it: no second answer.
    const other = await comment('chatty');
    await receive(deps, {
      workspaceId,
      channel: 'instagram',
      externalId: 'chatty',
      text: 'thanks!',
    });
    clock += 5 * 60_000;
    expect((await comment('chatty')).triggered).toBe(false);
    expect(await answers(other.contactId)).toBe(1);
  });

  it('takes writing back instead of tapping the one button as the tap', async () => {
    const { body } = await call<{ flow: { id: string } }>(owner, 'POST', '/api/flows', {
      name: 'Guide',
      starter: 'blank',
    });
    await call(owner, 'PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          {
            id: 'ask',
            type: 'message',
            data: {
              parts: [{ type: 'text', text: 'So happy you’re here!' }],
              buttons: [{ id: 'b1', kind: 'flow', label: 'Send me the link' }],
            },
          },
          {
            id: 'link',
            type: 'message',
            data: {
              parts: [{ type: 'text', text: 'Here it is!' }],
              buttons: [{ id: 'u1', kind: 'url', label: 'Shop', url: 'https://example.test' }],
            },
          },
        ],
        edges: [
          { id: 'e1', source: 'start', sourceHandle: 'next', target: 'ask' },
          { id: 'e2', source: 'ask', sourceHandle: 'b1', target: 'link' },
        ],
      },
    });
    await call(owner, 'POST', `/api/flows/${body.flow.id}/publish`, {});
    await call(owner, 'POST', '/api/triggers', {
      flowId: body.flow.id,
      config: { type: 'keyword', keywords: ['guide'], match: 'exact' },
    });
    // Instagram, faked: everything goes out.
    const channels = defaultChannels();
    channels.set('instagram', { id: 'instagram', send: async () => ({ status: 'sent' }) });
    const write = (who: string, text: string) =>
      receive(
        { db, channels },
        { workspaceId, channel: 'instagram', externalId: who, profile: { username: who }, text },
      );
    const sent = async (contactId: string) =>
      (
        await db.execute<{ text: string }>(
          sql`select content -> 'message' -> 'parts' -> 0 ->> 'text' as text from messages
            where contact_id = ${contactId} and direction = 'out' order by seq`,
        )
      ).rows.map((r) => r.text);

    const { contactId } = await write('typer', 'guide');
    expect(await sent(contactId)).toEqual(['So happy you’re here!']);
    // They type instead of tapping: the link comes, and the automation still has it.
    await write('typer', 'guide please');
    expect(await sent(contactId)).toEqual(['So happy you’re here!', 'Here it is!']);
    const all = await call<List>(owner, 'GET', '/api/inbox?view=all');
    expect(all.body.conversations.find((c) => c.contactId === contactId)?.status).toBe('bot');
    // Nothing left to tap: a person should see what they write next.
    await write('typer', 'Do you ship to Canada?');
    expect(await sent(contactId)).toHaveLength(2);
    const after = await call<List>(owner, 'GET', '/api/inbox?view=all');
    expect(after.body.conversations.find((c) => c.contactId === contactId)?.status).toBe('open');

    // A day later, writing back no longer counts as the tap.
    const { contactId: late } = await write('late_typer', 'guide');
    await db.execute(
      sql`update messages set created_at = now() - interval '25 hours' where contact_id = ${late}`,
    );
    await write('late_typer', 'guide please');
    expect(await sent(late)).toEqual(['So happy you’re here!']);
  });

  it('names the account each conversation and contact is with, once there is more than one', async () => {
    const account = (igUserId: string, username: string, profilePictureUrl?: string) =>
      db.insert(schema.instagramAccounts).values({
        workspaceId,
        igUserId,
        username,
        profilePictureUrl,
        accessTokenEnc: 'not-a-real-token',
      });
    const to = (externalId: string, accountRef: string) =>
      receive(
        { db, channels: defaultChannels() },
        { workspaceId, channel: 'instagram', externalId, text: 'Hi!', accountRef },
      );
    type Account = { id: string; channel: string; name: string };
    type Named = {
      conversations: { contactId: string; account: Account | null }[];
      counts: Record<string, number>;
      accounts: Account[];
    };
    type Detail = { identities: { account: Account | null }[] };
    type People = { contacts: { id: string; account: Account | null }[]; accounts: Account[] };

    await account('ig-shop-1', 'mug_shop');
    const { contactId: first } = await to('fan-1', 'ig-shop-1');
    // One account: nothing to tell apart, so no names and no account filter.
    const alone = await call<Named>(owner, 'GET', '/api/inbox');
    expect(alone.body.conversations[0]?.account).toBeNull();
    expect(alone.body.accounts).toEqual([]);

    expect(
      (await call<People>(owner, 'GET', '/api/contacts')).body.contacts[0]?.account,
    ).toBeNull();

    // A picture link Meta says lasts another day: the account's picture goes straight there.
    const oe = Math.floor(Date.now() / 1000 + 86_400).toString(16);
    await account('ig-shop-2', 'bowl_shop', `https://scontent.example.test/bowl.jpg?oe=${oe}`);
    const { contactId: second } = await to('fan-2', 'ig-shop-2');
    const both = await call<Named>(owner, 'GET', '/api/inbox');
    const named = Object.fromEntries(
      both.body.conversations.map((c) => [c.contactId, c.account?.name]),
    );
    expect(named).toEqual({ [first]: 'mug_shop', [second]: 'bowl_shop' });
    expect(both.body.conversations.find((c) => c.contactId === second)?.account).toEqual({
      id: 'ig-shop-2',
      channel: 'instagram',
      name: 'bowl_shop',
    });
    expect(both.body.accounts.map((a) => a.name).sort()).toEqual(['bowl_shop', 'mug_shop']);

    const one = await call<Named>(owner, 'GET', '/api/inbox?account=ig-shop-2');
    expect(one.body.conversations.map((c) => c.contactId)).toEqual([second]);
    expect(one.body.counts.all).toBe(1);
    // Several accounts at once.
    const several = await call<Named>(owner, 'GET', '/api/inbox?account=ig-shop-1,ig-shop-2');
    expect(several.body.counts.all).toBe(2);

    const detail = await call<Detail>(owner, 'GET', `/api/inbox/${second}`);
    expect(detail.body.identities[0]?.account?.name).toBe('bowl_shop');

    // Contacts: the same names, and the same filter.
    const people = await call<People>(owner, 'GET', '/api/contacts');
    expect(Object.fromEntries(people.body.contacts.map((c) => [c.id, c.account?.name]))).toEqual({
      [first]: 'mug_shop',
      [second]: 'bowl_shop',
    });
    expect(people.body.accounts).toHaveLength(2);
    const theirs = await call<People>(owner, 'GET', '/api/contacts?account=ig-shop-1');
    expect(theirs.body.contacts.map((c) => c.id)).toEqual([first]);
    const everyone = await call<People>(owner, 'GET', '/api/contacts?account=ig-shop-2,ig-shop-1');
    expect(everyone.body.contacts).toHaveLength(2);

    const picture = await app.inject({
      method: 'GET',
      url: '/api/accounts/ig-shop-2/picture',
      cookies: owner,
    });
    expect(picture.statusCode).toBe(302);
    expect(picture.headers.location).toBe(`https://scontent.example.test/bowl.jpg?oe=${oe}`);
    // No saved picture and no working token to ask Meta with: the chip shows the logo instead.
    expect((await call(owner, 'GET', '/api/accounts/ig-shop-1/picture')).status).toBe(404);
    expect((await call(owner, 'GET', '/api/accounts/someone-else/picture')).status).toBe(404);
  });

  it('tells automations apart by the account whose posts they watch', async () => {
    for (const [igUserId, username] of [
      ['ig-mugs', 'mug_shop'],
      ['ig-bowls', 'bowl_shop'],
    ] as const)
      await db.insert(schema.instagramAccounts).values({
        workspaceId,
        igUserId,
        username,
        apiHost: 'facebook',
        accessTokenEnc: encryptSecret(config.appSecret, `token-${username}`),
      });
    // Meta, faked: says whose each post is; any account's token may ask.
    const asked: string[] = [];
    setHttp(async (input) => {
      const url = new URL(String(input));
      const id = url.pathname.split('/').pop() ?? '';
      asked.push(id);
      const owner = id.startsWith('111') ? 'ig-mugs' : id.startsWith('222') ? 'ig-bowls' : null;
      return owner
        ? new Response(JSON.stringify({ id, owner: { id: owner } }))
        : new Response(JSON.stringify({ error: { message: 'Not found', code: 100 } }), {
            status: 400,
          });
    });
    const automation = async (name: string, config: object) => {
      const { body } = await call<{ flow: { id: string } }>(owner, 'POST', '/api/flows', {
        name,
        starter: 'blank',
      });
      await call(owner, 'POST', '/api/triggers', { flowId: body.flow.id, config });
      return body.flow.id;
    };
    const mugs = await automation('Mug sale', { type: 'comment', mediaIds: ['1110001'] });
    const both = await automation('Holiday', {
      type: 'comment',
      mediaIds: ['1110002', '2220001'],
    });
    const any = await automation('Hours', { type: 'keyword', keywords: ['hours'] });
    const gone = await automation('Old reel', { type: 'comment', mediaIds: ['9990001'] });

    type Flows = {
      flows: { id: string; accounts: string[] }[];
      accounts: { id: string; name: string }[];
    };
    const list = await call<Flows>(owner, 'GET', '/api/flows');
    const accountsOf = Object.fromEntries(list.body.flows.map((f) => [f.id, f.accounts.sort()]));
    expect(accountsOf).toEqual({
      [mugs]: ['ig-mugs'],
      [both]: ['ig-bowls', 'ig-mugs'],
      [any]: [],
      [gone]: [],
    });
    expect(list.body.accounts.map((a) => a.name).sort()).toEqual(['bowl_shop', 'mug_shop']);
    // A post's account is kept; one nobody could place isn't asked about again for a while.
    asked.length = 0;
    await call(owner, 'GET', '/api/flows');
    expect(asked).toEqual([]);
  });

  it('shows each teammate only the channels they’re given', async () => {
    for (const [igUserId, username] of [
      ['17841400000000001', 'mug_shop'],
      ['17841400000000002', 'bowl_shop'],
    ] as const)
      await db
        .insert(schema.instagramAccounts)
        .values({ workspaceId, igUserId, username, accessTokenEnc: 'not-a-real-token' });
    const to = (externalId: string, accountRef: string) =>
      receive(
        { db, channels: defaultChannels() },
        { workspaceId, channel: 'instagram', externalId, text: 'Hi!', accountRef },
      );
    const { contactId: mugFan } = await to('mug-fan', '17841400000000001');
    const { contactId: bowlFan } = await to('bowl-fan', '17841400000000002');

    // Cassandra joins as an admin.
    const made = await call<{ link: string }>(owner, 'POST', '/api/team/invites', {
      email: 'cass@example.test',
      role: 'admin',
    });
    const joined = await app.inject({
      method: 'POST',
      url: `/api/invites/${made.body.link.split('/invite/')[1]}/accept`,
      payload: { firstName: 'Cassandra', password: 'another long password' },
    });
    const session = joined.cookies.find((c) => c.name === 'ss_session');
    const cass: Record<string, string> = session ? { ss_session: session.value } : {};
    const cassId = (await call<{ user: { id: string } }>(cass, 'GET', '/api/me')).body.user.id;
    type Team = {
      members: { userId: string; accounts: string[] | null }[];
      channels: { id: string }[];
    };
    const give = (cookies: Record<string, string>, userId: string, accounts: string[] | null) =>
      app.inject({
        method: 'PATCH',
        url: `/api/team/members/${userId}`,
        cookies,
        payload: { accounts },
      });
    type Inbox = { conversations: { contactId: string }[]; counts: Record<string, number> };
    const inboxOf = async (cookies: Record<string, string>) =>
      (await call<Inbox>(cookies, 'GET', '/api/inbox?view=all')).body;

    // Everyone sees every channel to begin with.
    expect((await inboxOf(cass)).counts.all).toBe(2);
    // Only owners choose, and owners see everything.
    expect((await give(cass, cassId, ['17841400000000001'])).statusCode).toBe(403);
    expect((await give(owner, cassId, ['someone-else'])).statusCode).toBe(404);
    expect((await give(owner, ownerId, ['17841400000000001'])).statusCode).toBe(409);
    const limited = await give(owner, cassId, ['17841400000000001']);
    expect(limited.statusCode).toBe(200);
    const team = limited.json() as Team;
    expect(team.members.find((m) => m.userId === cassId)?.accounts).toEqual(['17841400000000001']);
    expect(team.channels.map((c) => c.id).sort()).toEqual([
      '17841400000000001',
      '17841400000000002',
    ]);

    // Her inbox, contacts, Home numbers, account lists and Channels page: the mug shop's only.
    const hers = await inboxOf(cass);
    expect(hers.conversations.map((c) => c.contactId)).toEqual([mugFan]);
    expect(hers.counts.all).toBe(1);
    expect((await call(cass, 'GET', '/api/inbox/summary')).status).toBe(200);
    const people = await call<{ contacts: { id: string }[]; total: number }>(
      cass,
      'GET',
      '/api/contacts',
    );
    expect(people.body).toMatchObject({ total: 1, contacts: [{ id: mugFan }] });
    for (const url of [
      `/api/inbox/${bowlFan}`,
      `/api/contacts/${bowlFan}`,
      '/api/accounts/17841400000000002/picture',
    ])
      expect((await call(cass, 'GET', url)).status).toBe(404);
    expect((await call(cass, 'POST', `/api/inbox/${bowlFan}/note`, { text: 'Hi' })).status).toBe(
      404,
    );
    expect((await call<{ contacts: number }>(cass, 'GET', '/api/overview')).body.contacts).toBe(1);
    const accounts = await call<{ accounts: { id: string }[] }>(cass, 'GET', '/api/accounts');
    expect(accounts.body.accounts.map((a) => a.id)).toEqual(['17841400000000001']);
    const channelPage = await call<{ accounts: { igUserId: string }[] }>(
      cass,
      'GET',
      '/api/instagram/settings',
    );
    expect(channelPage.body.accounts.map((a) => a.igUserId)).toEqual(['17841400000000001']);
    // She doesn't see the bowl shop on the Team page either.
    const herTeam = await call<Team>(cass, 'GET', '/api/team');
    expect(herTeam.body.channels.map((c) => c.id)).toEqual(['17841400000000001']);

    // The owner still sees both, and can't give her a conversation she wouldn't see.
    expect((await inboxOf(owner)).counts.all).toBe(2);
    expect(
      (await call(owner, 'POST', `/api/inbox/${bowlFan}/assign`, { userId: cassId })).status,
    ).toBe(409);
    expect(
      (await call(owner, 'POST', `/api/inbox/${mugFan}/assign`, { userId: cassId })).status,
    ).toBe(200);
    const offered = await call<{ team: { id: string }[] }>(owner, 'GET', `/api/inbox/${bowlFan}`);
    expect(offered.body.team.map((t) => t.id)).toEqual([ownerId]);

    // Automations only for the bowl shop are out of sight; ones for every account stay.
    const automation = async (name: string, triggerAccounts: string[] | null) => {
      const { body } = await call<{ flow: { id: string } }>(owner, 'POST', '/api/flows', {
        name,
        starter: 'blank',
      });
      await call(owner, 'POST', '/api/triggers', {
        flowId: body.flow.id,
        config: { type: 'keyword', keywords: [name.toLowerCase()] },
        accounts: triggerAccounts,
      });
      return body.flow.id;
    };
    const bowls = await automation('Bowls', ['17841400000000002']);
    const hours = await automation('Hours', null);
    const draft = (
      await call<{ flow: { id: string } }>(owner, 'POST', '/api/flows', {
        name: 'Draft',
        starter: 'blank',
      })
    ).body.flow.id;
    const flows = await call<{ flows: { id: string }[] }>(cass, 'GET', '/api/flows');
    expect(flows.body.flows.map((f) => f.id).sort()).toEqual([hours, draft].sort());
    expect((await call(cass, 'GET', `/api/flows/${bowls}`)).status).toBe(404);
    expect((await call(cass, 'GET', `/api/flows/${hours}`)).status).toBe(200);
    const triggers = await call<{ triggers: { flowId: string }[] }>(cass, 'GET', '/api/triggers');
    expect(triggers.body.triggers.map((t) => t.flowId)).toEqual([hours]);
    expect((await call<{ flows: unknown[] }>(owner, 'GET', '/api/flows')).body.flows).toHaveLength(
      3,
    );

    // Alerts about the bowl shop's people don't reach her.
    await call(cass, 'POST', '/api/settings/notifications/devices', {
      endpoint: 'https://web.push.apple.com/cassandra',
      keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
    });
    const notify = notifier({ db, appSecret: config.appSecret, publicUrl: config.publicUrl });
    notify({ workspaceId, contactId: bowlFan, channel: 'instagram', kind: 'handoff' });
    notify({ workspaceId, contactId: mugFan, channel: 'instagram', kind: 'handoff' });
    for (let i = 0; i < 100 && sent.length < 1; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent.map((n) => n.payload.url)).toEqual([`https://social.example.test/inbox/${mugFan}`]);

    // Every box checked again: every channel, ones connected later too.
    expect((await give(owner, cassId, null)).statusCode).toBe(200);
    expect((await inboxOf(cass)).counts.all).toBe(2);
  });

  it('snoozes a conversation until a time, or until they write', async () => {
    const { contactId } = await dm('snoozer', 'Can I order next month?');
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
    expect(
      (
        await call(owner, 'POST', `/api/inbox/${contactId}/snooze`, {
          until: new Date(Date.now() - 60_000).toISOString(),
        })
      ).status,
    ).toBe(400);
    expect(
      (await call(owner, 'POST', `/api/inbox/${contactId}/snooze`, { until: inAnHour })).status,
    ).toBe(200);

    // Out of the open views (and the nav badge), in Snoozed.
    const open = await call<List>(owner, 'GET', '/api/inbox');
    expect(open.body.conversations).toHaveLength(0);
    expect(open.body.counts).toMatchObject({ open: 0, unread: 0, snoozed: 1 });
    expect((await call(owner, 'GET', '/api/inbox/summary')).body).toEqual({ unread: 0 });
    const snoozed = await call<List>(owner, 'GET', '/api/inbox?view=snoozed');
    expect(snoozed.body.conversations[0]?.snoozedUntil).toBe(inAnHour);
    const detail = await call<{ contact: { snoozedUntil: string } }>(
      owner,
      'GET',
      `/api/inbox/${contactId}`,
    );
    expect(detail.body.contact.snoozedUntil).toBe(inAnHour);

    // Not yet: nobody is told.
    const notices: Notice[] = [];
    expect(await wakeSnoozed(db, (n) => notices.push(n))).toBe(0);

    // Its time comes: it's back on top, and whoever snoozed it hears so, once.
    await db.execute(
      sql`update contacts set snoozed_until = now() - interval '1 minute' where id = ${contactId}`,
    );
    expect(await wakeSnoozed(db, (n) => notices.push(n))).toBe(1);
    expect(await wakeSnoozed(db, (n) => notices.push(n))).toBe(0);
    expect(notices).toEqual([
      expect.objectContaining({ contactId, kind: 'snooze', userId: ownerId }),
    ]);
    const back = await call<List>(owner, 'GET', '/api/inbox');
    expect(back.body.conversations[0]).toMatchObject({ contactId, backFromSnooze: true });
    // Once it's been looked at, it's an ordinary conversation again.
    await call(owner, 'POST', `/api/inbox/${contactId}/read`, {});
    expect((await call<List>(owner, 'GET', '/api/inbox')).body.conversations[0]).toMatchObject({
      backFromSnooze: false,
      snoozedUntil: null,
    });

    // Snoozed again, a new message from them brings it straight back (and no alert follows).
    await call(owner, 'POST', `/api/inbox/${contactId}/snooze`, { until: inAnHour });
    await dm('snoozer', 'Actually, can I order now?');
    expect((await call<List>(owner, 'GET', '/api/inbox')).body.conversations).toHaveLength(1);
    await db.execute(
      sql`update contacts set snoozed_until = now() - interval '1 minute' where id = ${contactId}`,
    );
    expect(await wakeSnoozed(db, (n) => notices.push(n))).toBe(0);

    // Unsnoozing by hand works too.
    await call(owner, 'POST', `/api/inbox/${contactId}/snooze`, { until: inAnHour });
    await call(owner, 'POST', `/api/inbox/${contactId}/snooze`, { until: null });
    expect((await call<List>(owner, 'GET', '/api/inbox')).body.counts.snoozed).toBe(0);
  });

  it('sends Switchboard’s own notifications to the devices people turn on', async () => {
    // Someone who had chosen their alerts before this existed gets notifications for those
    // alerts once they turn on their first device.
    await call(owner, 'PUT', '/api/settings/notifications/mine', {
      events: { handoff: ['email'], unanswered: [] },
    });
    expect(
      (await call(owner, 'POST', '/api/settings/notifications/test', { to: 'browser' })).status,
    ).toBe(409);
    const iphone =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
    const keys = { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) };
    const added = await call(
      owner,
      'POST',
      '/api/settings/notifications/devices',
      { endpoint: 'https://web.push.apple.com/device-one', keys },
      { 'user-agent': iphone },
    );
    expect(added.status).toBe(201);
    // The same device again just updates it.
    await call(
      owner,
      'POST',
      '/api/settings/notifications/devices',
      { endpoint: 'https://web.push.apple.com/device-one', keys },
      { 'user-agent': iphone },
    );
    await call(owner, 'POST', '/api/settings/notifications/devices', {
      endpoint: 'https://fcm.googleapis.com/fcm/send/device-two',
      keys,
    });
    expect(
      (
        await call(owner, 'POST', '/api/settings/notifications/devices', {
          endpoint: 'http://insecure.example.test/x',
          keys,
        })
      ).status,
    ).toBe(400);

    const settings = await call<{
      vapidKey: string;
      mine: { events: Record<string, string[]>; devices: { id: string; label: string }[] };
    }>(owner, 'GET', '/api/settings/notifications');
    expect(settings.body.vapidKey).toBe(vapidKeys(config.appSecret).publicKey);
    expect(settings.body.mine.devices.map((d) => d.label).sort()).toEqual(['Browser', 'iPhone']);
    expect(settings.body.mine.events).toMatchObject({
      handoff: ['browser', 'email'],
      unanswered: [],
      snooze: ['browser'],
    });

    expect(
      (await call(owner, 'POST', '/api/settings/notifications/test', { to: 'browser' })).status,
    ).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.payload).toMatchObject({
      title: 'Social Switchboard',
      url: 'https://social.example.test/inbox',
    });

    // A hand-off reaches both devices; one of them has since gone, and is forgotten.
    sent = [];
    gone.add('https://fcm.googleapis.com/fcm/send/device-two');
    const notify = notifier({ db, appSecret: config.appSecret, publicUrl: config.publicUrl });
    const { contactId } = await dm('needs_help', 'I need a refund');
    notify({ workspaceId, contactId, channel: 'instagram', kind: 'handoff', text: 'Refund' });
    for (let i = 0; i < 100 && sent.length < 1; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      target: { endpoint: 'https://web.push.apple.com/device-one' },
      payload: {
        title: '@needs_help needs a person',
        body: 'Refund',
        url: `https://social.example.test/inbox/${contactId}`,
      },
      topic: contactId.replace(/-/g, ''),
    });
    const after = await call<{ mine: { devices: { id: string }[] } }>(
      owner,
      'GET',
      '/api/settings/notifications',
    );
    expect(after.body.mine.devices).toHaveLength(1);

    // Turning it off.
    const id = after.body.mine.devices[0]?.id;
    expect((await call(owner, 'DELETE', `/api/settings/notifications/devices/${id}`)).status).toBe(
      200,
    );
    expect((await call(owner, 'DELETE', `/api/settings/notifications/devices/${id}`)).status).toBe(
      404,
    );
  });

  it('derives the same push keys from the same secret', () => {
    const a = vapidKeys('secret-one-0123456789-0123456789');
    expect(vapidKeys('secret-one-0123456789-0123456789')).toEqual(a);
    expect(vapidKeys('secret-two-0123456789-0123456789').publicKey).not.toBe(a.publicKey);
    // A real P-256 key pair: the public key is the uncompressed point for the private one.
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(a.privateKey, 'base64url'));
    expect(ecdh.getPublicKey().toString('base64url')).toBe(a.publicKey);
    expect(Buffer.from(a.publicKey, 'base64url')).toHaveLength(65);
  });
});
