import { expect, it } from 'vitest';
import type { Suggestion } from './client.ts';
import { formatSuggestion } from './format.ts';

const suggestion = (over: Partial<Suggestion>): Suggestion => ({
  id: 's1',
  sender: 'session:a',
  kind: 'add',
  nodeId: null,
  otherNodeId: null,
  payload: { nodeText: null, otherNodeText: null, afterText: null },
  state: 'waiting',
  outcomeNote: null,
  createdAt: '2027-01-01T00:00:00.000Z',
  settledAt: null,
  adoptedNodeId: null,
  ...over,
});
const names = { nodeText: 'a node', otherNodeText: 'another', afterText: null };

it.each<[Partial<Suggestion>, string]>([
  [
    { payload: { ...names, text: 'an idea', nodeText: null } },
    'add “an idea” under the top\n     waiting for the person',
  ],
  [
    { kind: 'edit', payload: { ...names, text: 'better', note: null, links: [] }, state: 'rejected' },
    'change “a node”: to “better” and its note and its links\n     rejected',
  ],
  [
    { kind: 'move', payload: names, state: 'adopted', adoptedNodeId: 'n1' },
    'move “a node” under “another”\n     adopted, as n1',
  ],
  [
    { kind: 'move', payload: { ...names, place: 'first' } },
    'move “a node” under “another”, first\n     waiting for the person',
  ],
  [
    { kind: 'move', payload: { ...names, place: { after: 'n2' }, afterText: 'a third' } },
    'move “a node” under “another”, after “a third”\n     waiting for the person',
  ],
  [
    { kind: 'merge', payload: names, state: 'dropped' },
    'merge “a node” into “another”\n     dropped: its node was deleted',
  ],
  [
    { kind: 'delete', payload: names, outcomeNote: 'there is work here' },
    'delete “a node”\n     waiting for the person\n     it could not be adopted: there is work here',
  ],
])('says what was asked for and what came of it: %j', (over, said) => {
  expect(formatSuggestion(suggestion(over))).toBe(`s1  ${said}`);
});
