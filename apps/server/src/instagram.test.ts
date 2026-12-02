import { createHmac } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { createDb, runMigrations } from './db/client';
import {
  contactAvatars,
  contacts,
  instagramAccounts,
  messages,
  triggers,
  webhookEvents,
} from './db/schema';
import { attachmentLine, attachmentParts, attachmentsOf } from './instagram/attachments';
import { toInstagramMessages } from './instagram/channel';
import { isPdfUrl, setHttp } from './instagram/graph';
import { importHistory } from './instagram/history';
import { resumeDue, setEchoGraceMs, TAKEOVER_PAUSE } from './instagram/takeover';
import { refreshExpiringTokens } from './instagram/tokens';
import { signRequest } from './meta';
import { allChannels } from './runtime/registry';
import { deliverStale } from './runtime/runtime';

// The whole Instagram path against a fake Meta: settings, webhook verification, login, signed
// deliveries, comment → private reply → quick reply → DM, and token upkeep.

describe('toInstagramMessages', () => {
  const msg = {
    parts: [
      { type: 'text' as const, text: 'Hi there' },
      { type: 'image' as const, url: 'https://x.test/a.jpg' },
      { type: 'text' as const, text: 'Pick one' },
    ],
    buttons: [{ id: 'b1', kind: 'url' as const, label: 'Open', url: 'https://x.test' }],
    quickReplies: [{ id: 'q1', label: 'Yes' }],
  };

  it('sends parts in order, with buttons and quick replies on the last message', () => {
    expect(toInstagramMessages(msg, { q1: 'P1' }, false)).toEqual([
      { text: 'Hi there' },
      { attachment: { type: 'image', payload: { url: 'https://x.test/a.jpg' } } },
      {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'button',
            text: 'Pick one',
            buttons: [{ type: 'web_url', url: 'https://x.test', title: 'Open' }],
          },
        },
        quick_replies: [{ content_type: 'text', title: 'Yes', payload: 'P1' }],
      },
    ]);
  });

  it('collapses to one message for a private reply', () => {
    const out = toInstagramMessages({ ...msg, buttons: [] }, { q1: 'P1' }, true);
    expect(out).toEqual([
      {
        text: 'Hi there\n\nPick one',
        quick_replies: [{ content_type: 'text', title: 'Yes', payload: 'P1' }],
      },
    ]);
  });
});

describe('files on Instagram', () => {
  const guide = { type: 'file' as const, url: 'https://x.test/share', name: 'Guide.pdf' };
  const text = { type: 'text' as const, text: 'Here’s the guide 👇' };
  const open = (url: string) => ({ id: 'b1', kind: 'url' as const, label: 'Get the guide', url });
  const template = (buttons: object[], body = text.text) => ({
    attachment: { type: 'template', payload: { template_type: 'button', text: body, buttons } },
  });

  it('shows a file as a button in a private reply, never twice', () => {
    const msg = { parts: [text, guide], buttons: [open(guide.url)], quickReplies: [] };
    expect(toInstagramMessages(msg, {}, true)).toEqual([
      template([{ type: 'web_url', url: guide.url, title: 'Get the guide' }]),
    ]);
    const other = { ...msg, buttons: [open('https://x.test/elsewhere')] };
    expect(toInstagramMessages(other, {}, true)).toEqual([
      template([
        { type: 'web_url', url: 'https://x.test/elsewhere', title: 'Get the guide' },
        { type: 'web_url', url: guide.url, title: '📄 Guide.pdf' },
      ]),
    ]);
  });

  it('sends a PDF as a document, in order', () => {
    const msg = { parts: [text, guide], buttons: [], quickReplies: [] };
    expect(toInstagramMessages(msg, {}, false, new Set([guide.url]))).toEqual([
      { text: text.text },
      { attachment: { type: 'file', payload: { url: guide.url } } },
    ]);
  });

  it('keeps a file’s link out of the card when the buttons are full', () => {
    const postback = (id: string) => ({ id, kind: 'flow' as const, label: id });
    const msg = {
      parts: [text, guide],
      buttons: [postback('a'), postback('b'), postback('c')],
      quickReplies: [],
    };
    const out = toInstagramMessages(msg, {}, false);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ attachment: { payload: { text: text.text } } });
    expect(out[1]).toEqual({ text: `📄 Guide.pdf: ${guide.url}` });
  });
});

describe('attachments people send', () => {
  const cdn = 'https://lookaside.example.test/ig_messaging_cdn/?asset_id=1';

  it('keeps media, shares and cards, and skips story mentions', () => {
    expect(
      attachmentsOf([
        { type: 'image', payload: { url: cdn } },
        { type: 'video', payload: { url: `${cdn}&v` } },
        { type: 'audio', payload: { url: `${cdn}&a` } },
        { type: 'file', payload: { url: `${cdn}&f` } },
        { type: 'sticker', payload: { url: `${cdn}&s`, sticker_id: 369239263222822 } },
        {
          type: 'ig_reel',
          payload: {
            url: 'https://www.instagram.com/reel/abc/',
            title: 'Taco night',
            reel_video_id: '1',
          },
        },
        { type: 'ig_post', payload: { url: cdn, title: 'New sofa', ig_post_media_id: '2' } },
        { type: 'story_mention', payload: { url: cdn } },
        { type: 'ephemeral' },
      ]),
    ).toEqual([
      { type: 'image', url: cdn },
      { type: 'video', url: `${cdn}&v` },
      { type: 'audio', url: `${cdn}&a` },
      { type: 'file', url: `${cdn}&f` },
      { type: 'image', url: `${cdn}&s` },
      {
        type: 'share',
        kind: 'ig_reel',
        url: 'https://www.instagram.com/reel/abc/',
        title: 'Taco night',
      },
      { type: 'share', kind: 'ig_post', url: cdn, title: 'New sofa' },
      { type: 'other', kind: 'ephemeral' },
    ]);
  });

  it('reads cards with link and postback buttons, and Messenger’s shared products', () => {
    expect(
      attachmentsOf([
        {
          type: 'template',
          payload: {
            generic: {
              elements: [
                {
                  title: 'Here you go! 🎄',
                  subtitle: 'Only $4.99',
                  image_url: 'https://cdn.example.test/elf.jpg',
                  default_action: { type: 'web_url', url: 'https://shop.example.test' },
                  buttons: [
                    {
                      type: 'open_url',
                      url: 'https://bot.example.test/r?x=1',
                      title: 'Get the guide',
                    },
                    { type: 'postback', title: 'Yes, send it over!', payload: 'ACT::1' },
                    { type: 'web_url', url: 'javascript:alert(1)', title: 'Sneaky' },
                  ],
                },
              ],
            },
          },
        },
        {
          type: 'template',
          payload: {
            product: {
              elements: [
                {
                  id: '1',
                  image_url: 'https://cdn.example.test/p.jpg',
                  title: 'Mug',
                  subtitle: '$40',
                },
              ],
            },
          },
        },
        { type: 'template', payload: { generic: { elements: [] } } },
      ]),
    ).toEqual([
      {
        type: 'template',
        elements: [
          {
            title: 'Here you go! 🎄',
            subtitle: 'Only $4.99',
            imageUrl: 'https://cdn.example.test/elf.jpg',
            url: 'https://shop.example.test',
            buttons: [
              { title: 'Get the guide', url: 'https://bot.example.test/r?x=1' },
              { title: 'Yes, send it over!' },
              { title: 'Sneaky' },
            ],
          },
        ],
      },
      {
        type: 'template',
        elements: [
          {
            title: 'Mug',
            subtitle: '$40',
            imageUrl: 'https://cdn.example.test/p.jpg',
            buttons: [],
          },
        ],
      },
      { type: 'other', kind: 'template' },
    ]);
  });

  it('turns what a person sends from the Instagram app into message parts', () => {
    const sent = attachmentsOf([
      { type: 'image', payload: { url: cdn } },
      { type: 'video', payload: { url: `${cdn}&v` } },
      { type: 'ig_reel', payload: { url: 'https://www.instagram.com/reel/abc/', title: 'Tacos' } },
      {
        type: 'template',
        payload: {
          generic: {
            elements: [
              {
                title: 'Want the guide?',
                image_url: 'https://cdn.example.test/g.jpg',
                buttons: [
                  { type: 'open_url', url: 'https://bot.example.test/r', title: 'Get it' },
                  { type: 'postback', title: 'Yes!', payload: 'ACT::1' },
                ],
              },
            ],
          },
        },
      },
      { type: 'ephemeral' },
    ]);
    expect(attachmentParts(sent)).toEqual({
      parts: [
        { type: 'image', url: cdn },
        { type: 'file', url: `${cdn}&v`, name: 'Video' },
        { type: 'text', text: 'Shared a reel: Tacos\nhttps://www.instagram.com/reel/abc/' },
        { type: 'image', url: 'https://cdn.example.test/g.jpg' },
        { type: 'text', text: 'Want the guide?' },
        { type: 'text', text: '(a photo or attachment)' },
      ],
      buttons: [
        { id: 'b1', kind: 'url', label: 'Get it', url: 'https://bot.example.test/r' },
        { id: 'b2', kind: 'flow', label: 'Yes!' },
      ],
    });
  });

  it('describes each in a line', () => {
    const lines = attachmentsOf([
      { type: 'image', payload: { url: cdn } },
      { type: 'ig_reel', payload: { url: cdn, title: 'Taco night' } },
      { type: 'share', payload: { url: cdn } },
      {
        type: 'template',
        payload: {
          generic: {
            elements: [{ title: 'Want it?', buttons: [{ type: 'postback', title: 'Yes' }] }],
          },
        },
      },
      { type: 'ephemeral' },
    ]).map(attachmentLine);
    expect(lines).toEqual([
      '📷 Photo',
      'Shared a reel: Taco night',
      'Shared a post',
      'Want it?',
      '(a photo or attachment)',
    ]);
  });
});

