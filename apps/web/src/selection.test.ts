import { expect, it } from 'vitest';
import { searchFor, whereIn } from './selection.ts';

const NOWHERE = { view: 'list', item: null, node: null, under: null } as const;

it('reads what a link names, and nothing from an empty one', () => {
  expect(whereIn('')).toEqual(NOWHERE);
  expect(whereIn('?item=&view=nonsense')).toEqual(NOWHERE);
  expect(whereIn('?view=map&node=n&under=u')).toEqual({ view: 'map', item: null, node: 'n', under: 'u' });
});

it('writes only what there is, and keeps what is not its own', () => {
  expect(searchFor(NOWHERE, '?item=old')).toBe('');
  expect(searchFor({ ...NOWHERE, view: 'tasks', node: 'n' }, '?debug=1&item=old')).toBe(
    '?debug=1&view=tasks&node=n',
  );
});
