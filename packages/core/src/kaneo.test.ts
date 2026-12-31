import { describe, expect, it } from 'vitest';
import { kaneoDueOn, kaneoMarkers, kaneoSender, kaneoSummary, kaneoTaskState } from './kaneo.ts';

const task = (status: string, columnName: string | null = null, final = false) => ({
  status,
  columnName,
  final,
});
const senderOf = (authorId: string | null, authorName: string | null) =>
  kaneoSender({ authorId, authorName }, 'me', 'person');

describe('what a Kaneo task becomes', () => {
  it.each([
    ['to-do', task('to-do', 'To Do'), 'not_started'],
    ['in progress', task('in-progress', 'In Progress'), 'in_progress'],
    ['in review', task('in-review', 'In Review'), 'not_started'],
    ['done', task('done', 'Done', true), 'done'],
    ['a final column of another name', task('shipped', 'Shipped', true), 'done'],
    ['planned', task('planned'), 'not_started'],
    ['archived', task('archived'), 'not_started'],
  ])('%s', (_name, given, state) => {
    expect(kaneoTaskState(given, [])).toBe(state);
  });

  it('is done in a column the person names, by its name or its slug', () => {
    expect(kaneoTaskState(task('in-review', 'In Review'), ['in review'])).toBe('done');
    expect(kaneoTaskState(task('in-review', 'In Review'), [' In-Review '])).toBe('done');
    expect(kaneoTaskState(task('archived'), ['archived'])).toBe('done');
    expect(kaneoTaskState(task('to-do', 'To Do'), ['archived'])).toBe('not_started');
  });

  it('has the priority of the same rank, and none for the rest', () => {
    expect(['urgent', 'high', 'medium', 'low', 'no-priority', ''].map(kaneoMarkers)).toEqual([
      ['priority-1'],
      ['priority-2'],
      ['priority-3'],
      ['priority-4'],
      [],
      [],
    ]);
  });
});

describe('the day a Kaneo task is due', () => {
  // The 8th in Tokyo, picked there: stored as an instant still on the 7th.
  const dueAt = '2027-01-07T15:00:00.000Z';

  it('is the one that was picked, in the zone it was picked in', () => {
    expect(kaneoDueOn({ dueAt, dueTimeZone: 'Asia/Tokyo' }, 'UTC')).toBe('2027-01-08');
  });

  it("is read in fuda's zone when Kaneo names none, or one nobody knows", () => {
    expect(kaneoDueOn({ dueAt, dueTimeZone: null }, 'Asia/Tokyo')).toBe('2027-01-08');
    expect(kaneoDueOn({ dueAt, dueTimeZone: null }, 'UTC')).toBe('2027-01-07');
    expect(kaneoDueOn({ dueAt, dueTimeZone: 'Mars/Olympus' }, 'UTC')).toBe('2027-01-07');
  });

  it('is nothing when there is none', () => {
    expect(kaneoDueOn({ dueAt: null, dueTimeZone: 'UTC' }, 'UTC')).toBeNull();
  });
});

describe('a Kaneo comment', () => {
  it('is the person’s, or that of somebody known from Kaneo', () => {
    expect(senderOf('me', 'Me')).toBe('person');
    expect(senderOf('u2', 'Claude')).toBe('kaneo:Claude');
    expect(senderOf('u2', null)).toBe('kaneo:u2');
    expect(senderOf(null, ' ')).toBe('kaneo:unknown');
  });

  it('is listed by its first line that says something', () => {
    expect(kaneoSummary('<!-- session\nid=1 -->\n\n  Merged it.\nMore.')).toBe('Merged it.');
    expect(kaneoSummary('<!-- only a mark -->')).toBe('(a comment with nothing to read)');
    expect(kaneoSummary('one <!-- a <!-- b -->two<!-- c --> three <!-- open')).toBe(
      'one two three <!-- open',
    );
    expect(kaneoSummary('🍣'.repeat(300))).toHaveLength(200);
  });
});
