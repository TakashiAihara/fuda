import { describe, expect, it } from 'vitest';
import { canPickUp } from './section.ts';

const base = { replyForm: 'pickup', state: 'not_started', recipient: null } as const;

describe('canPickUp(picker, itemSender, section)', () => {
  it('takes an unaddressed request raised by somebody else', () => {
    expect(canPickUp('agent:a', 'person', base)).toBe(true);
  });

  it('takes a request addressed to the picker', () => {
    expect(canPickUp('agent:a', 'person', { ...base, recipient: 'agent:a' })).toBe(true);
  });

  it('leaves a request addressed to somebody else', () => {
    expect(canPickUp('agent:a', 'person', { ...base, recipient: 'agent:b' })).toBe(false);
  });

  it('never takes what the picker raised itself, addressed to it or to nobody', () => {
    expect(canPickUp('agent:a', 'agent:a', base)).toBe(false);
    expect(canPickUp('agent:a', 'agent:a', { ...base, recipient: 'agent:a' })).toBe(false);
  });

  it.each(['in_progress', 'done'] as const)('does not take a request that is %s', (state) => {
    expect(canPickUp('agent:a', 'person', { ...base, state })).toBe(false);
  });

  it.each(['free_text', 'choice', 'approval', 'external_tool', null] as const)(
    'does not take a section whose reply form is %s',
    (replyForm) => {
      expect(canPickUp('agent:a', 'person', { replyForm, state: null, recipient: null })).toBe(false);
      expect(canPickUp('agent:a', 'person', { replyForm, state: 'unanswered', recipient: null })).toBe(false);
    },
  );
});
