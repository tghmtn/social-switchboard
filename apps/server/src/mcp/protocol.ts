import { aiActions } from '../db/schema';
import { GUIDE, INSTRUCTIONS } from './instructions';
import { MCP_TOOLS, type McpContext, type McpTool } from './tools';

// The Model Context Protocol over plain JSON-RPC: one request in, one JSON response out, no
// sessions or streams (stateless Streamable HTTP). Enough for tools, which is all this offers.

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const guideTool: McpTool = {
  name: 'get_automation_guide',
  title: 'Read the automation guide',
  description:
    '[READ] How automations work here: trigger and step formats with an example, Instagram’s rules (24-hour window, one private reply per comment, button limits), follower and email patterns, and how to debug a missed reply. Read it once before building or changing automations.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, openWorldHint: false },
  run: async () => ({ text: GUIDE }),
};
const TOOLS = [guideTool, ...MCP_TOOLS];
const byName = new Map(TOOLS.map((t) => [t.name, t]));

type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
const reply = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const error = (id: unknown, code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});

async function handleOne(ctx: McpContext, msg: Message, version: string) {
  // Notifications (no id) and responses to us get no answer.
  const isRequest = msg.id !== undefined && msg.id !== null && typeof msg.method === 'string';
  if (!isRequest) return null;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return reply(msg.id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'social-switchboard', title: 'Social Switchboard', version },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply(msg.id, {});
    case 'tools/list':
      return reply(msg.id, {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations: { title, ...annotations },
        })),
      });
    case 'tools/call': {
      const tool = typeof params.name === 'string' ? byName.get(params.name) : undefined;
      if (!tool) return error(msg.id, -32602, `Unknown tool: ${String(params.name)}`);
      const input =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      let result: { text: string; isError?: boolean };
      try {
        result = await tool.run(ctx, input);
      } catch (err) {
        result = { text: `Something went wrong on the server: ${String(err)}`, isError: true };
      }
      // Changes go in the same log as the in-app assistant's, so the team can see who did what.
      if (!tool.annotations.readOnlyHint)
        await ctx.db
          .insert(aiActions)
          .values({
            workspaceId: ctx.workspaceId,
            userId: ctx.user.id,
            tool: tool.name,
            input,
            decision: 'connector',
            ok: !result.isError,
            summary: (result.isError
              ? `${tool.title}: ${result.text.split('\n')[0]}`
              : tool.title
            ).slice(0, 500),
          })
          .catch(() => undefined);
      return reply(msg.id, {
        content: [{ type: 'text', text: result.text }],
        isError: Boolean(result.isError),
      });
    }
    default:
      return error(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

/** Answers a POSTed JSON-RPC message (or batch); null when nothing needs an answer. */
export async function handleRpc(ctx: McpContext, body: unknown, version: string) {
  if (Array.isArray(body)) {
    const out = [];
    for (const m of body) {
      const r = await answer(ctx, m, version);
      if (r) out.push(r);
    }
    return out.length ? out : null;
  }
  return answer(ctx, body, version);
}

function answer(ctx: McpContext, m: unknown, version: string) {
  if (!m || typeof m !== 'object' || (m as Message).jsonrpc !== '2.0')
    return Promise.resolve(error(null, -32600, 'Invalid request'));
  return handleOne(ctx, m as Message, version);
}
