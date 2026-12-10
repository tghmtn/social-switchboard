import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ApiCall } from '../ai/assistant';
import type { RouteDeps } from '../app';
import { findLiveToken, touch } from '../auth/oauth';
import { activeWorkspace, findUser } from '../auth/sessions';
import { handleRpc } from '../mcp/protocol';

// /mcp: the connector Claude (or another AI app) talks to. A bearer token from our OAuth sign-in
// (routes/oauth.ts) says who; every tool then runs through this API as that person.

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers':
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
  'access-control-expose-headers': 'WWW-Authenticate',
};

export const mcpRoutes =
  ({ db, config, apiAs }: RouteDeps & { apiAs: (userId: string) => ApiCall }): FastifyPluginAsync =>
  async (app) => {
    const challenge = `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp"`;
    const unauthorized = (reply: FastifyReply) =>
      reply
        .code(401)
        .headers({ ...CORS, 'www-authenticate': challenge })
        .send({ error: 'unauthorized', error_description: 'Connect this app again to sign in.' });

    app.options('/mcp', (_req, reply) => reply.code(204).headers(CORS).send());
    // No server-sent stream and no sessions to end: everything is a plain POST.
    for (const method of ['GET', 'DELETE'] as const)
      app.route({
        method,
        url: '/mcp',
        handler: (_req, reply) =>
          reply
            .code(405)
            .headers({ ...CORS, allow: 'POST' })
            .send({ error: 'method_not_allowed' }),
      });

    app.post(
      '/mcp',
      { config: { rateLimit: { max: 300, timeWindow: '1 minute' } } },
      async (req, reply) => {
        const header = req.headers.authorization ?? '';
        const token = /^bearer /i.test(header) ? header.slice(7).trim() : '';
        const grant = await findLiveToken(db, token, 'access');
        if (!grant) return unauthorized(reply);
        const [user, workspace] = await Promise.all([
          findUser(db, grant.userId),
          activeWorkspace(db, grant.userId),
        ]);
        if (!user || !workspace) return unauthorized(reply);
        void touch(db, grant).catch(() => undefined);

        const answer = await handleRpc(
          {
            api: apiAs(user.id),
            db,
            workspaceId: workspace.id,
            accounts: workspace.accounts,
            user: { id: user.id, name: user.name, email: user.email },
          },
          req.body,
          config.version,
        );
        if (answer === null) return reply.code(202).headers(CORS).send();
        return reply.code(200).headers(CORS).send(answer);
      },
    );
  };
