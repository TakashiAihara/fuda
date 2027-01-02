import {
  filedNodeSchema,
  itemInputSchema,
  nodeNoteSchema,
  nodeTextSchema,
  SUGGESTION_STATES,
  suggestionInputSchema,
  TASK_STATES,
} from '@fuda/core';
import type {
  CallToolResult,
  McpServer,
  StandardSchemaWithJSON,
  ToolAnnotations,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Client } from './client.ts';
import { flat } from './flat-schema.ts';
import { type SenderRule, signed } from './signed-schema.ts';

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

export type ToolOptions = {
  /** How the descriptions name the one who calls. */
  sender: string;
  /** Asks as that sender. Where each call names its own, only for what is read the same by all. */
  client: Client;
  /**
   * Set where many speak over one connection, as the conversations of a hosted
   * assistant do. Every tool that acts as somebody, or reads what is somebody's,
   * then takes a `sender`.
   */
  perCall?: { rule: SenderRule; clientOf: (sender: string) => Client };
  /** Runs around every call, for whoever has to know that one is under way. */
  run?: <T>(operation: () => Promise<T>) => Promise<T>;
};

type About<Input> = {
  description: string;
  inputSchema: StandardSchemaWithJSON<unknown, Input>;
  annotations: ToolAnnotations;
  /** Reads the same whoever asks. */
  forAll?: true;
};

