import { type Ask, createClient, registerTools, senderProblem } from '@fuda/agent';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { Handler } from 'hono';

const SENDER_HEADER = 'x-fuda-sender';

const instructions = (person: string) =>
  `fuda is a queue that one person, "${person}" in it, and their agents share, with a mind map of projects and tasks.

Every tool that acts as somebody takes "sender": the name this conversation goes by in fuda. Choose it at the first call, after what you are and what the conversation is about, such as "claude.ai: tax papers", and give exactly that name in every later call. Other conversations use this same connection, and tasks, suggestions and messages belong to the name, not to the connection: with somebody else's name you would act on their work. When this conversation goes on with work begun in another one and you know the name that had it, go by that name. What is held by a name you do not know, the person gives back.

Nothing is sent to you here. What the person answered or wrote to you comes with fuda_pickup and with every write; answer a message with fuda_reply, its sectionId as sectionId and { "text": "..." } as reply.`;

/**
 * MCP for an agent that runs somewhere else and cannot start `fuda mcp`.
 *
 * Nothing is kept between requests: who is calling is in each call, and the
 * rest is in the database. So a connection may be dropped and made again, or
 * shared by as many conversations as the assistant behind it has.
 */
export function createMcpRoute({
  settings,
  personIdentity,
  ask,
}: {
  settings: { baseUrl: string; token: string } | null;
  personIdentity: string;
  ask: Ask;
}): Handler {
  if (settings === null) {
    return (c) =>
      c.json({ error: 'MCP over HTTP is served only by a fuda with a FUDA_TOKEN', reason: 'no_token' }, 404);
  }

  // Without the path a proxy may serve fuda under: in here there is no proxy to take it off.
  const url = new URL(settings.baseUrl).origin;
  const clientOf = (sender: string) => createClient({ url, token: settings.token, sender }, ask);

  const handler = createMcpHandler(({ requestInfo }) => {
    const fallback = requestInfo?.headers.get(SENDER_HEADER)?.trim() ?? null;
    const server = new McpServer(
      { name: 'fuda', version: '0.0.0' },
      { instructions: instructions(personIdentity) },
    );
    registerTools(server, {
      sender: 'your sender',
      client: clientOf(fallback ?? 'connector'),
      perCall: { rule: { fallback, person: personIdentity }, clientOf },
    });
    return server;
  });

  return (c) => {
    const named = c.req.header(SENDER_HEADER)?.trim();
    const problem =
      named === undefined
        ? null
        : // A header carries bytes, so a name in any other script would arrive as another one.
          /[^ -~]/.test(named)
          ? 'plain ASCII only. Any other name goes in the call, as sender'
          : senderProblem(named, { person: personIdentity });
    if (problem !== null) return c.json({ error: `X-Fuda-Sender: ${problem}`, reason: 'sender' }, 400);

    return handler.fetch(c.req.raw);
  };
}
