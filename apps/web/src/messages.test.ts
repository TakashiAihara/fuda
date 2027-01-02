import { describe, expect, it } from 'vitest';
import { likelyRecipient, type Recipient, standing } from './messages.ts';

const wrote = (sender: string): Recipient => ({
  sender,
  listening: false,
  lastWrittenAt: '2027-01-02T00:00:00.000Z',
});
const listens = (sender: string): Recipient => ({ sender, listening: true, lastWrittenAt: null });

describe('who a message goes to unless another is chosen', () => {
  const node = { heldBy: 'session:holder', addedBy: 'session:author' };

  it('is the holder, then whoever filed the node, then the only one listening', () => {
    const all = [listens('session:x'), wrote('session:author'), wrote('session:holder')];

    expect(likelyRecipient(node, all)).toBe('session:holder');
    expect(likelyRecipient({ ...node, heldBy: null }, all)).toBe('session:author');
    expect(likelyRecipient({ heldBy: null, addedBy: 'person' }, all)).toBe('session:x');
  });

  it('is nobody when that is a guess, or when they are not there to read it', () => {
    expect(likelyRecipient(node, [listens('session:x'), listens('session:y')])).toBe('');
    expect(likelyRecipient(node, [wrote('session:x')])).toBe('');
    expect(likelyRecipient(node, [])).toBe('');
  });
});

describe('how a message stands', () => {
  it('is said until the reply says it', () => {
    const closedAt = '2027-01-02T00:00:00.000Z';

    expect(standing({ state: 'unanswered', closedAt: null })).toBe('waiting for a reply');
    expect(standing({ state: 'deferred', closedAt: null })).toBe('put off for now');
    expect(standing({ state: 'unanswered', closedAt })).toBe('taken back');
    expect(standing({ state: 'answered', closedAt })).toBeNull();
  });
});