const databaseUrl = process.env.TEST_DATABASE_URL;
const IG_ID = '17841400000000001';
const SECOND_IG = '17841400000000099';
const IG_SECRET = 'a'.repeat(32);
const FB_SECRET = 'b'.repeat(32);

type Call = { method: string; url: URL; body: unknown };

describe.skipIf(!databaseUrl)('Instagram end to end (fake Meta)', () => {
  const config = {
    ...loadConfig({
      NODE_ENV: 'test',
      PUBLIC_URL: 'https://switchboard.example.test',
      GUIDE_UPDATES: 'off',
    }),
    databaseUrl: databaseUrl ?? '',
  };
  const { db, pool } = createDb(config.databaseUrl);
  let app: FastifyInstance;
  let cookies: Record<string, string> = {};
  let calls: Call[] = [];
  let assignedEmpty = false;
  let targetsEmpty = false;
  let messagesOff = false;
  /** Sends Meta turns away for its rate limit, before letting them through again. */
  let rateLimitedSends = 0;
  /** The comments already on post m1, as Instagram lists them (newest first). */
  let postComments: object[] = [];
  let setups = 0;
  /** Ids Instagram gives our next sends (otherwise made up). */
  let nextMids: string[] = [];
  /** Whether the fan follows the account, as Instagram's profile says. */
  let fanFollows = true;
  /** Sends wait on this, to hold a delivery mid-way. */
  let hold: Promise<void> = Promise.resolve();
  /** The account's DM threads as the conversations API pages them, most recent first. */
  let history: object[][] = [];

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fakeMeta: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body =
      typeof init?.body === 'string'
        ? JSON.parse(init.body)
        : init?.body
          ? Object.fromEntries(new URLSearchParams(String(init.body)))
          : undefined;
    calls.push({ method: init?.method ?? 'GET', url, body });
    const path = url.pathname.replace(/^\/v[\d.]+/, '');
    if (url.host === 'cdn.example.test')
      return new Response('fake-jpeg', { headers: { 'content-type': 'image/jpeg' } });
    if (url.host === 'files.example.test')
      return new Response(null, {
        headers: { 'content-type': path.endsWith('.pdf') ? 'application/pdf' : 'text/html' },
      });
    if (url.host === 'graph.facebook.com') {
      if (path === '/oauth/access_token') return json({ access_token: 'system-user-token' });
      if (path === '/me/assigned_instagram_accounts')
        return json({
          data: assignedEmpty ? [] : [{ id: IG_ID, username: 'tgunified', name: 'TG' }],
        });
      if (path === '/debug_token')
        return json({
          data: {
            granular_scopes: [
              targetsEmpty
                ? { scope: 'instagram_basic' }
                : { scope: 'instagram_basic', target_ids: [IG_ID] },
            ],
          },
        });
      if (path === `/${IG_ID}`) return json({ id: IG_ID, username: 'tgfromdebug' });
      if (path === '/m9')
        return json({
          id: 'm9',
          media_type: 'VIDEO',
          media_product_type: 'REELS',
          thumbnail_url: 'https://cdn.example.test/m9.jpg',
          caption: 'An old reel',
        });
      if (path === '/gone')
        return json({ error: { message: 'Unsupported get request.', code: 100 } }, 400);
      if (path === `/${SECOND_IG}/media`)
        return json({ data: [{ id: 's1', media_type: 'IMAGE', media_url: 'z' }] });
      if (path === `/${IG_ID}/media`)
        return url.searchParams.get('after') === 'c1'
          ? json({ data: [{ id: 'm2', media_type: 'IMAGE', media_url: 'y' }] })
          : json({
              data: [{ id: 'm1', media_type: 'IMAGE', caption: 'Hi', media_url: 'x' }],
              paging: { cursors: { after: 'c1' }, next: 'https://graph.facebook.com/next' },
            });
    }
    if (path === '/me/media')
      return json({
        data: [
          {
            id: 'm1',
            media_type: 'VIDEO',
            media_product_type: 'REELS',
            permalink: 'https://www.instagram.com/reel/ABCDE1/',
            timestamp: new Date().toISOString(),
          },
        ],
      });
    if (path === '/m1/comments') return json({ data: postComments });
    if (path === `/${IG_ID}/conversations`) {
      const n = Number(url.searchParams.get('after') ?? 0);
      return json({
        data: history[n] ?? [],
        ...(history[n + 1] ? { paging: { cursors: { after: String(n + 1) }, next: 'x' } } : {}),
      });
    }
    if (path === '/old-fan-igsid')
      return json({
        username: 'old_fan',
        name: 'Old Fan',
        profile_pic: 'https://cdn.example.test/o.jpg',
      });
    if (url.host === 'api.instagram.com')
      return json({ access_token: 'short-token', user_id: Number(IG_ID) });
    if (path === '/access_token')
      return json({ access_token: 'long-token', expires_in: 5_184_000 });
    if (path === '/refresh_access_token')
      return json({ access_token: 'refreshed-token', expires_in: 5_184_000 });
    if (path === '/me')
      return json({ user_id: IG_ID, username: 'tgtest', account_type: 'MEDIA_CREATOR' });
    if (path.endsWith('/subscribed_apps')) return json({ success: true });
    if (path.endsWith('/messages')) await hold;
    if (path.endsWith('/messages') && rateLimitedSends > 0) {
      rateLimitedSends--;
      return json(
        { error: { message: 'Application request limit reached', code: 4, is_transient: true } },
        400,
      );
    }
    if (path.endsWith('/messages'))
      return messagesOff
        ? json(
            {
              error: {
                message:
                  'The account owner has disabled access to Instagram Direct Messaging Outside of Instagram App.',
                code: 200,
              },
            },
            400,
          )
        : json({ recipient_id: 'x', message_id: nextMids.shift() ?? `mid.${calls.length}` });
    if (path.endsWith('/replies')) return json({ id: 'reply-1' });
    if (path === '/fan-igsid')
      return json({
        username: 'fan_account',
        name: 'Fan Person',
        profile_pic: 'https://cdn.example.test/fan.jpg',
        follower_count: 12,
        is_user_follow_business: fanFollows,
        is_business_follow_user: false,
      });
    return json({ error: { message: `unexpected ${path}`, code: 100 } }, 400);
  };

  const call = async <T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    payload?: object,
  ) => {
    const res = await app.inject({ method, url, payload, cookies });
    return {
      status: res.statusCode,
      headers: res.headers,
      body: (res.headers['content-type']?.includes('json') ? res.json() : res.body) as T,
    };
  };
  const webhook = (payload: object, secret = IG_SECRET) => {
    const raw = JSON.stringify(payload);
    return app.inject({
      method: 'POST',
      url: '/api/instagram/webhook',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
      },
      payload: raw,
    });
  };
  const settled = async () => {
    for (let i = 0; i < 100; i++) {
      const r = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from webhook_events where processed_at is null`,
      );
      const queued = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from messages where status = 'queued'`,
      );
      if (r.rows[0]?.n === 0 && queued.rows[0]?.n === 0) return;
      // Stands in for the worker's tick, which picks up deliveries a pass left for later.
      if (i % 10 === 9) await webhook({ object: 'instagram', entry: [] });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('webhook events never finished processing');
  };
  const sends = () =>
    calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/messages'));

  beforeAll(async () => {
    await runMigrations(db, config.migrationsDir);
    setHttp(fakeMeta);
    app = await buildApp({ db, config }, false);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(async () => {
    calls = [];
    assignedEmpty = false;
    targetsEmpty = false;
    messagesOff = false;
    rateLimitedSends = 0;
    postComments = [];
    hold = Promise.resolve();
    nextMids = [];
    history = [];
    fanFollows = true;
    setEchoGraceMs(30_000);
    await db.execute(sql`truncate workspaces, users, webhook_events cascade`);
    // Each test signs up a fresh owner; a new LAN address per test keeps under setup's rate limit.
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup',
      remoteAddress: `10.0.0.${++setups}`,
      payload: {
        firstName: 'Todd',
        email: 't@example.test',
        password: 'a long enough password',
        workspaceName: 'Test',
      },
    });
    const session = res.cookies.find((c) => c.name === 'ss_session');
    cookies = session ? { ss_session: session.value } : {};
  });

  async function connect() {
    await call('PUT', '/api/instagram/settings', {
      instagramAppId: '1234567890123456',
      instagramAppSecret: IG_SECRET,
      facebookAppSecret: FB_SECRET,
    });
    const start = await call('GET', '/api/instagram/connect');
    const location = new URL(String(start.headers.location));
    const back = await call(
      'GET',
      `/api/instagram/callback?code=abc&state=${encodeURIComponent(location.searchParams.get('state') ?? '')}`,
    );
    return { start: location, back: String(back.headers.location) };
  }

  it('saves settings without echoing secrets and verifies the webhook', async () => {
    const saved = await call<Record<string, unknown>>('PUT', '/api/instagram/settings', {
      instagramAppId: '1234567890123456',
      instagramAppSecret: IG_SECRET,
      facebookAppSecret: FB_SECRET,
    });
    expect(saved.body).toMatchObject({
      instagramAppId: '1234567890123456',
      hasInstagramAppSecret: true,
      hasFacebookAppSecret: true,
    });
    expect(JSON.stringify(saved.body)).not.toContain(IG_SECRET);
    expect(saved.body.urls).toMatchObject({
      webhook: 'https://switchboard.example.test/api/instagram/webhook',
    });

    const token = String(saved.body.webhookVerifyToken);
    const bad = await app.inject({
      url: '/api/instagram/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=123',
    });
    expect(bad.statusCode).toBe(403);
    const good = await app.inject({
      url: `/api/instagram/webhook?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=123`,
    });
    expect(good.body).toBe('123');
    expect(
      (await call<{ webhookVerifiedAt: string | null }>('GET', '/api/instagram/settings')).body
        .webhookVerifiedAt,
    ).not.toBeNull();
  });

  it('connects an account through Instagram login', async () => {
    const { start, back } = await connect();
    expect(start.origin + start.pathname).toBe('https://www.instagram.com/oauth/authorize');
    expect(start.searchParams.get('redirect_uri')).toBe(
      'https://switchboard.example.test/api/instagram/callback',
    );
    expect(back).toBe('/channels/instagram?connected=tgtest');
    const [account] = await db.select().from(instagramAccounts);
    expect(account).toMatchObject({
      igUserId: IG_ID,
      username: 'tgtest',
      accountType: 'MEDIA_CREATOR',
      status: 'connected',
    });
    expect(account?.accessTokenEnc).not.toContain('long-token');
    expect(calls.some((c) => c.url.pathname.endsWith(`/${IG_ID}/subscribed_apps`))).toBe(true);

    const expired = await call('GET', '/api/instagram/callback?code=abc&state=forged');
    expect(String(expired.headers.location)).toContain('error=');
  });

  it('connects through Unified login and talks to graph.facebook.com', async () => {
    const loginUrl =
      'https://www.facebook.com/dialog/oauth?client_id=1076000000000001&config_id=2900000000000001&display=popup&redirect_uri=https%3A%2F%2Fswitchboard.example.test%2Fapi%2Finstagram%2Fcallback&response_type=code';
    const wrong = await call('PUT', '/api/instagram/settings', {
      loginUrl: 'https://evil.example.test/dialog/oauth?client_id=1&config_id=2',
    });
    expect(wrong.status).toBe(400);
    const saved = await call<Record<string, unknown>>('PUT', '/api/instagram/settings', {
      loginUrl,
      facebookAppSecret: FB_SECRET,
    });
    expect(saved.body).toMatchObject({
      loginMode: 'unified',
      metaAppId: '1076000000000001',
      configId: '2900000000000001',
      loginRedirectMatches: true,
      hasFacebookAppSecret: true,
    });

    const start = new URL(String((await call('GET', '/api/instagram/connect')).headers.location));
    expect(start.origin + start.pathname).toBe('https://www.facebook.com/dialog/oauth');
    expect(start.searchParams.get('config_id')).toBe('2900000000000001');
    expect(start.searchParams.get('display')).toBe('page');
    const back = await call(
      'GET',
      `/api/instagram/callback?code=abc&state=${encodeURIComponent(start.searchParams.get('state') ?? '')}`,
    );
    expect(String(back.headers.location)).toBe('/channels/instagram?connected=tgunified');

    const exchange = calls.find((c) => c.url.pathname.endsWith('/oauth/access_token'));
    expect(exchange?.url.searchParams.get('client_id')).toBe('1076000000000001');
    expect(exchange?.url.searchParams.get('client_secret')).toBe(FB_SECRET);
    const [account] = await db.select().from(instagramAccounts);
    expect(account).toMatchObject({ igUserId: IG_ID, username: 'tgunified', apiHost: 'facebook' });
    expect(account?.tokenExpiresAt).toBeNull();
    const subscribe = calls.find((c) => c.url.pathname.endsWith(`/${IG_ID}/subscribed_apps`));
    expect(subscribe?.url.host).toBe('graph.facebook.com');
    expect(subscribe?.body).toMatchObject({
      subscribed_fields: expect.stringContaining('comments'),
    });

    // Webhooks set up after connecting (Meta's own order): verifying them re-subscribes the account.
    calls = [];
    const verify = await app.inject({
      url: `/api/instagram/webhook?hub.mode=subscribe&hub.verify_token=${saved.body.webhookVerifyToken}&hub.challenge=7`,
    });
    expect(verify.body).toBe('7');
    for (let i = 0; i < 50 && !calls.some((c) => c.url.pathname.endsWith('/subscribed_apps')); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.find((c) => c.url.pathname.endsWith('/subscribed_apps'))?.url.host).toBe(
      'graph.facebook.com',
    );

    const media = await call<{ media: { id: string }[]; after?: string }>(
      'GET',
      '/api/instagram/media',
    );
    expect(media.body.media.map((m) => m.id)).toEqual(['m1']);
    // Older posts, one page back; the last page has nothing further.
    const older = await call<{ media: { id: string }[]; after?: string }>(
      'GET',
      `/api/instagram/media?after=${media.body.after}`,
    );
    expect(older.body.media.map((m) => m.id)).toEqual(['m2']);
    expect(older.body.after).toBeUndefined();
    // Posts a trigger watches, by id however old. Ones Instagram won't give, and Facebook Page
    // posts (page_post ids), come back without a picture.
    const looked = await call<{ media: { id: string; kind: string; thumbnail?: string }[] }>(
      'GET',
      '/api/instagram/media/lookup?ids=m9,gone,123_456',
    );
    expect(looked.body.media).toEqual([
      expect.objectContaining({
        id: 'm9',
        kind: 'reel',
        thumbnail: 'https://cdn.example.test/m9.jpg',
      }),
    ]);
    // With a second account, the picker asks for that account's posts by name.
    await db.insert(instagramAccounts).values({
      workspaceId: account?.workspaceId as string,
      igUserId: SECOND_IG,
      username: 'second',
      apiHost: 'facebook',
      accessTokenEnc: account?.accessTokenEnc as string,
    });
    const second = await call<{ media: { id: string }[] }>(
      'GET',
      `/api/instagram/media?account=${SECOND_IG}`,
    );
    expect(second.body.media.map((m) => m.id)).toEqual(['s1']);
    const first = await call<{ media: { id: string }[] }>('GET', '/api/instagram/media');
    expect(first.body.media.map((m) => m.id)).toEqual(['m1']);
    await db.delete(instagramAccounts).where(eq(instagramAccounts.igUserId, SECOND_IG));

    // A comment signed with the Meta app secret becomes a private reply through graph.facebook.com.
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Hello',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'a', type: 'message', data: { parts: [{ type: 'text', text: 'Hi!' }] } },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    await call('POST', '/api/triggers', { flowId: body.flow.id, config: { type: 'comment' } });
    calls = [];
    const res = await webhook(
      {
        object: 'instagram',
        entry: [
          {
            id: IG_ID,
            changes: [
              {
                field: 'comments',
                value: { id: 'c5', text: 'hi', from: { id: 'fan-igsid' }, media: { id: 'm1' } },
              },
            ],
          },
        ],
      },
      FB_SECRET,
    );
    expect(res.statusCode).toBe(200);
    await settled();
    const [sent] = sends();
    expect(sent?.url.host).toBe('graph.facebook.com');
    expect(sent?.url.pathname).toMatch(new RegExp(`/${IG_ID}/messages$`));
    expect(sent?.body).toEqual({ recipient: { comment_id: 'c5' }, message: { text: 'Hi!' } });
  });

  it('finds the account from the token’s granted targets when nothing is assigned', async () => {
    assignedEmpty = true;
    await call('PUT', '/api/instagram/settings', {
      loginUrl:
        'https://www.facebook.com/dialog/oauth?client_id=1076000000000001&config_id=2900000000000001',
      facebookAppSecret: FB_SECRET,
    });
    const start = new URL(String((await call('GET', '/api/instagram/connect')).headers.location));
    const back = await call(
      'GET',
      `/api/instagram/callback?code=abc&state=${encodeURIComponent(start.searchParams.get('state') ?? '')}`,
    );
    expect(String(back.headers.location)).toBe('/channels/instagram?connected=tgfromdebug');
    const debug = calls.find((c) => c.url.pathname.endsWith('/debug_token'));
    expect(debug?.url.searchParams.get('access_token')).toBe(`1076000000000001|${FB_SECRET}`);
  });

  it('asks for the account ID when Meta doesn’t say which account was shared', async () => {
    assignedEmpty = true;
    targetsEmpty = true;
    await call('PUT', '/api/instagram/settings', {
      loginUrl:
        'https://www.facebook.com/dialog/oauth?client_id=1076000000000001&config_id=2900000000000001',
      facebookAppSecret: FB_SECRET,
    });
    const start = new URL(String((await call('GET', '/api/instagram/connect')).headers.location));
    const back = await call(
      'GET',
      `/api/instagram/callback?code=abc&state=${encodeURIComponent(start.searchParams.get('state') ?? '')}`,
    );
    expect(String(back.headers.location)).toBe('/channels/instagram?account=needed');
    const settings = await call<{ accountIdNeeded: boolean }>('GET', '/api/instagram/settings');
    expect(settings.body.accountIdNeeded).toBe(true);

    // An ID the login didn't share fails at Meta.
    const wrong = await call('POST', '/api/instagram/accounts/by-id', {
      igUserId: '17841499999999999',
    });
    expect(wrong.body).toEqual({ error: 'not_shared' });

    const done = await call<{ accountIdNeeded: boolean; accounts: { username: string }[] }>(
      'POST',
      '/api/instagram/accounts/by-id',
      { igUserId: IG_ID },
    );
    expect(done.status).toBe(200);
    expect(done.body.accountIdNeeded).toBe(false);
    expect(done.body.accounts.map((a) => a.username)).toEqual(['tgfromdebug']);
    const [saved] = await db.select().from(instagramAccounts);
    expect(saved?.apiHost).toBe('facebook');
    expect(
      calls.some(
        (c) => c.method === 'POST' && c.url.pathname.endsWith(`/${IG_ID}/subscribed_apps`),
      ),
    ).toBe(true);
    // The kept token is used up.
    const again = await call('POST', '/api/instagram/accounts/by-id', { igUserId: IG_ID });
    expect(again.body).toEqual({ error: 'login_needed' });
  });

  it('says what to switch on when Instagram blocks messages from apps', async () => {
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Hello',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'a', type: 'message', data: { parts: [{ type: 'text', text: 'Hi!' }] } },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    await call('POST', '/api/triggers', { flowId: body.flow.id, config: { type: 'comment' } });
    const comment = (id: string, from: string) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          changes: [
            {
              field: 'comments',
              value: { id, text: 'hi', from: { id: from }, media: { id: 'm1' } },
            },
          ],
        },
      ],
    });
    type Status = { accounts: { statusDetail: string | null }[] };

    messagesOff = true;
    await webhook(comment('c7', 'fan-a'));
    await settled();
    const [failed] = await db.select().from(messages).where(eq(messages.status, 'failed'));
    expect(failed?.error).toContain('Allow access to messages');
    const flagged = await call<Status>('GET', '/api/instagram/settings');
    expect(flagged.body.accounts[0]?.statusDetail).toContain('Allow access to messages');

    // Switched on: the next reply goes through and the warning clears.
    messagesOff = false;
    await webhook(comment('c8', 'fan-b'));
    await settled();
    const cleared = await call<Status>('GET', '/api/instagram/settings');
    expect(cleared.body.accounts[0]?.statusDetail).toBeNull();

    // Meta's rate limit: the private reply waits, then goes out on a later try.
    rateLimitedSends = 1;
    await webhook(comment('c9', 'fan-c'));
    let waiting: typeof messages.$inferSelect | undefined;
    for (let i = 0; i < 100 && !waiting?.retryAt; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      [waiting] = await db.select().from(messages).where(eq(messages.status, 'queued'));
    }
    expect(waiting).toMatchObject({ attempts: 1, error: expect.stringContaining('hourly limit') });
    const retryAt = waiting?.retryAt as Date;
    const deps = { db, channels: allChannels(db, config.appSecret) };
    // Not before its time.
    await deliverStale({ ...deps, now: () => new Date(retryAt.getTime() - 60_000) });
    const [still] = await db
      .select()
      .from(messages)
      .where(eq(messages.id, waiting?.id ?? ''));
    expect(still?.status).toBe('queued');
    await deliverStale({ ...deps, now: () => new Date(retryAt.getTime() + 1000) });
    const [sent] = await db
      .select()
      .from(messages)
      .where(eq(messages.id, waiting?.id ?? ''));
    expect(sent).toMatchObject({ status: 'sent', attempts: 2, retryAt: null, error: null });
  });

  it('answers each person once per comment trigger, unless told every comment', async () => {
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Guide',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'a', type: 'message', data: { parts: [{ type: 'text', text: 'Hi!' }] } },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    const { body: made } = await call<{ trigger: { id: string } }>('POST', '/api/triggers', {
      flowId: body.flow.id,
      config: { type: 'comment', publicReplies: ['Check your DMs!'] },
    });
    const comment = (id: string, from: string) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          changes: [
            {
              field: 'comments',
              value: { id, text: `@friend${id}`, from: { id: from }, media: { id: 'm1' } },
            },
          ],
        },
      ],
    });
    const answered = () =>
      calls
        .filter((c) => c.method === 'POST')
        .map((c) => c.url.pathname.split('/').at(-1))
        .filter((p) => p === 'messages' || p === 'replies');

    // Tagging friends three times: one private reply and one public reply.
    for (const id of ['c1', 'c2', 'c3']) await webhook(comment(id, 'tagger'));
    await settled();
    expect(answered().sort()).toEqual(['messages', 'replies']);
    // Someone else is still answered.
    calls = [];
    await webhook(comment('c4', 'someone-else'));
    await settled();
    expect(answered().sort()).toEqual(['messages', 'replies']);

    // Every comment: the same person is answered again.
    await call('PATCH', `/api/triggers/${made.trigger.id}`, {
      config: { type: 'comment', publicReplies: ['Check your DMs!'], everyComment: true },
    });
    calls = [];
    await webhook(comment('c5', 'tagger'));
    await settled();
    expect(answered().sort()).toEqual(['messages', 'replies']);
  });

  it('finds a post by its link, and answers people who commented before', async () => {
    await connect();
    const found = await call<{ post: { id: string } }>(
      'GET',
      `/api/instagram/media/find?link=${encodeURIComponent('https://www.instagram.com/reel/ABCDE1/?igsh=xyz')}`,
    );
    expect(found.body.post.id).toBe('m1');
    const notAPost = await call('GET', '/api/instagram/media/find?link=hello');
    expect(notAPost.status).toBe(400);

    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Guide',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'a', type: 'message', data: { parts: [{ type: 'text', text: 'Here it is!' }] } },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    const { body: made } = await call<{ trigger: { id: string } }>('POST', '/api/triggers', {
      flowId: body.flow.id,
      config: { type: 'comment', keywords: ['GUIDE'], mediaIds: ['m1'] },
    });
    const path = `/api/triggers/${made.trigger.id}/earlier-comments`;
    // A draft has nothing to send yet.
    const draft = await call<{ problem?: string }>('GET', path);
    expect(draft.body.problem).toContain('Publish');
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});

    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    postComments = [
      {
        id: 'k2',
        text: 'GUIDE please',
        timestamp: ago(3600e3),
        from: { id: 'fan-k', username: 'kay' },
      },
      { id: 'k1', text: 'guide', timestamp: ago(7200e3), from: { id: 'fan-k', username: 'kay' } },
      { id: 'x1', text: 'love this', timestamp: ago(3600e3), from: { id: 'fan-x', username: 'x' } },
      { id: 'mine', text: 'GUIDE', timestamp: ago(60e3), from: { id: IG_ID } },
      {
        id: 'old',
        text: 'GUIDE',
        timestamp: ago(8 * 86400e3),
        from: { id: 'fan-o', username: 'o' },
      },
    ];
    type Found = { people: number; answered: number; tooOld: number; sample: string[] };
    const before = await call<Found>('GET', path);
    expect(before.body).toMatchObject({ people: 1, answered: 0, tooOld: 1, sample: ['kay'] });

    calls = [];
    const sent = await call<{ queued: number }>('POST', path, {});
    expect(sent.body.queued).toBe(1);
    await settled();
    // Their latest comment gets the private reply, once.
    const replies = calls.filter((c) => c.url.pathname.endsWith('/messages'));
    expect(replies.map((c) => (c.body as { recipient: unknown }).recipient)).toEqual([
      { comment_id: 'k2' },
    ]);
    const after = await call<Found>('GET', path);
    expect(after.body).toMatchObject({ people: 0, answered: 2 });
  });

  it('tells a real PDF link from a page that shows one', async () => {
    expect(await isPdfUrl('https://files.example.test/guide.pdf')).toBe(true);
    expect(await isPdfUrl('http://files.example.test/guide.pdf')).toBe(false);
    // What the builder shows under the file field.
    const page = await call('POST', '/api/instagram/check-file', {
      url: 'https://files.example.test/share/abc',
    });
    expect(page.body).toEqual({ pdf: false, reason: 'not_pdf', type: 'text/html' });
    // A PDF's own name is what Instagram shows on the document.
    const pdf = await call('POST', '/api/instagram/check-file', {
      url: 'https://files.example.test/Sling%20Inspection.pdf?sig=1',
    });
    expect(pdf.body).toEqual({ pdf: true, name: 'Sling Inspection.pdf' });
  });

  it('answers a trigger limited to one account only on that account', async () => {
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Hello',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'a', type: 'message', data: { parts: [{ type: 'text', text: 'Hi!' }] } },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    const config = { type: 'keyword', keywords: ['hello'], match: 'exact' };
    // Only this workspace's accounts.
    const stranger = await call('POST', '/api/triggers', {
      flowId: body.flow.id,
      config,
      accounts: ['999'],
    });
    expect(stranger.status).toBe(404);
    // Not one of this workspace's accounts either.
    const other = await call('POST', '/api/triggers', {
      flowId: body.flow.id,
      config,
      accounts: [SECOND_IG],
    });
    expect(other.status).toBe(404);
    const mine = await call<{ trigger: { id: string; accounts: string[] | null } }>(
      'POST',
      '/api/triggers',
      { flowId: body.flow.id, config, accounts: [IG_ID] },
    );
    expect(mine.body.trigger.accounts).toEqual([IG_ID]);

    const sends = () => calls.filter((c) => c.url.pathname.endsWith('/messages'));
    const dm = (mid: string) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            {
              sender: { id: 'fan-igsid' },
              recipient: { id: IG_ID },
              message: { mid, text: 'hello' },
            },
          ],
        },
      ],
    });
    calls = [];
    await webhook(dm('in-a'));
    await settled();
    expect(sends()).toHaveLength(1);

    // Limited to another account: this one's DMs go unanswered.
    await db
      .update(triggers)
      .set({ accounts: ['17841400000000777'] })
      .where(eq(triggers.id, mine.body.trigger.id));
    calls = [];
    await webhook(dm('in-b'));
    await settled();
    expect(sends()).toHaveLength(0);
  });

  it('handles a DM once, even when another delivery starts a pass mid-way', async () => {
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Hello',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'a', type: 'message', data: { parts: [{ type: 'text', text: 'Hi!' }] } },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    await call('POST', '/api/triggers', {
      flowId: body.flow.id,
      config: { type: 'keyword', keywords: ['hello'], match: 'exact' },
    });
    const dm = (message: object, sender = 'fan-igsid') => ({
      object: 'instagram',
      entry: [
        { id: IG_ID, messaging: [{ sender: { id: sender }, recipient: { id: IG_ID }, message }] },
      ],
    });
    calls = [];
    nextMids = ['out-1'];
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });

    await webhook(dm({ mid: 'in-1', text: 'hello' }));
    for (let i = 0; i < 100 && sends().length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    // While the reply is still going out, Instagram's echo of it arrives and starts another pass.
    // Its id isn't saved yet, so the echo waits rather than count as a person replying.
    await webhook({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            {
              sender: { id: IG_ID },
              recipient: { id: 'fan-igsid' },
              message: { mid: 'out-1', text: 'Hi!', is_echo: true },
            },
          ],
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await settled();
    const [fan] = await db.select().from(contacts);
    expect(fan?.automationPausedAt).toBeNull();

    expect(sends()).toHaveLength(1);
    const inbound = await db.select().from(messages).where(eq(messages.direction, 'in'));
    expect(inbound).toHaveLength(1);
  });

  it('fills in a contact from their Instagram profile once they message', async () => {
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Hello',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          {
            id: 'a',
            type: 'message',
            data: { parts: [{ type: 'text', text: 'Hi {{first_name | there}}!' }] },
          },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    await call('POST', '/api/triggers', {
      flowId: body.flow.id,
      config: { type: 'keyword', keywords: ['hello'], match: 'exact' },
    });
    const dm = (mid: string, text: string) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            { sender: { id: 'fan-igsid' }, recipient: { id: IG_ID }, message: { mid, text } },
          ],
        },
      ],
    });
    calls = [];
    await webhook(dm('in-1', 'hello'));
    await settled();

    // Fetched before the flow ran, so the very first reply knows their name.
    expect(sends()[0]?.body).toMatchObject({ message: { text: 'Hi Fan!' } });
    type Listed = { id: string; firstName: string; lastName: string; avatarVersion: number };
    const list = await call<{ contacts: Listed[] }>('GET', '/api/contacts');
    const fan = list.body.contacts[0];
    expect(fan).toMatchObject({ firstName: 'Fan', lastName: 'Person', username: 'fan_account' });
    expect(fan?.avatarVersion).toEqual(expect.any(Number));
    const detail = await call<{ identities: object[] }>('GET', `/api/contacts/${fan?.id}`);
    expect(detail.body.identities[0]).toMatchObject({
      displayName: 'Fan Person',
      followsUs: true,
      weFollow: false,
      followerCount: 12,
    });
    // The picture is kept here, since Instagram's link expires.
    const avatar = await app.inject({ url: `/api/contacts/${fan?.id}/avatar`, cookies });
    expect(avatar.headers['content-type']).toBe('image/jpeg');
    expect(avatar.body).toBe('fake-jpeg');

    // Every message reads the profile again (a follow can change any minute), but the picture
    // is copied at most once a week.
    calls = [];
    fanFollows = false;
    await webhook(dm('in-2', 'hello again'));
    await settled();
    expect(calls.some((c) => c.url.pathname.endsWith('/fan-igsid'))).toBe(true);
    expect(calls.some((c) => c.url.host === 'cdn.example.test')).toBe(false);
    const again = await call<{ identities: object[] }>('GET', `/api/contacts/${fan?.id}`);
    expect(again.body.identities[0]).toMatchObject({ followsUs: false });
  });

  it('answers story replies and story mentions with their own triggers', async () => {
    await connect();
    const make = async (name: string, text: string, config: object) => {
      const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
        name,
        starter: 'blank',
      });
      await call('PUT', `/api/flows/${body.flow.id}/draft`, {
        graph: {
          nodes: [
            { id: 'start', type: 'start' },
            { id: 'a', type: 'message', data: { parts: [{ type: 'text', text }] } },
          ],
          edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
        },
      });
      await call('POST', `/api/flows/${body.flow.id}/publish`, {});
      // Asked for on Facebook, but stories are Instagram's, so it listens there regardless.
      const made = await call<{ trigger: { channels: string[] | null } }>('POST', '/api/triggers', {
        flowId: body.flow.id,
        config,
        channels: ['facebook'],
      });
      return made.body.trigger;
    };
    expect(await make('Story', 'Thanks for the reply!', { type: 'story_reply' })).toMatchObject({
      channels: ['instagram'],
    });
    await make('Mention', 'Thanks for the shout-out!', { type: 'story_mention' });
    const dm = (mid: string, message: object) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            { sender: { id: 'fan-igsid' }, recipient: { id: IG_ID }, message: { mid, ...message } },
          ],
        },
      ],
    });

    calls = [];
    await webhook(
      dm('in-1', {
        text: 'love this 😍',
        reply_to: { mid: 'x', story: { id: 'story-1', url: 'https://cdn.example.test/story-1' } },
      }),
    );
    await settled();
    expect(sends()).toHaveLength(1);
    expect(sends()[0]?.body).toMatchObject({ message: { text: 'Thanks for the reply!' } });

    // A mention has no words, just the story it's in.
    calls = [];
    await webhook(
      dm('in-2', {
        attachments: [
          { type: 'story_mention', payload: { url: 'https://cdn.example.test/theirs' } },
        ],
      }),
    );
    await settled();
    expect(sends()).toHaveLength(1);
    expect(sends()[0]?.body).toMatchObject({ message: { text: 'Thanks for the shout-out!' } });

    // Answered by an automation, so under Bot (All shows it too).
    const inbox = await call<{ conversations: { last: { text: string } }[] }>(
      'GET',
      '/api/inbox?view=bot',
    );
    expect(inbox.body.conversations[0]?.last.text).toBe('Thanks for the shout-out!');
    type Detail = { messages: { content: { story?: object } }[] };
    const conversation = await call<{ conversations: { contactId: string }[] }>(
      'GET',
      '/api/inbox?view=all',
    );
    const detail = await call<Detail>(
      'GET',
      `/api/inbox/${conversation.body.conversations[0]?.contactId}`,
    );
    expect(detail.body.messages.map((m) => m.content.story).filter(Boolean)).toEqual([
      { kind: 'reply', id: 'story-1', url: 'https://cdn.example.test/story-1' },
      { kind: 'mention', url: 'https://cdn.example.test/theirs' },
    ]);
  });

  it('keeps the photos and cards people send', async () => {
    await connect();
    const dm = (mid: string, message: object) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            { sender: { id: 'fan-igsid' }, recipient: { id: IG_ID }, message: { mid, ...message } },
          ],
        },
      ],
    });
    const photo = 'https://lookaside.example.test/ig_messaging_cdn/?asset_id=1&signature=x';
    await webhook(dm('in-1', { attachments: [{ type: 'image', payload: { url: photo } }] }));
    await settled();
    // Another creator's automation answering in DMs, the way ManyChat does: a card with buttons.
    await webhook(
      dm('in-2', {
        attachments: [
          {
            type: 'template',
            payload: {
              generic: {
                elements: [
                  {
                    title: 'Here you go! 🎄 My Elf on a Shelf guide',
                    buttons: [
                      {
                        type: 'open_url',
                        url: 'https://bot.example.test/r?act=1',
                        title: 'Get the Elf guide',
                      },
                      { type: 'postback', title: 'Yes, send it over!', payload: 'ACT::1' },
                    ],
                  },
                ],
              },
            },
          },
        ],
      }),
    );
    await settled();

    const stored = await db
      .select({ content: messages.content })
      .from(messages)
      .where(eq(messages.direction, 'in'))
      .orderBy(messages.seq);
    expect(stored.map((m) => m.content)).toEqual([
      { kind: 'in', attachments: [{ type: 'image', url: photo }] },
      {
        kind: 'in',
        attachments: [
          {
            type: 'template',
            elements: [
              {
                title: 'Here you go! 🎄 My Elf on a Shelf guide',
                buttons: [
                  { title: 'Get the Elf guide', url: 'https://bot.example.test/r?act=1' },
                  { title: 'Yes, send it over!' },
                ],
              },
            ],
          },
        ],
      },
    ]);
    const inbox = await call<{ conversations: { last: { text: string } }[] }>('GET', '/api/inbox');
    expect(inbox.body.conversations[0]?.last.text).toBe('Here you go! 🎄 My Elf on a Shelf guide');
  });

  it('pauses automation when someone replies from the Instagram app', async () => {
    setEchoGraceMs(0);
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Hello',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'a', type: 'message', data: { parts: [{ type: 'text', text: 'Hi!' }] } },
        ],
        edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' }],
      },
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    await call('POST', '/api/triggers', {
      flowId: body.flow.id,
      config: { type: 'keyword', keywords: ['hello'], match: 'exact' },
    });
    const messaging = (m: object) => ({
      object: 'instagram',
      entry: [{ id: IG_ID, messaging: [m] }],
    });
    const dm = (mid: string, text: string) =>
      messaging({ sender: { id: 'fan-igsid' }, recipient: { id: IG_ID }, message: { mid, text } });
    const echo = (mid: string, text: string) =>
      messaging({
        sender: { id: IG_ID },
        recipient: { id: 'fan-igsid' },
        message: { mid, text, is_echo: true },
      });
    const fan = async () => (await db.select().from(contacts))[0];

    calls = [];
    nextMids = ['ours-1'];
    await webhook(dm('in-1', 'hello'));
    await settled();
    expect(sends()).toHaveLength(1);
    // The echo of our own reply changes nothing.
    await webhook(echo('ours-1', 'Hi!'));
    await settled();
    expect((await fan())?.automationPausedAt).toBeNull();

    // A reply typed in the Instagram app pauses automation for twelve hours.
    await webhook(echo('typed-1', 'Hey, it’s Todd here'));
    await settled();
    const paused = await fan();
    expect(paused?.automationPausedAt).toBeInstanceOf(Date);
    const hours = ((paused?.automationResumeAt?.getTime() ?? 0) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(11.9);
    expect(hours).toBeLessThanOrEqual(12);
    const [typed] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.externalId, 'typed-1'), eq(messages.direction, 'out')));
    expect(typed?.content).toMatchObject({
      byPerson: true,
      message: { parts: [{ type: 'text', text: 'Hey, it’s Todd here' }] },
    });

    // While paused, the keyword gets no automated reply.
    calls = [];
    await webhook(dm('in-2', 'hello'));
    await settled();
    expect(sends()).toHaveLength(0);

    // Twelve hours later the worker turns it back on.
    expect(await resumeDue(db, new Date(Date.now() + TAKEOVER_PAUSE + 1000))).toBe(1);
    expect((await fan())?.automationPausedAt).toBeNull();
    await webhook(dm('in-3', 'hello'));
    await settled();
    expect(sends()).toHaveLength(1);
  });

  it('keeps the photo or card a person sends from the Instagram app', async () => {
    setEchoGraceMs(0);
    await connect();
    const echo = (mid: string, message: object) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            {
              sender: { id: IG_ID },
              recipient: { id: 'fan-igsid' },
              message: { mid, is_echo: true, ...message },
            },
          ],
        },
      ],
    });
    const photo = 'https://lookaside.example.test/ig_messaging_cdn/?asset_id=2&signature=y';
    await webhook(echo('typed-1', { attachments: [{ type: 'image', payload: { url: photo } }] }));
    await settled();
    // Another tool still connected to the account (ManyChat, say) sends cards.
    await webhook(
      echo('typed-2', {
        attachments: [
          {
            type: 'template',
            payload: {
              generic: {
                elements: [
                  {
                    title: 'Christmas bags here!',
                    buttons: [{ type: 'postback', title: 'Send me the link', payload: 'X' }],
                  },
                ],
              },
            },
          },
        ],
      }),
    );
    await settled();

    const sent = await db
      .select({ content: messages.content })
      .from(messages)
      .where(eq(messages.direction, 'out'))
      .orderBy(messages.seq);
    expect(sent.map((m) => m.content)).toMatchObject([
      { byPerson: true, message: { parts: [{ type: 'image', url: photo }], buttons: [] } },
      {
        byPerson: true,
        message: {
          parts: [{ type: 'text', text: 'Christmas bags here!' }],
          buttons: [{ id: 'b1', kind: 'flow', label: 'Send me the link' }],
        },
      },
    ]);
    // Either one is a person taking over.
    expect((await db.select().from(contacts))[0]?.automationPausedAt).toBeInstanceOf(Date);
  });

  it('brings in recent DM history as read, closed conversations', async () => {
    await connect();
    // Someone Switchboard already knows: they wrote after it was connected.
    await webhook({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            {
              sender: { id: 'fan-igsid' },
              recipient: { id: IG_ID },
              message: { mid: 'live-1', text: 'hello again' },
            },
          ],
        },
      ],
    });
    await settled();
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const msg = (id: string, from: string, at: string, extra: object) => ({
      id,
      created_time: at,
      from: { id: from },
      message: '',
      ...extra,
    });
    const card = {
      generic_template: {
        title: 'Here you go! 🎄',
        cta: [{ title: 'Get the guide', type: 'web_url', url: 'https://bot.example.test/r' }],
      },
    };
    history = [
      [
        {
          id: 'conv-old-fan',
          updated_time: ago(1),
          participants: { data: [{ id: IG_ID }, { id: 'old-fan-igsid', username: 'old_fan' }] },
          // Newest first, as Meta lists them.
          messages: {
            data: [
              msg('h4', IG_ID, ago(1), { attachments: { data: [card] } }),
              msg('h3', 'old-fan-igsid', ago(1.01), { message: 'Send me the link' }),
              msg('h2', 'old-fan-igsid', ago(3), {
                story: { reply_to: { link: 'https://cdn.example.test/s', id: 's1' } },
              }),
              msg('h1', IG_ID, ago(20), { message: 'Too old to bring in' }),
            ],
          },
        },
        {
          id: 'conv-fan',
          updated_time: ago(0),
          participants: { data: [{ id: IG_ID }, { id: 'fan-igsid', username: 'fan_account' }] },
          messages: {
            data: [
              // Already here: Switchboard received it live, stamped a little after Instagram's time.
              msg('live-copy', 'fan-igsid', new Date(Date.now() - 3000).toISOString(), {
                message: 'hello again',
              }),
              msg('h5', 'fan-igsid', ago(2), { message: 'Do you ship to Canada?' }),
            ],
          },
        },
      ],
      [
        {
          id: 'conv-ancient',
          updated_time: ago(30),
          participants: { data: [{ id: IG_ID }, { id: 'ancient-igsid' }] },
          messages: { data: [msg('h0', 'ancient-igsid', ago(30), { message: 'hi' })] },
        },
      ],
    ];
    const [account] = await db.select().from(instagramAccounts);
    const deps = { db, appSecret: config.appSecret };
    expect(await importHistory(deps, account?.id ?? '', 14)).toEqual({
      conversations: 2,
      newContacts: 1,
      messages: 4,
      failed: 0,
    });

    type Listed = {
      contactId: string;
      username: string;
      status: string;
      unread: number;
      last: { text: string };
    };
    const all = await call<{ conversations: Listed[] }>('GET', '/api/inbox?view=all');
    expect(all.body.conversations).toHaveLength(2);
    const oldFan = all.body.conversations.find((c) => c.username === 'old_fan');
    expect(oldFan).toMatchObject({
      status: 'closed',
      unread: 0,
      last: { text: 'Here you go! 🎄' },
    });
    // The one Switchboard already had keeps its unread live message, and nothing more.
    expect(all.body.conversations.find((c) => c.username === 'fan_account')?.unread).toBe(1);
    const open = await call<{ conversations: Listed[] }>('GET', '/api/inbox?view=open');
    expect(open.body.conversations.map((c) => c.username)).toEqual(['fan_account']);

    type Detail = { messages: { by: string; content: Record<string, unknown> }[] };
    const thread = await call<Detail>('GET', `/api/inbox/${oldFan?.contactId}`);
    expect(thread.body.messages).toMatchObject([
      {
        by: 'them',
        content: { story: { kind: 'reply', id: 's1', url: 'https://cdn.example.test/s' } },
      },
      { by: 'them', content: { text: 'Send me the link', imported: true } },
      {
        by: 'Before Switchboard',
        content: {
          message: {
            parts: [{ type: 'text', text: 'Here you go! 🎄' }],
            buttons: [{ kind: 'url', label: 'Get the guide', url: 'https://bot.example.test/r' }],
          },
        },
      },
    ]);
    const fanThread = await call<Detail>(
      'GET',
      `/api/inbox/${all.body.conversations.find((c) => c.username === 'fan_account')?.contactId}`,
    );
    expect(fanThread.body.messages.map((m) => m.content.text)).toEqual([
      'Do you ship to Canada?',
      'hello again',
    ]);
    // Their name and picture came along, as when someone new messages.
    const [named] = await db
      .select()
      .from(contacts)
      .where(eq(contacts.id, oldFan?.contactId ?? ''));
    expect(named).toMatchObject({ firstName: 'Old', lastName: 'Fan' });
    expect(await db.select().from(contactAvatars)).toHaveLength(2);

    // Running it again brings nothing twice.
    expect(await importHistory(deps, account?.id ?? '', 14)).toMatchObject({ messages: 0 });
    expect(await db.select().from(messages)).toHaveLength(5);
  });

  it('runs a conversation from the inbox', async () => {
    await connect();
    const dm = (mid: string, text: string) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            { sender: { id: 'fan-igsid' }, recipient: { id: IG_ID }, message: { mid, text } },
          ],
        },
      ],
    });
    type Listed = {
      conversations: {
        contactId: string;
        unread: number;
        status: string;
        last: { text: string };
      }[];
      counts: Record<string, number>;
    };
    await webhook(dm('in-1', 'Hi there'));
    await settled();

    const inbox = await call<Listed>('GET', '/api/inbox');
    expect(inbox.body.conversations).toHaveLength(1);
    const conv = inbox.body.conversations[0];
    expect(conv).toMatchObject({ unread: 1, status: 'open', last: { text: 'Hi there' } });
    const id = conv?.contactId ?? '';
    expect((await call('GET', '/api/inbox/summary')).body).toEqual({ unread: 1 });
    await call('POST', `/api/inbox/${id}/read`, {});
    expect((await call('GET', '/api/inbox/summary')).body).toEqual({ unread: 0 });

    // A reply typed here goes out through Instagram and pauses automation like one from the app.
    calls = [];
    const sent = await call('POST', `/api/inbox/${id}/reply`, { text: 'Hey! Todd here.' });
    expect(sent.body).toMatchObject({ message: { status: 'sent' } });
    expect(sends()[0]?.body).toMatchObject({
      recipient: { id: 'fan-igsid' },
      message: { text: 'Hey! Todd here.' },
    });
    const [paused] = await db.select().from(contacts).where(eq(contacts.id, id));
    expect(paused?.automationResumeAt).toBeInstanceOf(Date);
    type Detail = {
      messages: { direction: string; by: string }[];
      notes: { text: string }[];
      team: { id: string }[];
    };
    const detail = await call<Detail>('GET', `/api/inbox/${id}`);
    expect(detail.body.messages.map((m) => [m.direction, m.by])).toEqual([
      ['in', 'them'],
      ['out', 'Todd'],
    ]);

    // Closed, then reopened by their next message.
    await call('POST', `/api/inbox/${id}/status`, { status: 'closed' });
    expect((await call<Listed>('GET', '/api/inbox?view=closed')).body.counts.closed).toBe(1);
    await webhook(dm('in-2', 'One more thing'));
    await settled();
    const [reopened] = await db.select().from(contacts).where(eq(contacts.id, id));
    expect(reopened?.conversationStatus).toBe('open');

    // Notes stay internal; assigning puts it under Mine.
    await call('POST', `/api/inbox/${id}/note`, { text: 'Wants the PDF in Spanish' });
    const me = detail.body.team[0]?.id;
    await call('POST', `/api/inbox/${id}/assign`, { userId: me });
    const after = await call<Detail>('GET', `/api/inbox/${id}`);
    expect(after.body.notes.map((n) => n.text)).toEqual(['Wants the PDF in Spanish']);
    expect((await call<Listed>('GET', '/api/inbox?view=mine')).body.conversations).toHaveLength(1);
    expect(sends()).toHaveLength(1); // the note went nowhere
  });

  it('rejects unsigned webhooks', async () => {
    await connect();
    const res = await webhook(
      { object: 'instagram', entry: [] },
      'wrong-secret-wrong-secret-wrong!',
    );
    expect(res.statusCode).toBe(401);
    expect(await db.select().from(webhookEvents)).toEqual([]);
  });

  it('turns a comment into a private reply, then continues in DMs', async () => {
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Workshop',
      starter: 'lead_magnet',
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    await call('POST', '/api/triggers', {
      flowId: body.flow.id,
      config: {
        type: 'comment',
        keywords: ['workshop'],
        match: 'contains',
        mediaIds: [],
        publicReplies: ['Check your DMs!'],
      },
    });
    calls = [];

    const comment = {
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          changes: [
            {
              field: 'comments',
              value: {
                id: 'c1',
                text: 'Workshop please!',
                from: { id: 'fan-igsid', username: 'fan_account' },
                media: { id: 'm1' },
              },
            },
          ],
        },
      ],
    };
    expect((await webhook(comment)).statusCode).toBe(200);
    await settled();

    // The worksheet goes out in the one private reply, with a tap for more beside it.
    const [first] = sends();
    expect(first?.body).toMatchObject({
      recipient: { comment_id: 'c1' },
      message: {
        attachment: {
          type: 'template',
          payload: { template_type: 'button', text: expect.stringContaining('free worksheet') },
        },
      },
    });
    if (!first) throw new Error('no private reply was sent');
    const buttons = (
      first.body as {
        message: {
          attachment: { payload: { buttons: { type: string; title: string; payload?: string }[] } };
        };
      }
    ).message.attachment.payload.buttons;
    expect(buttons.map((b) => [b.type, b.title])).toEqual([
      ['web_url', 'Get the worksheet'],
      ['postback', 'Send me more'],
    ]);
    expect(calls.find((c) => c.url.pathname.endsWith('/c1/replies'))?.body).toEqual({
      message: 'Check your DMs!',
    });
    // A comment isn't consent: Instagram isn't asked for their profile yet.
    expect(calls.some((c) => c.url.pathname.endsWith('/fan-igsid'))).toBe(false);

    // They tap "Send me more": now they're talking to us, so their name and photo come in
    // before the next message, which can greet them by name.
    const tap = {
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            {
              sender: { id: 'fan-igsid' },
              recipient: { id: IG_ID },
              postback: { mid: 'in-1', title: 'Send me more', payload: buttons[1]?.payload },
            },
          ],
        },
      ],
    };
    await webhook(tap);
    await settled();
    expect(calls.some((c) => c.url.pathname.endsWith('/fan-igsid'))).toBe(true);
    const second = sends()[1];
    expect(second?.body).toMatchObject({
      recipient: { id: 'fan-igsid' },
      message: { text: expect.stringContaining('Love it, Fan! What’s your email?') },
    });

    const contacts = await call<{
      contacts: {
        id: string;
        username: string;
        firstName: string;
        lastName: string;
        tags: string[];
      }[];
    }>('GET', '/api/contacts');
    const fan = contacts.body.contacts[0];
    expect(fan).toMatchObject({
      username: 'fan_account',
      firstName: 'Fan',
      lastName: 'Person',
      tags: ['workshop-interest'],
    });
    const avatar = await app.inject({ url: `/api/contacts/${fan?.id}/avatar`, cookies });
    expect(avatar.body).toBe('fake-jpeg');

    // Our own account commenting is ignored.
    calls = [];
    await webhook({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          changes: [
            {
              field: 'comments',
              value: { id: 'c2', text: 'workshop', from: { id: IG_ID }, media: { id: 'm1' } },
            },
          ],
        },
      ],
    });
    await settled();
    expect(sends()).toEqual([]);
  });

  it('checks they follow before sending, asking again on each tap', async () => {
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Follow first',
      starter: 'follow_first',
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    calls = [];
    fanFollows = false;

    type Card = {
      text: string;
      buttons: { type: string; title: string; url?: string; payload?: string }[];
    };
    const cardOf = (n: number) =>
      (sends()[n]?.body as { message: { attachment: { payload: Card } } } | undefined)?.message
        .attachment.payload;
    const tap = (mid: string, button?: { title: string; payload?: string }) => ({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          messaging: [
            {
              sender: { id: 'fan-igsid' },
              recipient: { id: IG_ID },
              postback: { mid, title: button?.title, payload: button?.payload },
            },
          ],
        },
      ],
    });

    // The template's own comment trigger: any post, "guide" anywhere in the comment.
    await webhook({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          changes: [
            {
              field: 'comments',
              value: {
                id: 'c1',
                text: 'Guide please!',
                from: { id: 'fan-igsid', username: 'fan_account' },
                media: { id: 'm1' },
              },
            },
          ],
        },
      ],
    });
    await settled();
    // Instagram won't say after a comment, so the private reply asks them to follow, with a link
    // to the connected account's own profile.
    expect(sends()[0]?.body).toMatchObject({ recipient: { comment_id: 'c1' } });
    const ask = cardOf(0);
    expect(ask?.text).toMatch(/Make sure you’re following me/);
    expect(ask?.buttons.map((b) => [b.type, b.title, b.url])).toEqual([
      ['web_url', 'Follow me', 'https://www.instagram.com/tgtest'],
      ['postback', 'I’m following', undefined],
    ]);
    expect(calls.find((c) => c.url.pathname.endsWith('/c1/replies'))?.body).toEqual({
      message: 'Sent you a DM 💌',
    });

    // "I'm following" before they have: Instagram is asked, and says no.
    await webhook(tap('in-1', ask?.buttons[1]));
    await settled();
    const notYet = cardOf(1);
    expect(notYet?.text).toMatch(/I don’t see the follow yet/);

    // They follow, then tap again: the check is fresh, and the link goes out.
    fanFollows = true;
    await webhook(tap('in-2', notYet?.buttons[1]));
    await settled();
    expect(sends()[2]?.body).toMatchObject({ recipient: { id: 'fan-igsid' } });
    expect(cardOf(2)?.text).toMatch(/Thanks for following/);
    expect(cardOf(2)?.buttons.map((b) => b.title)).toEqual(['Get the guide']);
    const contacts = await call<{ contacts: { tags: string[] }[] }>('GET', '/api/contacts');
    expect(contacts.body.contacts[0]?.tags).toEqual(['guide-sent']);
  });

  it('holds a second message after a comment until the person writes back', async () => {
    await connect();
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', {
      name: 'Two messages',
      starter: 'blank',
    });
    await call('PUT', `/api/flows/${body.flow.id}/draft`, {
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'a', type: 'message', data: { parts: [{ type: 'text', text: 'First' }] } },
          { id: 'b', type: 'message', data: { parts: [{ type: 'text', text: 'Second' }] } },
        ],
        edges: [
          { id: 'e1', source: 'start', sourceHandle: 'next', target: 'a' },
          { id: 'e2', source: 'a', sourceHandle: 'next', target: 'b' },
        ],
      },
    });
    await call('POST', `/api/flows/${body.flow.id}/publish`, {});
    await call('POST', '/api/triggers', { flowId: body.flow.id, config: { type: 'comment' } });
    calls = [];

    await webhook({
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          changes: [
            {
              field: 'comments',
              value: { id: 'c9', text: 'hello', from: { id: 'fan-igsid' }, media: { id: 'm1' } },
            },
          ],
        },
      ],
    });
    await settled();
    expect(sends().map((c) => c.body)).toEqual([
      { recipient: { comment_id: 'c9' }, message: { text: 'First' } },
    ]);
    const held = await db
      .select({ status: messages.status, error: messages.error })
      .from(messages)
      .where(eq(messages.status, 'blocked'));
    expect(held).toEqual([
      { status: 'blocked', error: expect.stringContaining('one reply to a comment') },
    ]);
  });

  it('marks an account disconnected when the app is removed, and refreshes tokens', async () => {
    await connect();
    await db.update(instagramAccounts).set({
      tokenExpiresAt: new Date(Date.now() + 5 * 86_400_000),
      updatedAt: new Date(Date.now() - 2 * 86_400_000),
    });
    expect(await refreshExpiringTokens(db, config.appSecret)).toBe(1);
    expect(calls.some((c) => c.url.pathname.endsWith('/refresh_access_token'))).toBe(true);

    const res = await app.inject({
      method: 'POST',
      url: '/api/instagram/deauthorize',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `signed_request=${encodeURIComponent(signRequest({ algorithm: 'HMAC-SHA256', user_id: IG_ID }, IG_SECRET))}`,
    });
    expect(res.statusCode).toBe(200);
    const [account] = await db.select().from(instagramAccounts);
    expect(account?.status).toBe('disconnected');
  });

  it('serves the bundled setup guide', async () => {
    const res = await call<{ markdown: string; source: string }>(
      'GET',
      '/api/guides/connect-instagram',
    );
    expect(res.body).toMatchObject({ source: 'bundled' });
    expect(res.body.markdown).toMatch(/## step: webhooks \|/);
  });
});
