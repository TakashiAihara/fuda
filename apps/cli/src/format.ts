import { repeatSays } from '@fuda/core';
import type {
  ActivityLine,
  Item,
  ListedItem,
  ListedTask,
  Message,
  Node,
  NodeDetail,
  Pulled,
  Section,
  Suggestion,
} from '@fuda/agent';

/**
 * Text rather than JSON by default. Both the person reading a terminal and the
 * agent reading a tool result get the same thing, and it costs less to read.
 * `--json` is there for anything that would rather parse.
 */

/**
 * Ids are printed whole.
 *
 * Shortening them looked tidier and was wrong twice over: uuid v7 begins with
 * a timestamp, so every section written in the same millisecond shared a
 * prefix and they all printed identically, and nothing downstream accepts a
 * prefix anyway — `fuda show` and, later, `fuda finish` want the id itself.
 * An identifier that cannot be used is decoration.
 */

/** `2 waiting`, `1 waiting, 1 deferred`, `nothing owed`. */
export function owed(item: ListedItem): string {
  const parts = [
    ...(item.unansweredCount > 0 ? [`${item.unansweredCount} waiting`] : []),
    ...(item.deferredCount > 0 ? [`${item.deferredCount} deferred`] : []),
    ...(item.openRequestCount > 0 ? [`${item.openRequestCount} to take`] : []),
  ];

  return parts.length > 0 ? parts.join(', ') : 'nothing owed';
}

export function formatList(items: ListedItem[]): string {
  if (items.length === 0) return 'nothing here';

  return items
    .map((item) => {
      const marks = [item.readAt === null ? '*' : ' ', item.closedAt === null ? ' ' : 'x'].join('');

      return `${marks} ${item.id}  ${item.summary}\n     ${owed(item)} · from ${item.sender}`;
    })
    .join('\n');
}

/**
 * What was answered, in words rather than the shape it was stored in.
 *
 * A choice reads by the label the person clicked. The value is the agent's own
 * name for the option, and a note on its own is the whole answer, so both have
 * to be shown or the reply comes back looking empty.
 *
 * The note is named and put on a line of its own rather than appended to the
 * label. On one line an agent cannot tell the halves apart — both are free text
 * and one of them is its own wording coming back — so it cannot tell what the
 * person picked from what they said about it.
 */
function formatAnswer(section: Section): string[] {
  const reply = section.reply;

  if (reply === null) return [];

  const said: string[] = [];

  if ('option' in reply && reply.option !== undefined) {
    const chosen = (section.body.options ?? []).find((option) => option.value === reply.option);
    said.push(chosen?.label ?? reply.option);
  }

  if ('text' in reply && reply.text !== undefined) said.push(reply.text);
  if ('decision' in reply && reply.decision !== undefined) said.push(reply.decision);

  const note = 'note' in reply && reply.note !== undefined ? reply.note : undefined;

  // An external tool settles with nothing to carry, and still gets the line,
  // because who settled it is recorded and the agent has no other way to see it.
  const [first, ...rest] = said.flatMap((part) => part.split('\n'));

  const by = section.answeredBy === null ? '' : ` by ${section.answeredBy}`;

  // Who answered is said even when the answer is only a note: with no recipient
  // on the section, this line is the only place the agent learns who it was.
  return [
    `    answered${by}:${first === undefined ? '' : ` ${first}`}`,
    ...rest.map((line) => `    ${line}`),
    ...(note === undefined ? [] : note.split('\n').map((line) => `    note: ${line}`)),
  ];
}

const headOf = (section: Section): string =>
  [
    section.kind,
    ...(section.replyForm === null ? [] : [`(${section.replyForm})`]),
    ...(section.state === null ? [] : [`— ${section.state}`]),
    ...(section.recipient === null ? [] : [`→ ${section.recipient}`]),
  ].join(' ');

export function formatSection(section: Section): string {
  const head = headOf(section);
  const extras = [
    ...(section.body.options ?? []).map(
      (option) =>
        `    - ${option.value}: ${option.label}${option.recommended === true ? ' (recommended)' : ''}`,
    ),
    ...(section.body.link === undefined ? [] : [`    link: ${section.body.link}`]),
  ];

  return [
    `  [${section.id}] ${head}`,
    ...section.body.text.split('\n').map((line) => `    ${line}`),
    ...extras,
    ...formatAnswer(section),
  ].join('\n');
}

