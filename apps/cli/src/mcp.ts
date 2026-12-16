import { itemInputSchema } from '@fuda/core';
import { type CallToolResult, McpServer, type StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import type { Client } from './client.ts';
import type { Reporter } from './report.ts';

const json = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

// A refusal or an unreachable server is thrown on purpose: the SDK answers a
// handler that throws with an error result carrying the same message.
const call = async (operation: () => Promise<unknown>): Promise<CallToolResult> => json(await operation());

const listInput = z.object({
  state: z.enum(['unanswered', 'open', 'all']).optional(),
  closed: z.boolean().optional(),
  search: z.string().optional(),
  attribution: z.array(z.tuple([z.string(), z.string()])).optional(),
  recipients: z.array(z.string().nullable()).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

const itemInput = itemInputSchema.omit({ sender: true })['~standard'];

// The item shape is advertised, not enforced: the server is what says whether
// an item is writable, so its refusals reach the agent in its own words. The
// sender claim is the one thing checked before the call — client.write
// refuses it for the command line and the tools alike.
const writeInput: StandardSchemaWithJSON<Record<string, unknown>> = {
  '~standard': {
    ...itemInput,
    validate: (value) => ({ value: value as Record<string, unknown> }),
  },
};

/**
 * The operations the command line has, as MCP tools over stdio. The sender is
 * never an argument: it is FUDA_SENDER, the same place the CLI takes it from,
 * put on by the client so a tool call cannot claim to be somebody else.
 */
export function serveMcp(client: Client, report: Reporter, sender: string): Promise<void> {
  // The SDK's stdio transport closes the session the moment stdin ends, which
  // aborts a call still being answered. stdin is piped through a proxy the
  // transport reads instead; the proxy is only ended once no call is in
  // flight, so the last answer is written before the session lets go.
  const stdinProxy = new PassThrough();
  process.stdin.pipe(stdinProxy, { end: false });

  const inFlight = new Set<Promise<unknown>>();

  return new Promise<void>((resolve, reject) => {
    let stdinEnded = false;
    let ended = false;

    const endSession = () => {
      // Re-checked when the scheduled end runs, not only when it was
      // scheduled: a call dispatched in between still has to be answered.
      if (ended || inFlight.size !== 0) return;
      ended = true;
      // Letting go relies on the SDK dispatching what the last stdin chunk
      // carried within one turn, pinned by "answers every request it was
      // sent in one write before EOF, once each" in mcp.integration.test.ts.
      stdinProxy.end();
      resolve();
    };

    const track = <T>(operation: () => Promise<T>): Promise<T> => {
      const pending = operation();
      inFlight.add(pending);
      const forget = () => {
        inFlight.delete(pending);
        if (stdinEnded && inFlight.size === 0) setImmediate(endSession);
      };
      pending.then(forget, forget);
      return pending;
    };

    process.stdin.once('close', () => {
      stdinEnded = true;
      // A turn for the transport to start what the last stdin bytes carried.
      setImmediate(endSession);
    });
    process.stdin.once('error', reject);

    const transport = new StdioServerTransport(stdinProxy, process.stdout);

    serveStdio(
      () => {
        const server = new McpServer({ name: 'fuda', version: '0.0.0' });

        server.registerTool(
          'fuda_write',
          {
            description: `Write an item to fuda as ${sender} — a summary and the sections that make up the exchange. Writing also takes the requests waiting for ${sender}; the answer is the stored item, with what it took returned as pickedUp.`,
            inputSchema: writeInput,
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          (item) => track(() => call(() => client.write(item))),
        );

        server.registerTool(
          'fuda_list',
          {
            description: `List the items fuda holds — reads are not limited to ${sender}. Filtered by state, closed, search, attribution, recipients and limit; an empty or absent recipients applies no recipient filter, and null in the list means items addressed to nobody.`,
            inputSchema: listInput,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          // client.list unwraps the { items } envelope the server answers
          // with; the tool answers in the server's own shape, so it goes back on.
          (query) => track(() => call(async () => ({ items: await client.list(query) }))),
        );

        server.registerTool(
          'fuda_show',
          {
            description: `Show one item by id, with its sections and what has been answered; reads are not limited to ${sender}.`,
            inputSchema: z.object({ id: z.uuid() }),
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          ({ id }) => track(() => call(() => client.show(id))),
        );

        server.registerTool(
          'fuda_activity',
          {
            description: `Write one line on the work as ${sender}, kept where the person can see it. Pass sectionId to attach it to the pickup request it advances.`,
            inputSchema: z.object({ text: z.string(), sectionId: z.uuid().nullable().optional() }),
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          ({ text, sectionId }) => track(() => call(() => client.activity(text, sectionId))),
        );

        server.registerTool(
          'fuda_reply',
          {
            description: `Answer a section as ${sender}. Only a section addressed to ${sender} or to nobody can be answered, and the reply takes the shape the section's reply form asks for — the server refuses what does not fit. The answer is the settled section.`,
            inputSchema: z.object({ sectionId: z.uuid(), reply: z.record(z.string(), z.unknown()) }),
            annotations: { destructiveHint: true, openWorldHint: false },
          },
          ({ sectionId, reply }) => track(() => call(() => client.reply(sectionId, reply))),
        );

        server.registerTool(
          'fuda_defer',
          {
            description: `Postpone a section as ${sender}. Only what is addressed to ${sender} or to nobody can be postponed. The answer is the deferred section.`,
            inputSchema: z.object({ sectionId: z.uuid() }),
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          ({ sectionId }) => track(() => call(() => client.defer(sectionId))),
        );

        server.registerTool(
          'fuda_resume',
          {
            description: `Bring a postponed section back as ${sender}. Only what is addressed to ${sender} or to nobody can be resumed. The answer is the section waiting again.`,
            inputSchema: z.object({ sectionId: z.uuid() }),
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          ({ sectionId }) => track(() => call(() => client.resume(sectionId))),
        );

        server.registerTool(
          'fuda_withdraw',
          {
            description: `Close an item as ${sender}. Only an item ${sender} raised can be withdrawn — there is no closing somebody else's. The answer is the closed item.`,
            inputSchema: z.object({ itemId: z.uuid() }),
            annotations: { destructiveHint: true, openWorldHint: false },
          },
          ({ itemId }) => track(() => call(() => client.withdraw(itemId))),
        );

        server.registerTool(
          'fuda_pickup',
          {
            description: `Pick up the requests waiting for ${sender} — the unstarted ones addressed to it or to nobody — as ${sender}, marking each in progress. With ifStale, takes nothing while ${sender} has been active too recently. The answer is { pickedUp }, the sections now claimed.`,
            inputSchema: z.object({ ifStale: z.boolean().optional() }),
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          ({ ifStale }) => track(() => call(() => client.pickup(ifStale === true))),
        );

        server.registerTool(
          'fuda_finish',
          {
            description: `Settle a request as done as ${sender}. Only what ${sender} picked up can be finished — not what nobody took, and not what another session claimed. The answer is the settled section.`,
            inputSchema: z.object({ sectionId: z.uuid() }),
            annotations: { destructiveHint: true, openWorldHint: false },
          },
          ({ sectionId }) => track(() => call(() => client.finish(sectionId))),
        );

        return server;
      },
      { transport, onerror: (error) => report.note(error.message) },
    );
  });
}
