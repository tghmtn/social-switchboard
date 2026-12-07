import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { createDb, runMigrations } from './db/client';
import { defaultChannels } from './runtime/channels';

// The AI connector end to end: Claude registers, the person allows it while signed in, Claude
// swaps the code for tokens, then drives automations, contacts and the Simulator through /mcp.
const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('the MCP connector', () => {
  const config = {
    ...loadConfig({
      NODE_ENV: 'test',
      TZ: 'America/Denver',
      PUBLIC_URL: 'https://sb.example.test',
    }),
    databaseUrl: databaseUrl ?? '',
  };
  const { db, pool } = createDb(config.databaseUrl);
  let app: FastifyInstance;
  let cookies: Record<string, string> = {};
  let setups = 0;
  const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

  beforeAll(async () => {
    await runMigrations(db, config.migrationsDir);
    app = await buildApp({ db, config, channels: defaultChannels() }, false);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate workspaces, users, oauth_clients cascade`);
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup',
      remoteAddress: `10.0.7.${++setups}`,
      payload: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.test',
        password: 'a long enough password',
        workspaceName: 'Test',
      },
    });
    const session = res.cookies.find((c) => c.name === 'ss_session');
    cookies = session ? { ss_session: session.value } : {};
  });

  const form = (fields: Record<string, string>) => ({
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(fields).toString(),
  });

  /** The whole OAuth dance, as Claude does it. */
  async function connect() {
    const registered = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      payload: { client_name: 'Claude', redirect_uris: [REDIRECT] },
    });
    expect(registered.statusCode).toBe(201);
    const clientId = registered.json().client_id as string;
    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: 'https://sb.example.test/mcp',
    });
    const asking = await app.inject({ url: `/api/oauth/authorize?${query}`, cookies });
    expect(asking.json()).toMatchObject({ app: 'Claude', redirectHost: 'claude.ai' });
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/oauth/authorize',
      cookies,
      payload: { ...Object.fromEntries(query), allow: true },
    });
    const back = new URL(allowed.json().redirect);
    expect(back.searchParams.get('state')).toBe('xyz');
    const code = back.searchParams.get('code') ?? '';
    const tokens = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }),
    });
    expect(tokens.statusCode).toBe(200);
    return {
      clientId,
      code,
      verifier,
      ...(tokens.json() as { access_token: string; refresh_token: string }),
    };
  }

  let ids = 0;
  const rpc = async (token: string, method: string, params?: object) => {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: '2.0', id: ++ids, method, params },
    });
    return res.json() as { result?: Record<string, unknown>; error?: { message: string } };
  };
  const callTool = async (token: string, name: string, args: object = {}) => {
    const { result, error } = await rpc(token, 'tools/call', { name, arguments: args });
    if (error) throw new Error(error.message);
    const r = result as { content: { text: string }[]; isError: boolean };
    const text = r.content[0]?.text ?? '';
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { isError: r.isError, text, data: data as Record<string, unknown> & unknown[] };
  };

  it('points an unsigned request at the sign-in metadata', async () => {
    const res = await app.inject({ method: 'POST', url: '/mcp', payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toContain(
      'https://sb.example.test/.well-known/oauth-protected-resource/mcp',
    );
    const meta = await app.inject({ url: '/.well-known/oauth-protected-resource/mcp' });
    expect(meta.json()).toMatchObject({
      resource: 'https://sb.example.test/mcp',
      authorization_servers: ['https://sb.example.test'],
    });
    const server = await app.inject({ url: '/.well-known/oauth-authorization-server' });
    expect(server.json()).toMatchObject({
      token_endpoint: 'https://sb.example.test/oauth/token',
      code_challenge_methods_supported: ['S256'],
    });
  });

  it('signs in once per code, rotates refresh tokens, and refuses the wrong verifier', async () => {
    const { clientId, code, verifier, refresh_token } = await connect();
    const again = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }),
    });
    expect(again.json().error).toBe('invalid_grant');

    const refreshed = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({ grant_type: 'refresh_token', client_id: clientId, refresh_token }),
    });
    expect(refreshed.statusCode).toBe(200);
    expect((await rpc(refreshed.json().access_token, 'ping')).result).toEqual({});
    const reused = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({ grant_type: 'refresh_token', client_id: clientId, refresh_token }),
    });
    expect(reused.json().error).toBe('invalid_grant');

    // Someone else's verifier (an intercepted code) gets nothing.
    const other = await connect();
    const wrong = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({
        grant_type: 'authorization_code',
        client_id: other.clientId,
        code: other.code,
        redirect_uri: REDIRECT,
        code_verifier: 'x'.repeat(43),
      }),
    });
    expect(wrong.json().error).toBe('invalid_grant');

    // Declining sends the app back with an error and no code.
    const declined = await app.inject({
      method: 'POST',
      url: '/api/oauth/authorize',
      cookies,
      payload: {
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: 'code',
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256',
        allow: false,
      },
    });
    expect(new URL(declined.json().redirect).searchParams.get('error')).toBe('access_denied');

    // A token only works on /mcp, not the app's API.
    const { access_token } = await connect();
    const api = await app.inject({
      url: '/api/flows',
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(api.statusCode).toBe(401);
  });

  it('builds, copies, checks and tests automations, and works the contacts and Inbox', async () => {
    const { access_token: token } = await connect();
    const init = await rpc(token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(init.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
    });
    const listed = (await rpc(token, 'tools/list')).result as {
      tools: { name: string; inputSchema: { type: string } }[];
    };
    const names = listed.tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['get_automation_guide', 'copy_flow', 'send_reply']),
    );
    expect(listed.tools.every((t) => t.inputSchema.type === 'object')).toBe(true);
    // Notifications get no answer.
    const note = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(note.statusCode).toBe(202);

    const overview = await callTool(token, 'get_overview');
    expect(overview.data.you).toMatchObject({ email: 'ada@example.test' });

    const graph = {
      nodes: [
        { id: 'start', type: 'start', data: {} },
        {
          id: 'hello',
          type: 'message',
          data: {
            parts: [{ type: 'text', text: 'Here is the kit!' }],
            buttons: [
              { id: 'b1', kind: 'url', label: 'Get the kit', url: 'https://shop.example/kit' },
            ],
          },
        },
      ],
      edges: [{ source: 'start', sourceHandle: 'next', target: 'hello' }],
    };
    const made = await callTool(token, 'create_flow', { name: 'Advent kit', graph });
    expect(made.isError).toBe(false);
    const flowId = made.data.flowId as string;
    const added = await callTool(token, 'add_trigger', {
      flowId,
      config: {
        type: 'comment',
        keywords: ['ADVENT'],
        match: 'contains',
        mediaIds: ['111'],
        publicReplies: [],
      },
    });
    expect(added.isError).toBe(false);

    // Not published: nothing answers yet, but it shows up as a match that isn't live.
    let which = await callTool(token, 'which_automation', { text: 'advent please', postId: '111' });
    expect(which.data.answeredBy).toBeNull();
    expect((which.data.alsoMatching as { live: boolean }[])[0]?.live).toBe(false);

    expect((await callTool(token, 'publish_flow', { flowId })).isError).toBe(false);
    which = await callTool(token, 'which_automation', { text: 'Advent 🙌', postId: '111' });
    expect(which.data.answeredBy).toMatchObject({ automation: 'Advent kit', live: true });

    // The same thing for another reel and word: copy, point its trigger elsewhere, publish.
    const copy = await callTool(token, 'copy_flow', { flowId, name: 'Advent kit, CHRIST' });
    const copyTrigger = (copy.data.triggers as { id: string }[])[0]?.id;
    const changed = await callTool(token, 'update_trigger', {
      triggerId: copyTrigger,
      keywords: ['CHRIST'],
      mediaIds: ['222'],
    });
    expect(changed.data.config).toMatchObject({
      keywords: ['CHRIST'],
      mediaIds: ['222'],
      match: 'contains',
    });
    await callTool(token, 'publish_flow', { flowId: copy.data.flowId });
    which = await callTool(token, 'which_automation', { text: 'christ', postId: '222' });
    expect(which.data.answeredBy).toMatchObject({ automation: 'Advent kit, CHRIST' });
    // The original still answers its own reel.
    which = await callTool(token, 'which_automation', { text: 'advent', postId: '111' });
    expect(which.data.answeredBy).toMatchObject({ automation: 'Advent kit' });
    const listedTriggers = await callTool(token, 'list_triggers', { keyword: 'christ' });
    expect(listedTriggers.data).toHaveLength(1);

    // The Simulator, through the real trigger: comment, get the kit.
    const sim = await callTool(token, 'simulate', {
      action: 'comment',
      text: 'ADVENT',
      postId: '111',
    });
    expect(JSON.stringify(sim.data.transcript)).toContain('Get the kit');

    // Activity leaves Simulator runs out.
    const activity = await callTool(token, 'get_flow_activity', { flowId });
    expect(activity.data.counts).toMatchObject({ started: 0 });

    // Contacts: the Simulator made one; tag it, find it by tag.
    const found = await callTool(token, 'find_contacts', {});
    const contactId = (found.data.contacts as { id: string }[])[0]?.id;
    expect(contactId).toBeTruthy();
    expect(
      (await callTool(token, 'tag_contacts', { contactIds: [contactId], add: ['vip'] })).isError,
    ).toBe(false);
    const tagged = await callTool(token, 'find_contacts', { tag: 'vip' });
    expect(tagged.data.total).toBe(1);
    expect(
      (await callTool(token, 'update_contact', { contactId, fields: { interest: 'yw' } })).isError,
    ).toBe(false);

    // Inbox: Simulator conversations stay out of it.
    const inbox = await callTool(token, 'list_conversations', { view: 'all' });
    expect(inbox.data.conversations).toEqual([]);

    // Bad input is explained, not thrown.
    const bad = await callTool(token, 'update_trigger', { triggerId: 'nope' });
    expect(bad.isError).toBe(true);

    // Changes are logged with the assistant's actions.
    const log = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from ai_actions where decision = 'connector'`,
    );
    expect(log.rows[0]?.n).toBeGreaterThan(5);
  });
});
