import type { Place, TaskOperation } from '@fuda/core';
import type { MapNode } from './nodes.ts';

/**
 * The parts of drawing the mind map that need no browser: the tree out of the
 * flat list, what a selection moves to when it is hidden, where a key or a drop
 * puts a node. The interaction is eda's, whose map this takes over.
 */

/** A node with what is under it. The top of the whole tree is not a node, so it has none. */
export type Branch = { id: string; node: MapNode | null; children: Branch[] };

/** The id the top is known by. No node has it: theirs are uuids. */
export const EVERYTHING = 'everything';

/** Siblings by position, compared byte by byte as the database does. */
const inOrder = (a: Branch, b: Branch) => {
  const [x, y] = [a.node?.position ?? '', b.node?.position ?? ''];
  if (x !== y) return x < y ? -1 : 1;
  return a.id < b.id ? -1 : 1;
};

export function growTree(nodes: readonly MapNode[]): Branch {
  const top: Branch = { id: EVERYTHING, node: null, children: [] };
  const branches = new Map(
    nodes.map((node): [string, Branch] => [node.id, { id: node.id, node, children: [] }]),
  );

  for (const branch of branches.values()) {
    const parent = branch.node?.parentId ?? null;
    // One whose parent is not here (yet) is drawn at the top rather than lost.
    (parent === null ? top : (branches.get(parent) ?? top)).children.push(branch);
  }
  for (const branch of [top, ...branches.values()]) branch.children.sort(inOrder);

  return top;
}

/** From the top down to `id`, both included; empty when it is not there. */
export function pathTo(top: Branch, id: string): Branch[] {
  if (top.id === id) return [top];
  for (const child of top.children) {
    const path = pathTo(child, id);
    if (path.length > 0) return [top, ...path];
  }
  return [];
}

/** Whether what is under a branch is folded away. What the view starts at is always open. */
const isFolded = (branch: Branch, depth: number) => depth > 0 && branch.node?.collapsed === true;

/**
 * The selection, or the node hiding it: a folded one above it, or the last one
 * the level limit still draws. The top when it is gone or outside the view.
 */
export function visibleSelection(top: Branch, id: string, levels = Infinity): string {
  const path = pathTo(top, id);
  if (path.length === 0) return top.id;

  const hiding = path.findIndex((branch, depth) => depth === levels || isFolded(branch, depth));
  return hiding === -1 || hiding === path.length - 1 ? id : (path[hiding]?.id ?? id);
}

/** The deepest level drawn without a limit, which says whether a limit hides anything. */
export function deepest(branch: Branch, depth = 0): number {
  if (isFolded(branch, depth)) return depth;
  return branch.children.reduce((most, child) => Math.max(most, deepest(child, depth + 1)), depth);
}

/** Where a node goes to stand `by` places from where it is, or null at the end it is already at. */
export function besides(siblings: readonly Branch[], index: number, by: -1 | 1): Place | null {
  if (by === 1) {
    const next = siblings[index + 1];
    return next === undefined ? null : { after: next.id };
  }
  return index <= 0 ? null : before(siblings, index - 1);
}

/** The place right before the sibling at `index`. */
export function before(siblings: readonly Branch[], index: number): Place {
  const previous = siblings[index - 1];
  return previous === undefined ? 'first' : { after: previous.id };
}

/** Which part of a node something is held over: its edges are beside it, its middle is under it. */
export type Zone = 'before' | 'under' | 'after';

export function zoneAt(offset: number, height: number, isTop: boolean): Zone {
  if (isTop) return 'under';
  if (offset < height * 0.25) return 'before';
  return offset > height * 0.75 ? 'after' : 'under';
}

/** Where dropping `id` there puts it, or null where it cannot go. */
export function dropAt(
  top: Branch,
  id: string,
  onto: string,
  zone: Zone,
): { parentId: string | null; place: Place } | null {
  const path = pathTo(top, onto);
  // Under itself or its own descendants, or nowhere.
  if (path.length === 0 || path.some((branch) => branch.id === id)) return null;

  const parent = path.at(-2);
  if (zone === 'under' || parent === undefined) return { parentId: idOf(onto), place: 'last' };

  const siblings = parent.children.filter((branch) => branch.id !== id);
  const index = siblings.findIndex((branch) => branch.id === onto);
  return {
    parentId: idOf(parent.id),
    place: zone === 'after' ? { after: onto } : before(siblings, index),
  };
}

/** The id fuda knows it by: nothing is above the top. */
export const idOf = (id: string): string | null => (id === EVERYTHING ? null : id);

/** A change drawn before fuda has answered. */
export type Pending = { id: string; change: Partial<MapNode> };

/**
 * The nodes with the changes still being saved on them. Also what the next key
 * reads, so a key pressed again before the answer goes one step further
 * instead of sending the same step twice.
 */
export function withPending(nodes: readonly MapNode[], pending: readonly Pending[]): readonly MapNode[] {
  if (pending.length === 0) return nodes;
  return nodes.map((node) =>
    pending.reduce((shown, { id, change }) => (id === node.id ? { ...shown, ...change } : shown), node),
  );
}

/** The nodes with what fuda answered put in, whether they were there or not. */
export function withAnswered(nodes: readonly MapNode[], answered: readonly MapNode[]): MapNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const node of answered) byId.set(node.id, node);
  return [...byId.values()];
}

/** The step the d key takes a task: taken, done, and open again. */
export function nextOperation(node: Pick<MapNode, 'taskState'>): TaskOperation {
  if (node.taskState === 'done') return 'reopen';
  return node.taskState === 'in_progress' ? 'finish' : 'take';
}

export const clampZoom = (zoom: number): number =>
  Math.min(2, Math.max(0.5, Math.round((Number.isFinite(zoom) ? zoom : 1) * 10) / 10));

/** A day as the person's own calendar has it, to compare with a date that has no time. */
export const dayOf = (now: Date): string =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
