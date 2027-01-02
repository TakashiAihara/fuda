import { describe, expect, it } from 'vitest';
import { mergedInto, rewrite, suggestionInputSchema } from './suggestion.ts';

const NODE = '019ff5f5-a041-7cae-b500-fd404389868b';
const OTHER = '019ff5f5-a041-7cae-b500-fd404389868c';
const read = (input: unknown) => suggestionInputSchema.safeParse(input);

describe('what an agent may suggest', () => {
  it('names a node the way the database does, and not one twice in two spellings', () => {
    expect(read({ kind: 'delete', nodeId: NODE.toUpperCase() }).data).toEqual({
      kind: 'delete',
      nodeId: NODE,
    });
    expect(read({ kind: 'merge', nodeId: NODE, otherNodeId: NODE.toUpperCase() }).success).toBe(false);
  });

  it('is a node to add, at the top when it names no parent', () => {
    expect(read({ kind: 'add', text: ' an idea ' }).data).toEqual({
      kind: 'add',
      nodeId: null,
      text: 'an idea',
      note: null,
      links: [],
    });
  });

  it('is one change to a node', () => {
    for (const change of [
      { kind: 'edit', nodeId: NODE, note: null },
      { kind: 'move', nodeId: NODE, otherNodeId: null },
      { kind: 'move', nodeId: NODE, otherNodeId: OTHER, place: { after: NODE } },
      { kind: 'merge', nodeId: NODE, otherNodeId: OTHER },
      { kind: 'delete', nodeId: NODE },
    ]) {
      expect(read(change).success, JSON.stringify(change)).toBe(true);
    }
  });

  it.each([
    ['a kind there is none of', { kind: 'rename', nodeId: NODE, text: 'x' }],
    ['a node with nothing in it', { kind: 'add', text: ' ' }],
    ["a role, which stays the person's to give", { kind: 'add', text: 'x', role: 'task' }],
    ['an edit that changes nothing', { kind: 'edit', nodeId: NODE }],
    ['a move that does not say where to', { kind: 'move', nodeId: NODE }],
    ['a merge into itself', { kind: 'merge', nodeId: NODE, otherNodeId: NODE }],
    ['a deletion with words', { kind: 'delete', nodeId: NODE, text: 'x' }],
    ['a link that is not one', { kind: 'add', text: 'x', links: [{ url: 'javascript:alert(1)' }] }],
  ])('is not %s', (_what, input) => {
    expect(read(input).success).toBe(false);
  });
});

describe('adopting words', () => {
  const suggested = { text: 'an idea', note: null, links: [] };

  it('takes them as they are when the person says the same', () => {
    expect(rewrite(suggested, {})).toEqual({ content: suggested, rewritten: false });
    expect(rewrite(suggested, { text: 'an idea', links: [] }).rewritten).toBe(false);
  });

  it("puts the person's over them, and says so", () => {
    expect(rewrite(suggested, { text: 'a better idea' })).toEqual({
      content: { ...suggested, text: 'a better idea' },
      rewritten: true,
    });
    expect(rewrite({ ...suggested, note: 'long' }, { note: null }).content.note).toBeNull();
  });
});

const link = (name: string) => ({ url: `https://example.com/${name}` });

describe('merging a node into another', () => {
  it('keeps both notes, and each link once', () => {
    expect(
      mergedInto({ note: 'mine', links: [link('a')] }, { note: 'yours', links: [link('a'), link('b')] }),
    ).toEqual({ note: 'mine\n\nyours', links: [link('a'), link('b')] });
    expect(mergedInto({ note: null, links: [] }, { note: 'yours', links: [] }).note).toBe('yours');
    expect(mergedInto({ note: null, links: [] }, { note: null, links: [] }).note).toBeNull();
  });
});
