import {
  filedNodeSchema,
  itemInputSchema,
  nodeNoteSchema,
  nodeTextSchema,
  SUGGESTION_STATES,
  suggestionInputSchema,
  TASK_STATES,
} from '@fuda/core';
import { type CallToolResult, McpServer, type StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import { channelEvent, type Word } from './channel.ts';
import type { Client } from './client.ts';
import { flat } from './flat-schema.ts';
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
 *
 * `listen` hears what comes back to the sender while the session runs. It is
 * passed on as Claude Code's channel events, which a session that was not
 * started with the channel drops; the tools read the same things.
 */
export function serveMcp(
  client: Client,
  report: Reporter,
  sender: string,
  listen: (hear: (word: Word) => void, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  // The SDK's stdio transport closes the session the moment stdin ends, which
  // aborts a call still being answered. stdin is piped through a proxy the
  // transport reads instead; the proxy is only ended once no call is in
  // flight, so the last answer is written before the session lets go.
  const stdinProxy = new PassThrough();
  process.stdin.pipe(stdinProxy, { end: false });

  const inFlight = new Set<Promise<unknown>>();
  const listening = new AbortController();
  // The one that serves the session: a client may open with a probe that gets a
  // server of its own, and then go on with another.
  let hears: McpServer | null = null;

  return new Promise<void>((resolve, reject) => {
    let stdinEnded = false;
    let ended = false;

    const endSession = () => {
      // Re-checked when the scheduled end runs, not only when it was
      // scheduled: a call dispatched in between still has to be answered.
      if (ended || inFlight.size !== 0) return;
      ended = true;
      listening.abort();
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
      ({ era }) => {
        const server = new McpServer(
          { name: 'fuda', version: '0.0.0' },
          {
            capabilities: { experimental: { 'claude/channel': {} } },
            instructions: `Events from the fuda channel arrive as <channel source="fuda" kind="...">: an answer to something you asked (kind="answer") what the person decided on a suggestion of yours (kind="suggestion"), or something the person wrote to you from the mind map (kind="message"). Go on with the work that waited for the first two; nothing has to be sent back. Answer a message with fuda_reply, its section_id as sectionId and { "text": "..." } as reply: it is settled only by that, and comes with every pickup and write until then. Any of them may come twice.`,
          },
        );

        const startListening = () => {
          const isFirst = hears === null;
          hears = server;
          if (!isFirst) return;
          void listen((word) => {
            const params = channelEvent(word);
            if (params === null) return;
            void hears?.server
              .notification({ method: 'notifications/claude/channel', params })
              // The session is over, and what it was told is still in fuda.
              .catch(() => undefined);
          }, listening.signal);
        };
        // The 2026 protocol has no opening exchange to wait the end of, so there
        // it starts once this server is connected.
        if (era === 'modern') setImmediate(startListening);
        else server.server.oninitialized = startListening;

        server.registerTool(
          'fuda_write',
          {
            description: `Write an item to fuda as ${sender} — a summary and the sections that make up the exchange. Writing also takes the requests waiting for ${sender}; the answer is the stored item, with what it took returned as pickedUp, and what the person wrote to ${sender} and waits for a reply to as messages: answer each with fuda_reply, with its sectionId and { text } as the reply. Pass taskNodeId to record it on the task it advances, which ${sender} has to hold; an unlinkedTaskNodeId in the answer means the person has taken that task over and the item was kept without it.`,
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
            description: `Write one line on the work as ${sender}, kept where the person can see it. Pass sectionId to attach it to the pickup request it advances, or taskNodeId for the task it advances, which ${sender} has to hold.`,
            inputSchema: z.object({
              text: z.string(),
              sectionId: z.uuid().nullable().optional(),
              taskNodeId: z.uuid().nullable().optional(),
            }),
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          ({ text, sectionId, taskNodeId }) =>
            track(() => call(() => client.activity(text, sectionId, taskNodeId))),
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
            description: `Pick up the requests waiting for ${sender} — the unstarted ones addressed to it or to nobody — as ${sender}, marking each in progress. With ifStale, takes nothing while ${sender} has been active too recently. The answer is { pickedUp, messages }: the sections now claimed, and what the person wrote to ${sender} from the mind map, which comes again until it is answered with fuda_reply, with its sectionId and { text } as the reply.`,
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

        server.registerTool(
          'fuda_node_show',
          {
            description: `Read the mind map, where every project and task is a node. Without an id, the tree from the top, cut at depth levels; with one, that node: where it is, its note and links, and for a task its state, holder, next step and the items on it, oldest first, plus what is under it. Reads are not limited to ${sender}.`,
            inputSchema: z.object({ id: z.uuid().optional(), depth: z.number().int().min(0).optional() }),
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          ({ id, depth }) =>
            track(() =>
              call(async () => {
                if (id === undefined) return { nodes: await client.tree({ depth }) };
                const [node, below] = await Promise.all([client.node(id), client.tree({ root: id, depth })]);
                return { ...node, below: below.filter((each) => each.id !== id) };
              }),
            ),
        );

        server.registerTool(
          'fuda_node_add',
          {
            description: `File a project or a task as ${sender}. A project goes at the top or under a project; a task goes under a project, at any depth, and is work the size of one session. Dates are YYYY-MM-DD, plannedOn being when to start it. The answer is the stored node.`,
            inputSchema: flat(filedNodeSchema, 'role'),
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          (node) => track(() => call(() => client.addNode(node))),
        );

        server.registerTool(
          'fuda_node_edit',
          {
            description: `Change the text or note of a project or task ${sender} filed. Refused once the person has edited it: from then on it is theirs.`,
            inputSchema: z
              .object({
                id: z.uuid(),
                text: nodeTextSchema.optional(),
                note: nodeNoteSchema.nullable().optional(),
              })
              .refine(({ text, note }) => text !== undefined || note !== undefined, {
                error: 'nothing to change: give text, note or both',
              }),
            annotations: { destructiveHint: true, openWorldHint: false },
          },
          ({ id, text, note }) =>
            track(() =>
              call(() =>
                client.editNode(id, {
                  ...(text === undefined ? {} : { text }),
                  ...(note === undefined ? {} : { note }),
                }),
              ),
            ),
        );

        server.registerTool(
          'fuda_task_list',
          {
            description: `List tasks with their project and next step, in progress first and then by priority. The ones that are done are left out unless states asks for them. Narrow with under (a project or any node) or mine (what ${sender} holds).`,
            inputSchema: z.object({
              states: z.array(z.enum(TASK_STATES)).min(1).optional(),
              under: z.uuid().optional(),
              mine: z.boolean().optional(),
              limit: z.number().int().min(1).max(2000).optional(),
            }),
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          ({ states, ...query }) =>
            track(() =>
              call(async () => ({
                tasks: await client.tasks({ ...query, states: states ?? ['in_progress', 'not_started'] }),
              })),
            ),
        );

        for (const [operation, description, destructiveHint] of [
          [
            'take',
            `Take a task as ${sender}, by its id. Only one that is not started, and addressed to ${sender} or to nobody. It stays ${sender}'s, however long it goes quiet, until it is finished or released.`,
            false,
          ],
          [
            'finish',
            `Mark a task ${sender} holds as done. Write what came of it first, with fuda_write and taskNodeId: once it is done, ${sender} no longer holds it. A repeating task gets its next round, answered as nextRound.`,
            true,
          ],
          [
            'release',
            `Give back a task ${sender} holds, not started again. Its items and activity stay; leave the next step first, with fuda_next.`,
            false,
          ],
        ] as const) {
          server.registerTool(
            `fuda_task_${operation}`,
            {
              description,
              inputSchema: z.object({ id: z.uuid() }),
              annotations: { destructiveHint, openWorldHint: false },
            },
            ({ id }) => track(() => call(() => client.operateTask(id, operation))),
          );
        }

        server.registerTool(
          'fuda_next',
          {
            description: `Leave the next step on a task ${sender} holds: what whoever picks it up next should do first. The newest one is shown on the task. Without taskId, on the only task ${sender} holds. Like any write, it also takes the requests waiting for ${sender}, answered as pickedUp, and brings what the person wrote to it, as messages.`,
            inputSchema: z.object({ text: z.string().trim().min(1), taskId: z.uuid().optional() }),
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          ({ text, taskId }) => track(() => call(() => client.next(text, taskId))),
        );

        server.registerTool(
          'fuda_suggest',
          {
            description: `Suggest one change to the mind map as ${sender}, for the person to adopt, rewrite or reject: a plain node to add (nodeId is what it goes under, null for the top), or a node to edit, move (otherNodeId is where it goes under, null for the top), merge into another (otherNodeId, the one that stays) or delete. For what is not ${sender}'s to do itself: projects and tasks are filed with fuda_node_add. Three may wait at a time, and a fourth is refused. Read fuda_suggestions first, and do not offer again what was rejected.`,
            inputSchema: flat(suggestionInputSchema, 'kind'),
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          (suggestion) => track(() => call(() => client.suggest(suggestion))),
        );

        server.registerTool(
          'fuda_suggestions',
          {
            description: `What ${sender} suggested and what came of it, newest first: waiting, adopted (adoptedNodeId is the node), adopted_rewritten (adopted in the person's words, which are on the node), rejected, or dropped because its node was deleted. outcomeNote on one that waits says why the person could not adopt it as things are.`,
            inputSchema: z.object({
              states: z.array(z.enum(SUGGESTION_STATES)).min(1).optional(),
              limit: z.number().int().min(1).max(500).optional(),
            }),
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          (query) => track(() => call(async () => ({ suggestions: await client.suggestions(query) }))),
        );

        return server;
      },
      { transport, onerror: (error) => report.note(error.message) },
    );
  });
}