/** The operations the command line has, as MCP tools. */
export function registerTools(
  server: McpServer,
  { sender, client: fixed, perCall, run = (operation) => operation() }: ToolOptions,
): void {
  // A refusal or an unreachable server is thrown on purpose: the SDK answers a
  // handler that throws with an error result carrying the same message.
  const answer = (operation: () => Promise<unknown>) =>
    run(async (): Promise<CallToolResult> => ({
      content: [{ type: 'text', text: JSON.stringify(await operation()) }],
    }));

  const tool = <Input>(
    name: string,
    { forAll, inputSchema, ...about }: About<Input>,
    handle: (client: Client, input: Input) => Promise<unknown>,
  ) => {
    if (perCall === undefined || forAll === true) {
      server.registerTool(name, { ...about, inputSchema }, (input) =>
        answer(() => handle(fixed, input as Input)),
      );
      return;
    }
    server.registerTool(name, { ...about, inputSchema: signed(inputSchema, perCall.rule) }, (said) =>
      answer(() => handle(perCall.clientOf(said.sender), said.input)),
    );
  };

  tool(
    'fuda_write',
    {
      description: `Write an item to fuda as ${sender} — a summary and the sections that make up the exchange. Writing also takes the requests waiting for ${sender}; the answer is the stored item, with what it took returned as pickedUp, and what the person wrote to ${sender} and waits for a reply to as messages: answer each with fuda_reply, with its sectionId and { text } as the reply. Pass taskNodeId to record it on the task it advances, which ${sender} has to hold; an unlinkedTaskNodeId in the answer means the person has taken that task over and the item was kept without it.`,
      inputSchema: writeInput,
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (client, item) => client.write(item),
  );

  tool(
    'fuda_list',
    {
      description: `List the items fuda holds — reads are not limited to ${sender}. Filtered by state, closed, search, attribution, recipients and limit; an empty or absent recipients applies no recipient filter, and null in the list means items addressed to nobody.`,
      inputSchema: listInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
      forAll: true,
    },
    // client.list unwraps the { items } envelope the server answers
    // with; the tool answers in the server's own shape, so it goes back on.
    async (client, query) => ({ items: await client.list(query) }),
  );

  tool(
    'fuda_show',
    {
      description: `Show one item by id, with its sections and what has been answered; reads are not limited to ${sender}.`,
      inputSchema: z.object({ id: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      forAll: true,
    },
    (client, { id }) => client.show(id),
  );

  tool(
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
    (client, { text, sectionId, taskNodeId }) => client.activity(text, sectionId, taskNodeId),
  );

  tool(
    'fuda_reply',
    {
      description: `Answer a section as ${sender}. Only a section addressed to ${sender} or to nobody can be answered, and the reply takes the shape the section's reply form asks for — the server refuses what does not fit. The answer is the settled section.`,
      inputSchema: z.object({ sectionId: z.uuid(), reply: z.record(z.string(), z.unknown()) }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    (client, { sectionId, reply }) => client.reply(sectionId, reply),
  );

  tool(
    'fuda_defer',
    {
      description: `Postpone a section as ${sender}. Only what is addressed to ${sender} or to nobody can be postponed. The answer is the deferred section.`,
      inputSchema: z.object({ sectionId: z.uuid() }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (client, { sectionId }) => client.defer(sectionId),
  );

  tool(
    'fuda_resume',
    {
      description: `Bring a postponed section back as ${sender}. Only what is addressed to ${sender} or to nobody can be resumed. The answer is the section waiting again.`,
      inputSchema: z.object({ sectionId: z.uuid() }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (client, { sectionId }) => client.resume(sectionId),
  );

  tool(
    'fuda_withdraw',
    {
      description: `Close an item as ${sender}. Only an item ${sender} raised can be withdrawn — there is no closing somebody else's. The answer is the closed item.`,
      inputSchema: z.object({ itemId: z.uuid() }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    (client, { itemId }) => client.withdraw(itemId),
  );

  tool(
    'fuda_pickup',
    {
      description: `Pick up the requests waiting for ${sender} — the unstarted ones addressed to it or to nobody — as ${sender}, marking each in progress. With ifStale, takes nothing while ${sender} has been active too recently. The answer is { pickedUp, messages }: the sections now claimed, and what the person wrote to ${sender} from the mind map, which comes again until it is answered with fuda_reply, with its sectionId and { text } as the reply.`,
      inputSchema: z.object({ ifStale: z.boolean().optional() }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (client, { ifStale }) => client.pickup(ifStale === true),
  );

  tool(
    'fuda_finish',
    {
      description: `Settle a request as done as ${sender}. Only what ${sender} picked up can be finished — not what nobody took, and not what another session claimed. The answer is the settled section.`,
      inputSchema: z.object({ sectionId: z.uuid() }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    (client, { sectionId }) => client.finish(sectionId),
  );

  tool(
    'fuda_node_show',
    {
      description: `Read the mind map, where every project and task is a node. Without an id, the tree from the top, cut at depth levels; with one, that node: where it is, its note and links, and for a task its state, holder, next step and the items on it, oldest first, plus what is under it. Reads are not limited to ${sender}.`,
      inputSchema: z.object({ id: z.uuid().optional(), depth: z.number().int().min(0).optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      forAll: true,
    },
    async (client, { id, depth }) => {
      if (id === undefined) return { nodes: await client.tree({ depth }) };
      const [node, below] = await Promise.all([client.node(id), client.tree({ root: id, depth })]);
      return { ...node, below: below.filter((each) => each.id !== id) };
    },
  );

  tool(
    'fuda_node_add',
    {
      description: `File a project or a task as ${sender}. A project goes at the top or under a project; a task goes under a project, at any depth, and is work the size of one session. Dates are YYYY-MM-DD, plannedOn being when to start it. The answer is the stored node.`,
      inputSchema: flat(filedNodeSchema, 'role'),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (client, node) => client.addNode(node),
  );

  tool(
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
    (client, { id, text, note }) =>
      client.editNode(id, {
        ...(text === undefined ? {} : { text }),
        ...(note === undefined ? {} : { note }),
      }),
  );

  tool(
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
    async (client, { states, ...query }) => ({
      tasks: await client.tasks({ ...query, states: states ?? ['in_progress', 'not_started'] }),
    }),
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
    tool(
      `fuda_task_${operation}`,
      {
        description,
        inputSchema: z.object({ id: z.uuid() }),
        annotations: { destructiveHint, openWorldHint: false },
      },
      (client, { id }) => client.operateTask(id, operation),
    );
  }

  tool(
    'fuda_next',
    {
      description: `Leave the next step on a task ${sender} holds: what whoever picks it up next should do first. The newest one is shown on the task. Without taskId, on the only task ${sender} holds. Like any write, it also takes the requests waiting for ${sender}, answered as pickedUp, and brings what the person wrote to it, as messages.`,
      inputSchema: z.object({ text: z.string().trim().min(1), taskId: z.uuid().optional() }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (client, { text, taskId }) => client.next(text, taskId),
  );

  tool(
    'fuda_suggest',
    {
      description: `Suggest one change to the mind map as ${sender}, for the person to adopt, rewrite or reject: a plain node to add (nodeId is what it goes under, null for the top), or a node to edit, move (otherNodeId is where it goes under, null for the top), merge into another (otherNodeId, the one that stays) or delete. For what is not ${sender}'s to do itself: projects and tasks are filed with fuda_node_add. Three may wait at a time, and a fourth is refused. Read fuda_suggestions first, and do not offer again what was rejected.`,
      inputSchema: flat(suggestionInputSchema, 'kind'),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (client, suggestion) => client.suggest(suggestion),
  );

  tool(
    'fuda_suggestions',
    {
      description: `What ${sender} suggested and what came of it, newest first: waiting, adopted (adoptedNodeId is the node), adopted_rewritten (adopted in the person's words, which are on the node), rejected, or dropped because its node was deleted. outcomeNote on one that waits says why the person could not adopt it as things are.`,
      inputSchema: z.object({
        states: z.array(z.enum(SUGGESTION_STATES)).min(1).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (client, query) => ({ suggestions: await client.suggestions(query) }),
  );
}
