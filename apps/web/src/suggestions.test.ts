import { describe, expect, it } from 'vitest';
import { rewritable, rewritten, shownOnMap, type Suggestion } from './suggestions.ts';
import { EVERYTHING } from './tree.ts';

const suggestion = (over: Partial<Suggestion>, payload: Partial<Suggestion['payload']> = {}): Suggestion => ({
  id: 's',
  sender: 'session:a',
  kind: 'add',
  nodeId: null,
  otherNodeId: null,
  state: 'waiting',
  outcomeNote: null,
  createdAt: '2027-01-01T00:00:00.000Z',
  adoptedNodeId: null,
  ...over,
  payload: { nodeText: null, otherNodeText: null, afterText: null, ...payload },
});

const ids = (shown: Map<string, Suggestion[]>) =>
  [...shown].map(([at, there]) => [at, there.map(({ id }) => id)]);

describe('where the map shows what waits', () => {
  it('puts a new node under its parent or the top, and marks the ones that would change', () => {
    const { added, changed } = shownOnMap([
      suggestion({ id: '1' }),
      suggestion({ id: '2', nodeId: 'n' }),
      suggestion({ id: '3', nodeId: 'n', kind: 'move', otherNodeId: 'm' }),
      suggestion({ id: '4', nodeId: 'n', kind: 'delete' }),
    ]);

    expect(ids(added)).toEqual([
      [EVERYTHING, ['1']],
      ['n', ['2']],
    ]);
    expect(ids(changed)).toEqual([['n', ['3', '4']]]);
  });

  it('marks both nodes of a merge: one goes, and the other takes on what it had', () => {
    const { changed } = shownOnMap([suggestion({ id: '1', nodeId: 'n', kind: 'merge', otherNodeId: 'm' })]);

    expect(ids(changed)).toEqual([
      ['n', ['1']],
      ['m', ['1']],
    ]);
  });
});

describe('rewriting a suggestion', () => {
  it('offers the words it has, and a note on a new node', () => {
    expect(rewritable(suggestion({}, { text: 'an idea', note: null }))).toEqual({
      text: 'an idea',
      note: '',
    });
    expect(rewritable(suggestion({ kind: 'edit' }, { text: 'better' }))).toEqual({ text: 'better' });
    expect(rewritable(suggestion({ kind: 'edit' }, { note: null }))).toEqual({ note: '' });
    expect(rewritable(suggestion({ kind: 'edit' }, { links: [] }))).toEqual({});
    expect(rewritable(suggestion({ kind: 'delete' }))).toEqual({});
  });

  it('sends only what the person changed, an emptied note as none', () => {
    const one = suggestion({}, { text: 'an idea', note: 'why\n' });

    expect(rewritten(one, { text: 'an idea', note: 'why\n' })).toEqual({});
    expect(rewritten(one, { text: ' a better idea ', note: 'why' })).toEqual({ text: 'a better idea' });
    expect(rewritten(one, { text: 'an idea', note: ' ' })).toEqual({ note: null });

    // A field of one line has no breaks, and taking them out is nobody's change.
    const lines = suggestion({}, { text: 'first\n second', note: null });
    expect(rewritable(lines).text).toBe('first second');
    expect(rewritten(lines, { text: 'first second', note: 'why' })).toEqual({ note: 'why' });
  });
});
