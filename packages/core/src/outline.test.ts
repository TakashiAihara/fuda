import { describe, expect, it } from 'vitest';
import { outlineMarkdown, outlineSchema } from './outline.ts';

const node = (id: string, parentId: string | null, over = {}) => ({
  id,
  parentId,
  text: id,
  note: null,
  links: [],
  taskState: null,
  ...over,
});

const at = (under: number | null) => ({ text: 'x', priority: null, under });

describe('a tree brought in', () => {
  it('has each node after the one it is under, and one that everything is under', () => {
    expect(outlineSchema.safeParse([at(null), at(0), at(1), at(0)]).success).toBe(true);
    const deep = (levels: number) => Array.from({ length: levels }, (_, n) => at(n === 0 ? null : n - 1));
    expect(outlineSchema.safeParse(deep(1000)).success).toBe(true);
    expect(outlineSchema.safeParse(deep(1001)).success).toBe(false);
    for (const nodes of [[], [at(0)], [at(null), at(null)], [at(null), at(1)], [at(null), at(2), at(0)]]) {
      expect(outlineSchema.safeParse(nodes).success).toBe(false);
    }
  });
});

describe('the tree as markdown', () => {
  it('may be deeper than a stack is', () => {
    const levels = 12_000;
    const chain = Array.from({ length: levels }, (_, n) => node(`${n}`, n === 0 ? null : `${n - 1}`));
    expect(outlineMarkdown(chain).split('\n')).toHaveLength(levels + 1);
  });

  it('has the whole address in a link, whatever is in it', () => {
    const links = [{ url: 'https://example.com/a>x <b>', title: 'x' }];
    expect(outlineMarkdown([node('a', null, { links })])).toContain(
      '[x](<https://example.com/a%3Ex%20%3Cb%3E>)',
    );
  });

  it('is nested bullets, in the order the nodes are in, with a box on a task', () => {
    expect(
      outlineMarkdown([
        node('top', 'somewhere above'),
        node('b', 'top', { taskState: 'done' }),
        node('a', 'top', { taskState: 'in_progress' }),
        node('under a', 'a'),
      ]),
    ).toBe('- top\n  - [x] b\n  - [ ] a\n    - under a\n');
  });

  it('has a node’s links and note under it, before its children', () => {
    expect(
      outlineMarkdown([
        node('a', null, {
          text: 'two\nlines',
          links: [{ url: 'https://example.com/(x)', title: 'x [y]' }, { url: 'https://example.com' }],
          note: 'why\n\n- because',
        }),
        node('b', 'a'),
      ]),
    ).toBe(
      [
        '- two\\',
        '  lines\\',
        String.raw`  [x \[y\]](<https://example.com/(x)>)\ `.trimEnd(),
        '  [https://example.com](<https://example.com>)',
        '  > why',
        '  >',
        '  > - because',
        '  - b',
        '',
      ].join('\n'),
    );
  });

  it('keeps a note to the letter, and a link on one line', () => {
    const links = [{ url: 'https://example.com', title: 'two\nlines' }];
    expect(outlineMarkdown([node('a', null, { links, note: 'broken  \nhere' })])).toBe(
      '- a\\\n  [two lines](<https://example.com>)\n  > broken  \n  > here\n',
    );
  });

  it.each([
    ['# not a heading', String.raw`\# not a heading`],
    ['1. not a list', String.raw`1\. not a list`],
    ['- nor this', String.raw`\- nor this`],
    ['a *b* _c_ `d` <e>', String.raw`a \*b\* \_c\_ \`d\` \<e>`],
    ['2 > 1, 3.5 and C#', '2 > 1, 3.5 and C#'],
  ])('keeps %s as it was written', (text, written) => {
    expect(outlineMarkdown([node('a', null, { text })])).toBe(`- ${written}\n`);
  });

  it('is nothing when there is nothing', () => {
    expect(outlineMarkdown([])).toBe('');
  });
});
