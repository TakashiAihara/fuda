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

    // stdout takes the same detour: the answer to the last call is a write
    // that can still be sitting in the pipe when the session lets go, and
    // serveMcp resolves only once it has been flushed through.
    const stdoutProxy = new PassThrough();
    stdoutProxy.pipe(process.stdout, { end: false });
    // A dead stdout leaves nothing to flush; resolving here keeps a client
    // that went away mid-answer from hanging the exit.
    process.stdout.once('error', (error) => {
      report.note(error.message);
      resolve();
    });

    const endSession = () => {
      // Re-checked when the scheduled end runs, not only when it was
      // scheduled: a call dispatched in between still has to be answered.
      if (ended || inFlight.size !== 0) return;
      ended = true;
      stdinProxy.end();
      stdoutProxy.once('end', resolve);
      stdoutProxy.end();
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
      setImmediate(() => {
        if (inFlight.size === 0) endSession();
      });
    });
    process.stdin.once('error', reject);

    const transport = new StdioServerTransport(stdinProxy, stdoutProxy);

    serveStdio(
      () => {
        const server = new McpServer({ name: 'fuda', version: '0.0.0' });

        // The wire schema for tools/call wants `arguments` to be a record,
        // so `arguments: null` is refused before fuda_write's handler sees
        // it. client.write takes null as happily as {}, and the server
        // refuses both the same way — read null as "no arguments".
        server.server.use('tools/call', (request, ctx, next) => {
          const params = request.params;

          if (
            params !== null &&
            typeof params === 'object' &&
            params['name'] === 'fuda_write' &&
            params['arguments'] === null
          ) {
            return next({ ...request, params: { ...params, arguments: {} } }, ctx);
          }

          return next(request, ctx);
        });

        server.registerTool(
          'fuda_write',
          {
            description: `Write an item to fuda as ${sender} — a summary and the sections that make up the exchange. The answer is the stored item.`,
            inputSchema: writeInput,
            annotations: { destructiveHint: false },
          },
          (item) => track(() => call(() => client.write(item))),
        );

        server.registerTool(
          'fuda_list',
          {
            description: `List the items fuda holds — reads are not limited to ${sender}. Filtered by state, closed, attribution, recipients and limit; an empty or absent recipients applies no recipient filter, and null in the list means items addressed to nobody.`,
            inputSchema: listInput,
            annotations: { readOnlyHint: true },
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
            annotations: { readOnlyHint: true },
          },
          ({ id }) => track(() => call(() => client.show(id))),
        );

        server.registerTool(
          'fuda_activity',
          {
            description: `Write one line on the work as ${sender}, kept where the person can see it. Pass sectionId to attach it to the pickup request it advances.`,
            inputSchema: z.object({ text: z.string(), sectionId: z.uuid().nullable().optional() }),
            annotations: { destructiveHint: false },
          },
          ({ text, sectionId }) => track(() => call(() => client.activity(text, sectionId))),
        );

        return server;
      },
      { transport, onerror: (error) => report.note(error.message) },
    );
  });
}
