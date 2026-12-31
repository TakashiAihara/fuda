import type { NodeRole } from './node.ts';
import { isProtected, type TaskColumns } from './task.ts';

/** Enough of a node to say where it is. */
export type Placed = { id: string; parentId: string | null };

/**
 * Whether a node may go under `newParentId` (null for the top): anywhere except
 * under itself or its own descendants. `above` is the new parent's own chain of
 * ids, from it up to the top.
 *
 * Only true for as long as the tree stays still. Two moves that each pass this
 * can make a cycle between them, so it is asked under the tree's lock.
 */
export function canMoveUnder(nodeId: string, above: readonly string[]): boolean {
  return !above.includes(nodeId);
}

/** The node's leaves: the nodes at the ends of the subtree, itself when it has no children. */
function leavesOf<T extends Placed>(subtree: readonly T[]): T[] {
  const parents = new Set(subtree.map((node) => node.parentId));
  return subtree.filter((node) => !parents.has(node.id));
}

/**
 * Which nodes making a whole subtree into tasks touches: each leaf that is not
 * already a project or a task. The other leaves are left as they are and
 * reported, so the person can see what was passed over.
 */
export function leavesToMakeTasks<T extends Placed & { role: NodeRole | null }>(
  subtree: readonly T[],
): { made: T[]; skipped: T[] } {
  const leaves = leavesOf(subtree);

  return {
    made: leaves.filter((node) => node.role === null),
    skipped: leaves.filter((node) => node.role !== null),
  };
}

/**
 * The nodes that keep a subtree from being deleted. One protected task anywhere
 * in it refuses the whole deletion.
 */
export function protectedIn<
  T extends { role: NodeRole | null; advancedByItem: boolean } & Pick<
    TaskColumns,
    'taskState' | 'workedSince'
  >,
>(subtree: readonly T[]): T[] {
  return subtree.filter((node) => node.role === 'task' && isProtected(node, node.advancedByItem));
}

/**
 * Whether a node may be given this role. Only a protected task is held to the
 * one it has; making something a task is always allowed.
 */
export function canChangeRole(
  node: { role: NodeRole | null; advancedByItem: boolean } & Pick<TaskColumns, 'taskState' | 'workedSince'>,
  to: NodeRole | null,
): boolean {
  return to === 'task' || node.role !== 'task' || !isProtected(node, node.advancedByItem);
}
