import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { RouteDeps } from '../app';
import { linkTaps, messages, type OutboundContent } from '../db/schema';

// Where a link button in a sent message goes first (see runtime/links.ts): counts the tap, then
// forwards to the real link. Public, since whoever got the message taps it from their phone.

const params = z.object({
  messageId: z.string().uuid(),
  buttonId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

/** Link-preview fetchers and crawlers aren't people tapping. */
const BOT = /bot|crawl|spider|preview|facebookexternalhit|meta-externalagent|whatsapp|slurp/i;

export const linkRoutes =
  ({ db }: RouteDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/l/:messageId/:buttonId', async (req, reply) => {
      const p = params.safeParse(req.params);
      const [m] = p.success
        ? await db
            .select({
              id: messages.id,
              workspaceId: messages.workspaceId,
              runId: messages.runId,
              content: messages.content,
            })
            .from(messages)
            .where(and(eq(messages.id, p.data.messageId), eq(messages.direction, 'out')))
        : [];
      const button = (m?.content as OutboundContent | undefined)?.message.buttons.find(
        (b) => b.id === p.data?.buttonId,
      );
      if (!m || button?.kind !== 'url') {
        return reply.code(404).type('text/plain').send('This link isn’t available anymore.');
      }
      if (req.method === 'GET' && !BOT.test(req.headers['user-agent'] ?? '')) {
        // Counting is a bonus; they always get to the link.
        await db
          .insert(linkTaps)
          .values({
            workspaceId: m.workspaceId,
            messageId: m.id,
            buttonId: button.id,
            runId: m.runId,
          })
          .catch((err: unknown) => req.log.warn({ err, messageId: m.id }, 'link tap not counted'));
      }
      return reply
        .header('cache-control', 'no-store')
        .header('referrer-policy', 'no-referrer')
        .redirect(button.url);
    });
  };
