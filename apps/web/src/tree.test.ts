import { describe, expect, it } from 'vitest';
import type { MapNode } from './nodes.ts';
import {
  before,
  besides,
  type Branch,
  clampZoom,
  dayOf,
  deepest,
  dropAt,
  EVERYTHING,
  growTree,
  nextOperation,
  pathTo,
  visibleSelection,
  withAnswered,
  withPending,
  zoneAt,
} from './tree.ts';

const node = (id: string, parentId: string | null, over: Partial<MapNode> = {}): MapNode => ({
  id,
  parentId,
  position: id,
  role: null,
  text: id,
  note: null,
  links: [],
  markers: [],
  collapsed: false,
  taskState: null,
  recipient: null,
  heldBy: null,
  finishedBy: null,
  finishedAt: null,
  dueOn: null,
  plannedOn: null,
  plannedTime: null,
  repeat: null,
  nextRoundId: null,
  addedBy: 'person',
  addedAt: '',
  changedBy: 'person',
  changedAt: '',
  stalled: false,
  handState: null,
  handedAt: null,
  handError: null,
  ...over,
});

/** a (b (d), c), e */
const NODES = [node('e', null), node('c', 'a'), node('a', null), node('d', 'b'), node('b', 'a')];
const ids = (branches: readonly Branch[]) => branches.map((branch) => branch.id);
const branchAt = (top: Branch, id: string) => pathTo(top, id).at(-1) as Branch;

describe('the tree', () => {
  it('has siblings in the order of their positions, whatever order they came in', () => {
    const top = growTree(NODES);

    expect(ids(top.children)).toEqual(['a', 'e']);
    expect(ids(branchAt(top, 'a').children)).toEqual(['b', 'c']);
    expect(ids(pathTo(top, 'd'))).toEqual([EVERYTHING, 'a', 'b', 'd']);
    expect(pathTo(top, 'nowhere')).toEqual([]);
  });

  it('compares positions byte by byte, as the database does', () => {
    const top = growTree([node('x', null, { position: 'a1' }), node('y', null, { position: 'Z' })]);

    expect(ids(top.children)).toEqual(['y', 'x']);
  });

  it('draws a node at the top rather than nowhere while its parent is missing', () => {
    expect(ids(growTree([node('b', 'gone')]).children)).toEqual(['b']);
  });
});

describe('what is selected', () => {
  const folded = growTree(
    NODES.map((one) => (one.id === 'a' || one.id === 'b' ? { ...one, collapsed: true } : one)),
  );

  it('is the folded node hiding it, or the top when it is gone', () => {
    expect(visibleSelection(growTree(NODES), 'd')).toBe('d');
    expect(visibleSelection(folded, 'd')).toBe('a');
    expect(visibleSelection(folded, 'a')).toBe('a');
    expect(visibleSelection(folded, 'gone')).toBe(EVERYTHING);
  });

  it('is not hidden by the fold of the node the map starts at', () => {
    expect(visibleSelection(branchAt(folded, 'a'), 'c')).toBe('c');
    expect(visibleSelection(branchAt(folded, 'a'), 'e')).toBe('a');
  });

  it('is the last one a level limit draws', () => {
    expect(visibleSelection(growTree(NODES), 'd', 1)).toBe('a');
    expect(visibleSelection(growTree(NODES), 'd', 3)).toBe('d');
  });

  it('a level limit hides something only when there is something deeper', () => {
    expect(deepest(growTree(NODES))).toBe(3);
    expect(deepest(folded)).toBe(1);
    expect(deepest(branchAt(folded, 'a'))).toBe(1);
  });
});

describe('where a node goes', () => {
  const top = growTree(NODES);
  const three = growTree([node('a', null), node('b', null), node('c', null)]).children;

  it('one step up or down, and nowhere past the ends', () => {
    expect(besides(three, 2, -1)).toEqual({ after: 'a' });
    expect(besides(three, 1, -1)).toBe('first');
    expect(besides(three, 0, -1)).toBeNull();
    expect(besides(three, 0, 1)).toEqual({ after: 'b' });
    expect(besides(three, 2, 1)).toBeNull();
    expect(before(three, 0)).toBe('first');
  });

  it('under what it is dropped on, or beside it at its edges', () => {
    expect(dropAt(top, 'e', 'b', 'under')).toEqual({ parentId: 'b', place: 'last' });
    expect(dropAt(top, 'e', 'c', 'before')).toEqual({ parentId: 'a', place: { after: 'b' } });
    expect(dropAt(top, 'e', 'b', 'after')).toEqual({ parentId: 'a', place: { after: 'b' } });
    expect(dropAt(top, 'c', EVERYTHING, 'under')).toEqual({ parentId: null, place: 'last' });
    // Not counting itself among the ones before it.
    expect(dropAt(top, 'b', 'c', 'before')).toEqual({ parentId: 'a', place: 'first' });
  });

  it('never under itself or what is under it', () => {
    expect(dropAt(top, 'a', 'a', 'under')).toBeNull();
    expect(dropAt(top, 'a', 'd', 'after')).toBeNull();
    expect(dropAt(top, 'a', 'gone', 'under')).toBeNull();
  });

  it('by the part of the node it is held over', () => {
    expect([2, 10, 18].map((offset) => zoneAt(offset, 20, false))).toEqual(['before', 'under', 'after']);
    expect(zoneAt(2, 20, true)).toBe('under');
  });
});

describe('what is drawn before fuda has answered', () => {
  it('has every change on its way, the later over the earlier', () => {
    const shown = withPending(NODES, [
      { id: 'a', change: { collapsed: true, text: 'one' } },
      { id: 'a', change: { text: 'two' } },
      { id: 'gone', change: { text: 'x' } },
    ]);

    expect(shown.find(({ id }) => id === 'a')).toMatchObject({ collapsed: true, text: 'two' });
    expect(shown).toHaveLength(NODES.length);
  });

  it('takes the answer in, whether the node was there or not', () => {
    const all = withAnswered(NODES, [node('a', null, { text: 'new' }), node('f', 'a')]);

    expect(all).toHaveLength(NODES.length + 1);
    expect(all.find(({ id }) => id === 'a')?.text).toBe('new');
  });
});

it('a task goes from open to taken to done and back', () => {
  expect(
    (['not_started', 'in_progress', 'done'] as const).map((taskState) => nextOperation({ taskState })),
  ).toEqual(['take', 'finish', 'reopen']);
});

it('zoom stays within what can be read, and junk is actual size', () => {
  expect([0.1, 1.04, 9, Number.NaN].map(clampZoom)).toEqual([0.5, 1, 2, 1]);
});

it('a day is the one on the person’s own calendar', () => {
  expect(dayOf(new Date(2027, 0, 8, 23, 59))).toBe('2027-01-08');
});
