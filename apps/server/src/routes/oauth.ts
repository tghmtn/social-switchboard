import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { RouteDeps } from '../app';
import {
  clientAllowsRedirect,
  findClient,
  findLiveToken,
  issueToken,
  pkceMatches,
  redirectAllowed,
  registerClient,
  revokeToken,
  SCOPE,
  useUp,
} from '../auth/oauth';
import { requireWorkspace, who } from './guard';

// OAuth for AI connectors (see auth/oauth.ts). The public half: the metadata Claude reads to find
// us, registering, and swapping a sign-in code for tokens. Claude calls these from its own servers,
// so they answer any origin and never use cookies.

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, MCP-Protocol-Version',
};

const send = (reply: FastifyReply, body: unknown, status = 200) =>
  reply
    .code(status)
    .headers({ ...CORS, 'cache-control': 'no-store' })
    .send(body);
const oauthError = (reply: FastifyReply, error: string, description?: string, status = 400) =>
  send(reply, { error, ...(description ? { error_description: description } : {}) }, status);

export const oauthPublicRoutes =
  ({ db, config }: RouteDeps): FastifyPluginAsync =>
  async (app) => {
    // Token and revoke requests are form-encoded (JSON works too); only in this plugin.
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 16 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))),
    );

    const base = config.publicUrl;
    const params = (body: unknown) =>
      z
        .record(z.string(), z.unknown())
        .catch({})
        .parse(body ?? {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === 'string' ? v : undefined);

    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/*',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/*',
      '/oauth/register',
      '/oauth/token',
      '/oauth/revoke',
    ])
      app.options(path, (_req, reply) => reply.code(204).headers(CORS).send());

    /** RFC 9728: /mcp is protected by this install's own sign-in. */
    const resource = (_req: unknown, reply: FastifyReply) =>
      send(reply, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: [SCOPE],
        resource_name: 'Social Switchboard',
      });
    app.get('/.well-known/oauth-protected-resource', resource);
    app.get('/.well-known/oauth-protected-resource/*', resource);

    /** RFC 8414: where to register, send the person to allow it, and swap codes for tokens. */
    const server = (_req: unknown, reply: FastifyReply) =>
      send(reply, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        // offline_access: refresh tokens are always issued; some apps look for it first.
        scopes_supported: [SCOPE, 'offline_access'],
      });
    app.get('/.well-known/oauth-authorization-server', server);
    app.get('/.well-known/oauth-authorization-server/*', server);

    /** RFC 7591 dynamic client registration: Claude registers itself the first time. */
    app.post(
      '/oauth/register',
      { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } },
      async (req, reply) => {
        const body = params(req.body);
        const redirectUris = Array.isArray(body.redirect_uris)
          ? body.redirect_uris.filter((u): u is string => typeof u === 'string' && u.length < 2000)
          : [];
        if (!redirectUris.length || redirectUris.length > 10)
          return oauthError(reply, 'invalid_redirect_uri', 'redirect_uris is required');
        const bad = redirectUris.find((u) => !redirectAllowed(u));
        if (bad) return oauthError(reply, 'invalid_redirect_uri', `Not allowed: ${bad}`);
        const client = await registerClient(db, text(body.client_name) || 'An app', redirectUris);
        return send(
          reply,
          {
            client_id: client.clientId,
            client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
            client_name: client.name,
            redirect_uris: client.redirectUris,
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          },
          201,
        );
      },
    );

    /** Swaps a sign-in code (with its PKCE verifier), or a refresh token, for new tokens. */
    app.post(
      '/oauth/token',
      { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
      async (req, reply) => {
        const body = params(req.body);
        const client = await findClient(db, text(body.client_id));
        if (!client) return oauthError(reply, 'invalid_client', 'Unknown client_id', 401);

        let grant: { id: string; userId: string; resource: string | null } | null = null;
        if (body.grant_type === 'authorization_code') {
          const code = await findLiveToken(db, text(body.code) ?? '', 'code');
          if (
            code &&
            code.clientId === client.id &&
            code.redirectUri === text(body.redirect_uri) &&
            code.codeChallenge &&
            pkceMatches(text(body.code_verifier) ?? '', code.codeChallenge) &&
            (await useUp(db, code.id))
          )
            grant = code;
          if (!grant)
            return oauthError(reply, 'invalid_grant', 'The sign-in code is invalid or expired');
        } else if (body.grant_type === 'refresh_token') {
          const refresh = await findLiveToken(db, text(body.refresh_token) ?? '', 'refresh');
          // Each refresh token works once; the reply carries the next one.
          if (refresh && refresh.clientId === client.id && (await useUp(db, refresh.id)))
            grant = refresh;
          if (!grant)
            return oauthError(reply, 'invalid_grant', 'The refresh token is invalid or expired');
        } else {
          return oauthError(reply, 'unsupported_grant_type');
        }

        const holder = { clientId: client.id, userId: grant.userId, resource: grant.resource };
        const access = await issueToken(db, { ...holder, kind: 'access' });
        const refresh = await issueToken(db, { ...holder, kind: 'refresh' });
        return send(reply, {
          access_token: access.token,
          token_type: 'Bearer',
          expires_in: access.expiresIn,
          refresh_token: refresh.token,
          scope: SCOPE,
        });
      },
    );

    /** RFC 7009: forgets a token. Always "fine", whether or not it was one. */
    app.post('/oauth/revoke', async (req, reply) => {
      await revokeToken(db, text(params(req.body).token) ?? '');
      return send(reply, {});
    });
  };

