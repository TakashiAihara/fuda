import { itemInputSchema } from '@fuda/core';
import { type CallToolResult, McpServer, type StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import type { Client } from './client.ts';
import type { Reporter } from './report.ts';

const json = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

const failure = (error: unknown): CallToolResult => ({
  content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  isError: true,
});

/** A refusal or an unreachable server is a tool error, not a crashed connection. */
const call = async (operation: () => Promise<unknown>): Promise<CallToolResult> => {
  try {
    return json(await operation());
  } catch (error) {
    return failure(error);
  }
};

const listInput = z.object({
  state: z.enum(['unanswered', 'open', 'all']).optional(),
  closed: z.boolean().optional(),
  attribution: z.array(z.tuple([z.string(), z.string()])).optional(),
  recipients: z.array(z.string().nullable()).optional(),
});

const itemInput = itemInputSchema.omit({ sender: true })['~standard'];

// `fuda write` checks nothing itself — whether an item is writable is the
// server's call — so the tool advertises the item shape and lets it answer.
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
export function serveMcp(client: Client, report: Reporter): Promise<void> {
  return new Promise((resolve) => {
    // The session is the stdin pipe: the client hanging up is the signal to
    // let the process go, which is what the stdio binding asks of a server.
    process.stdin.once('close', () => resolve());

    serveStdio(
      () => {
        const server = new McpServer({ name: 'fuda', version: '0.0.0' });

        server.registerTool(
          'fuda_write',
          {
            description:
              'Write an item to fuda — a summary and the sections that make up the exchange. The sender is FUDA_SENDER, and the answer is the stored item.',
            inputSchema: writeInput,
          },
          (item) => call(() => client.write(item)),
        );

        server.registerTool(
          'fuda_list',
          {
            description:
              'List the items fuda holds, filtered by state, closed, attribution and recipients. A sender reaches only what is addressed to it or to nobody — pass recipients [your sender, null] for your own work.',
            inputSchema: listInput,
          },
          // client.list unwraps the { items } envelope the server answers
          // with; the tool answers in the server's own shape, so it goes back on.
          (query) => call(async () => ({ items: await client.list(query) })),
        );

        server.registerTool(
          'fuda_show',
          {
            description:
              "Show one item by id, with its sections and what has been answered. A sender reaches only what is addressed to it or to nobody — an item's other sections are someone else's.",
            inputSchema: z.object({ id: z.uuid() }),
          },
          ({ id }) => call(() => client.show(id)),
        );

        server.registerTool(
          'fuda_activity',
          {
            description:
              'Write one line on the work, kept where the person can see it. Pass sectionId to attach it to the pickup request it advances; the sender is FUDA_SENDER.',
            inputSchema: z.object({ text: z.string(), sectionId: z.uuid().optional() }),
          },
          ({ text, sectionId }) => call(() => client.activity(text, sectionId)),
        );

        return server;
      },
      { onerror: (error) => report.note(error.message) },
    );
  });
}
