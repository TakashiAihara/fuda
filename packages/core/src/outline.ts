import { z } from 'zod';
import { idSchema } from './id.ts';
import { type NodeLink, nodeTextSchema, PRIORITY_MARKERS } from './node.ts';
import type { TaskState } from './task.ts';

/** Far more levels than a map somebody made, and few enough to draw and to write out. */
export const OUTLINE_DEPTH = 1000;

/**
 * A tree brought in from somewhere else, flat, each node after the one it is
 * under. Flat so that how deep it goes costs nothing to read, and in that order
 * so that it can be neither a loop nor two trees.
 */
export const outlineSchema = z
  .array(
    z.strictObject({
      text: nodeTextSchema,
      priority: z.int().min(1).max(PRIORITY_MARKERS.length).nullable(),
      /** Which of the nodes before it this is under; null for the first, which everything else is under. */
      under: z.int().min(0).nullable(),
    }),
  )
  .min(1)
  .refine(
    (nodes) =>
      nodes.every(({ under }, index) => (index === 0 ? under === null : under !== null && under < index)),
    { error: 'each node but the first is under one before it' },
  )
  .refine(
    (nodes) => {
      const depths: number[] = [];
      return nodes.every(({ under }, index) => {
        const depth = under === null ? 1 : (depths[under] ?? 0) + 1;
        depths[index] = depth;
        return depth <= OUTLINE_DEPTH;
      });
    },
    { error: `a tree is at most ${OUTLINE_DEPTH} levels deep` },
  );
export type Outline = z.infer<typeof outlineSchema>;

export const outlineImportSchema = z.strictObject({
  /** The node it goes under, null for the top. */
  parentId: idSchema.nullable(),
  nodes: outlineSchema,
});
export type OutlineImport = z.infer<typeof outlineImportSchema>;

type Exported = {
  id: string;
  parentId: string | null;
  text: string;
  note: string | null;
  links: readonly NodeLink[];
  taskState: TaskState | null;
};

/** Text that says what it said, whatever of it markdown would take for its own. */
const asWritten = (text: string) =>
  text
    .replaceAll(/[\\`*_[\]<&~|]/g, String.raw`\$&`)
    .replaceAll(/^(\s*)([-+>#=])/gm, String.raw`$1\$2`)
    .replaceAll(/^(\s*\d+)([.)])/gm, String.raw`$1\$2`);

/** An address as the target of a link between `<` and `>`, which may have neither in it. */
const asTarget = (url: string) => url.replaceAll(/[<>\\\s]/g, (found) => encodeURIComponent(found));

/**
 * The nodes as nested markdown, in the order they come in: a node is a bullet,
 * a task one with a box, its links and its note under it. Written to be read
 * elsewhere, and never read back.
 */
export function outlineMarkdown(nodes: readonly Exported[]): string {
  const ids = new Set(nodes.map(({ id }) => id));
  const under = new Map<string | null, Exported[]>();
  for (const node of nodes) {
    // The ones at the top of what was asked for, whatever they are under.
    const parent = node.parentId !== null && ids.has(node.parentId) ? node.parentId : null;
    const siblings = under.get(parent);
    if (siblings === undefined) under.set(parent, [node]);
    else siblings.push(node);
  }

  const lines: string[] = [];
  // Last in, first out, and not by recursion: nothing says how deep a tree is.
  const left: { node: Exported; depth: number }[] = [];
  const leave = (siblings: Exported[] | undefined, depth: number) => {
    if (siblings === undefined) return;
    for (let index = siblings.length - 1; index >= 0; index -= 1) {
      const node = siblings[index];
      if (node !== undefined) left.push({ node, depth });
    }
  };
  leave(under.get(null), 0);
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const { node, depth } = next;
    const indent = '  '.repeat(depth);
    const box = node.taskState === null ? '' : node.taskState === 'done' ? '[x] ' : '[ ] ';
    const links = node.links.map(
      ({ url, title }) => `[${asWritten((title ?? url).replaceAll(/\s+/g, ' '))}](<${asTarget(url)}>)`,
    );
    // A backslash at the end of a line keeps the next one on a line of its own.
    const said = [...asWritten(node.text).split('\n'), ...links].join(`\\\n${indent}  `);
    lines.push(`${indent}- ${box}${said}`);
    // A note is markdown already, and stays it: the quote is what ends whatever
    // it leaves open.
    for (const line of node.note?.split('\n') ?? [])
      lines.push(`${indent}  >${line === '' ? '' : ` ${line}`}`);

    leave(under.get(node.id), depth + 1);
  }

  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}