const authorizeQuery = z.object({
  client_id: z.string().max(200),
  redirect_uri: z.string().max(2000),
  response_type: z.literal('code'),
  code_challenge: z.string().min(43).max(128),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(2000).optional(),
  resource: z.string().max(2000).optional(),
  scope: z.string().max(500).optional(),
});

/**
 * The signed-in half: the "Connect Claude?" page (/oauth/authorize in the web app) reads what's
 * asking, then sends the person's answer here and follows the redirect it gets back.
 */
export const oauthRoutes =
  ({ db }: RouteDeps): FastifyPluginAsync =>
  async (app) => {
    app.addHook('preHandler', requireWorkspace);

    const check = async (input: unknown) => {
      const parsed = authorizeQuery.safeParse(input);
      const client = await findClient(db, (input as { client_id?: string })?.client_id);
      if (!client || !clientAllowsRedirect(client, parsed.data?.redirect_uri))
        throw Object.assign(
          new Error('This connect link isn’t valid any more. Start connecting again from Claude.'),
          { statusCode: 400 },
        );
      if (!parsed.success)
        throw Object.assign(
          new Error('The app asked to connect in a way this install doesn’t support.'),
          { statusCode: 400 },
        );
      return { client, query: parsed.data };
    };

    app.get('/oauth/authorize', async (req) => {
      const { user } = who(req);
      const { client, query } = await check(req.query);
      return {
        app: client.name,
        redirectHost: new URL(query.redirect_uri).host,
        user: { name: user.name, email: user.email },
      };
    });

    app.post('/oauth/authorize', async (req) => {
      const { user } = who(req);
      const { allow, ...rest } = z.object({ allow: z.boolean() }).loose().parse(req.body);
      const { client, query } = await check(rest);
      const back = new URL(query.redirect_uri);
      if (query.state) back.searchParams.set('state', query.state);
      if (!allow) {
        back.searchParams.set('error', 'access_denied');
        return { redirect: back.toString() };
      }
      const code = await issueToken(db, {
        kind: 'code',
        clientId: client.id,
        userId: user.id,
        codeChallenge: query.code_challenge,
        redirectUri: query.redirect_uri,
        resource: query.resource ?? null,
      });
      back.searchParams.set('code', code.token);
      return { redirect: back.toString() };
    });
  };
