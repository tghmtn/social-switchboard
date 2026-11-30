import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { createDb, runMigrations } from './db/client';
import { linkTaps, messages, type OutboundContent } from './db/schema';
import { defaultChannels } from './runtime/channels';

// Link taps: a link button goes through /l/... on the way, which counts the tap, so a flow can
// nudge only the people who didn't tap. Driven through Test chat, whose links count too.
const databaseUrl = process.env.TEST_DATABASE_URL;

type SimMessage = {
  id: string;
  direction: 'in' | 'out';
  content: {
    kind: string;
    message?: {
      parts: { type: string; text?: string }[];
      buttons: { id: string; kind: string; label: string; url?: string }[];
    };
    links?: Record<string, string>;
  };
};

const NUDGE = 'Still curious? Tap the link ⬆️';
const graph = {
  nodes: [
    { id: 'start', type: 'start', data: {}, position: { x: 0, y: 0 } },
    {
      id: 'links',
      type: 'message',
      position: { x: 300, y: 0 },
      data: {
        parts: [{ type: 'text', text: 'Here are my favorites' }],
        buttons: [
          { id: 'shop', kind: 'url', label: 'Shop', url: 'https://example.com/shop?ref=abc' },
          {
            id: 'follow',
            kind: 'url',
            label: 'Follow me',
            url: 'https://www.instagram.com/studio',
          },
        ],
      },
    },
    {
      id: 'wait',
      type: 'delay',
      position: { x: 600, y: 0 },
      data: { mode: 'duration', amount: 1, unit: 'hours' },
    },
    {
      id: 'check',
      type: 'condition',
      position: { x: 900, y: 0 },
      data: {
        cases: [{ id: 'no', match: 'all', rules: [{ subject: 'tapped_link', op: 'no' }] }],
      },
    },
    {
      id: 'nudge',
      type: 'message',
      position: { x: 1200, y: 0 },
      data: { parts: [{ type: 'text', text: NUDGE }] },
    },
  ],
  edges: [
    { id: 'e1', source: 'start', sourceHandle: 'next', target: 'links' },
    { id: 'e2', source: 'links', sourceHandle: 'next', target: 'wait' },
    { id: 'e3', source: 'wait', sourceHandle: 'next', target: 'check' },
    { id: 'e4', source: 'check', sourceHandle: 'no', target: 'nudge' },
  ],
};

describe.skipIf(!databaseUrl)('link taps', () => {
  const config = { ...loadConfig({ NODE_ENV: 'test' }), databaseUrl: databaseUrl ?? '' };
  const { db, pool } = createDb(config.databaseUrl);
  let app: FastifyInstance;
  let cookies: Record<string, string> = {};
  /** What the channel was handed to send, as Instagram would get it. */
  const handed: OutboundContent[] = [];
  const channels = defaultChannels().set('simulator', {
    id: 'simulator',
    send: async (_target, content) => {
      handed.push(content);
      return { status: 'sent' };
    },
  });

  const call = async <T = Record<string, unknown>>(
    method: InjectOptions['method'],
    url: string,
    payload?: object,
  ) => {
    const res = await app.inject({ method, url, payload, cookies });
    return { status: res.statusCode, body: res.json() as T };
  };
  const transcript = async () =>
    (await call<{ messages: SimMessage[] }>('GET', '/api/simulator')).body.messages;
  const texts = (ms: SimMessage[]) =>
    ms.flatMap((m) => m.content.message?.parts.map((p) => p.text) ?? []);
  /** Someone on their phone, without our session. */
  const tap = (url: string, userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)') =>
    app.inject({ method: 'GET', url, headers: { 'user-agent': userAgent } });

  beforeAll(async () => {
    await runMigrations(db, config.migrationsDir);
    app = await buildApp({ db, config, channels }, false);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate workspaces, users cascade`);
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        firstName: 'Brittany',
        email: 'owner@example.test',
        password: 'a long enough password',
        workspaceName: 'Studio',
      },
    });
    const session = res.cookies.find((c) => c.name === 'ss_session');
    cookies = session ? { ss_session: session.value } : {};
  });

  it('nudges only the people who didn’t tap the link', async () => {
    const { body } = await call<{ flow: { id: string } }>('POST', '/api/flows', { name: 'Hair' });
    const flowId = body.flow.id;
    expect((await call('PUT', `/api/flows/${flowId}/draft`, { graph })).status).toBe(200);

    // No tap: an hour later, the nudge.
    await call('POST', '/api/simulator/start', { flowId });
    await call('POST', '/api/simulator/fast-forward');
    expect(texts(await transcript())).toEqual(['Here are my favorites', NUDGE]);

    // A tap: counted on the way to the link, and no nudge.
    await call('POST', '/api/simulator/reset');
    await call('POST', '/api/simulator/start', { flowId });
    const sent = (await transcript()).find((m) => m.content.message?.buttons.length);
    const via = `/l/${sent?.id}/shop`;
    // Sent through this install, which counts the tap. Instagram opens its own links in the app,
    // so those go straight there.
    expect(handed.at(-1)?.message.buttons.map((b) => (b.kind === 'url' ? b.url : ''))).toEqual([
      `${config.publicUrl}${via}`,
      'https://www.instagram.com/studio',
    ]);
    // Test chat shows the real link, and its button goes the same way.
    expect(sent?.content.message?.buttons[0]?.url).toBe('https://example.com/shop?ref=abc');
    expect(sent?.content.links).toEqual({ shop: via });

    // A link preview isn't a tap.
    const preview = await tap(via, 'facebookexternalhit/1.1');
    expect(preview.statusCode).toBe(302);
    expect(await db.select().from(linkTaps)).toEqual([]);

    const res = await tap(via);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('https://example.com/shop?ref=abc');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(await db.select({ buttonId: linkTaps.buttonId }).from(linkTaps)).toEqual([
      { buttonId: 'shop' },
    ]);

    await call('POST', '/api/simulator/fast-forward');
    expect(texts(await transcript())).toEqual(['Here are my favorites']);

    // What's kept (and shown in the Inbox) is the real link.
    const [stored] = await db
      .select({ content: messages.content })
      .from(messages)
      .where(eq(messages.id, sent?.id ?? ''));
    expect(stored?.content.kind === 'out' && stored.content.message.buttons[0]).toMatchObject({
      url: 'https://example.com/shop?ref=abc',
    });
  });

  it('turns away links that were never sent', async () => {
    expect((await tap('/l/00000000-0000-4000-8000-000000000000/shop')).statusCode).toBe(404);
    expect((await tap('/l/not-a-message/shop')).statusCode).toBe(404);
  });
});