/**
 * A taken request on one line: the id `finish` takes and what the request
 * says. What a write or a pickup prints per request it claimed; the whole
 * section is a `show` away.
 */
export function formatTaken(section: Section): string {
  const text = section.body.text.replace(/\s+/g, ' ').trim();

  return `  [${section.id}] ${headOf(section)}: ${text}`;
}

/** What the person wrote, whole, with the id a reply takes. */
export function formatMessage({ sectionId, text, node }: Message): string {
  return [
    `  [${sectionId}]${node === null ? '' : ` on “${node.text.replace(/\s+/g, ' ')}” (${node.id})`}`,
    ...text.split('\n').map((line) => `    ${line}`),
  ].join('\n');
}

/** What a pull brought, for `sender`. The pickup hook reads both of these headings. */
export function formatPulled({ pickedUp, messages = [] }: Pulled, sender: string): string[] {
  return [
    ...(pickedUp.length === 0 ? [] : [`held by ${sender} now:`, ...pickedUp.map(formatTaken)]),
    ...(messages.length === 0
      ? []
      : [`written to ${sender}, waiting for a reply:`, ...messages.map(formatMessage)]),
  ];
}

export function formatItem(item: Item): string {
  const labels = Object.entries(item.attribution)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');

  return [
    `${item.id}  ${item.summary}`,
    `from ${item.sender}${labels === '' ? '' : ` · ${labels}`}`,
    ...(item.closedAt === null ? [] : ['closed']),
    ...(item.taskNodeId == null ? [] : [`on task ${item.taskNodeId}`]),
    '',
    ...item.sections.map(formatSection),
  ].join('\n');
}

export function formatActivity(line: ActivityLine): string {
  const on = [line.sectionId, line.taskNodeId]
    .filter((id) => id != null)
    .map((id) => `\n     on ${id}`)
    .join('');

  return `${line.id}  ${line.text}\n     from ${line.sender} · ${line.writtenAt}${on}`;
}

/** What a node is, in three characters: `[ ]`, `[>]`, `[x]` for a task, `[#]` for a project. */
const boxOf = (node: Node): string => {
  if (node.role === 'project') return '[#]';
  if (node.role === null) return ' - ';
  return { not_started: '[ ]', in_progress: '[>]', done: '[x]' }[node.taskState ?? 'not_started'];
};

const factsOf = (node: Node): string[] => [
  ...(node.taskState === 'in_progress' ? [`held by ${node.heldBy}${node.stalled ? ', stalled' : ''}`] : []),
  ...(node.taskState === 'done' ? [`done by ${node.finishedBy}`] : []),
  ...(node.recipient === null ? [] : [`for ${node.recipient}`]),
  ...(node.dueOn === null ? [] : [`due ${node.dueOn}`]),
  ...(node.plannedOn === null
    ? []
    : [`planned ${node.plannedOn}${node.plannedTime === null ? '' : ` ${node.plannedTime}`}`]),
  ...(node.repeat === null ? [] : [repeatSays(node.repeat)]),
];

/** Markers by name, except the priority, which is what a board calls P1. */
const marked = (node: Node): string =>
  node.markers.map((marker) => `${marker.replace('priority-', 'P')} `).join('');

/** One node on a line, with what is worth knowing about it under it. */
export function formatTask(node: Node & Partial<Pick<ListedTask, 'project' | 'nextStep'>>): string {
  const facts = [...factsOf(node), ...(node.project == null ? [] : [`in ${node.project.text}`])];

  return [
    `${boxOf(node)} ${node.id}  ${marked(node)}${node.text}`,
    ...(facts.length === 0 ? [] : [`     ${facts.join(' · ')}`]),
    ...(node.nextStep == null ? [] : [`     next: ${node.nextStep.text.replace(/\s+/g, ' ')}`]),
  ].join('\n');
}

export const formatTasks = (tasks: ListedTask[]): string =>
  tasks.length === 0 ? 'no tasks here' : tasks.map(formatTask).join('\n');

/** The tree as an outline: one node to a line, its id first so it can be copied. */
export function formatTree(nodes: readonly Node[]): string {
  if (nodes.length === 0) return 'nothing here';

  const ids = new Set(nodes.map((node) => node.id));
  const under = Map.groupBy(nodes, (node) =>
    node.parentId !== null && ids.has(node.parentId) ? node.parentId : null,
  );
  const draw = (parent: string | null, depth: number): string[] =>
    (under.get(parent) ?? []).flatMap((node) => {
      const facts = factsOf(node);
      const said = facts.length === 0 ? '' : `  (${facts.join(', ')})`;
      return [
        `${node.id}  ${'  '.repeat(depth)}${boxOf(node)} ${marked(node)}${node.text}${said}`,
        ...draw(node.id, depth + 1),
      ];
    });

  return draw(null, 0).join('\n');
}

/** Everything about one node, then what is under it. */
export function formatNode(node: NodeDetail, below: readonly Node[]): string {
  const rest = below.filter((each) => each.id !== node.id);

  return [
    formatTask({ ...node, project: null }),
    ...(node.path.length === 0 ? [] : [`     under ${node.path.map((above) => above.text).join(' › ')}`]),
    ...(node.importedFrom?.number === undefined
      ? []
      : [`     was ${node.importedFrom.key}-${node.importedFrom.number} in ${node.importedFrom.source}`]),
    ...node.links.map((link) => `     link: ${link.title === undefined ? '' : `${link.title} `}${link.url}`),
    ...(node.note === null ? [] : ['', ...node.note.split('\n').map((line) => `  ${line}`)]),
    ...(node.items.length === 0
      ? []
      : [
          '',
          'items, oldest first:',
          ...node.items.map((item) => `  ${item.id}  ${item.summary} · ${item.sender}`),
        ]),
    ...(rest.length === 0 ? [] : ['', 'under it:', formatTree(rest)]),
  ].join('\n');
}

const quoted = (text: string | null | undefined) => (text == null ? 'the top' : `“${text}”`);

/** What a suggestion asks for, in a line. */
const askedFor = ({ kind, payload }: Suggestion): string => {
  const { nodeText, otherNodeText, afterText, place, text, note, links } = payload;
  switch (kind) {
    case 'add':
      return `add ${quoted(text)} under ${quoted(nodeText)}`;
    case 'edit': {
      const others = [
        ...(note === undefined ? [] : ['its note']),
        ...(links === undefined ? [] : ['its links']),
      ];
      const changes = [...(text === undefined ? [] : [`to ${quoted(text)}`]), ...others].join(' and ');
      return `change ${quoted(nodeText)}: ${changes}`;
    }
    case 'move':
      return [
        `move ${quoted(nodeText)} under ${quoted(otherNodeText)}`,
        ...(place === 'first' ? ['first'] : []),
        ...(typeof place === 'object' ? [`after ${quoted(afterText)}`] : []),
      ].join(', ');
    case 'merge':
      return `merge ${quoted(nodeText)} into ${quoted(otherNodeText)}`;
    case 'delete':
      return `delete ${quoted(nodeText)}`;
  }
};

const OUTCOMES: Record<Suggestion['state'], string> = {
  waiting: 'waiting for the person',
  adopted: 'adopted',
  adopted_rewritten: 'adopted, in other words',
  rejected: 'rejected',
  dropped: 'dropped: its node was deleted',
};

/** A suggestion and what came of it. */
export function formatSuggestion(suggestion: Suggestion): string {
  const { id, state, adoptedNodeId, outcomeNote } = suggestion;
  return [
    `${id}  ${askedFor(suggestion)}`,
    `     ${OUTCOMES[state]}${adoptedNodeId === null ? '' : `, as ${adoptedNodeId}`}`,
    ...(outcomeNote === null ? [] : [`     it could not be adopted: ${outcomeNote}`]),
  ].join('\n');
}

export const formatSuggestions = (suggestions: Suggestion[]): string =>
  suggestions.length === 0 ? 'no suggestions' : suggestions.map(formatSuggestion).join('\n');
