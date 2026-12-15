import { z } from 'zod';

/**
 * What a section is. An item holds several, and several may share a kind —
 * two questions in one exchange is ordinary.
 */
export const SECTION_KINDS = ['report', 'notice', 'question', 'request'] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

/**
 * How a section is answered. Absent means no answer is owed — that, and not
 * the kind, is what makes a section reply-free.
 *
 * Meant to grow, which is why this reaches the database as checked text rather
 * than an enum: adding to a check constraint is a migration, adding to an enum
 * in use is a fight.
 */
export const REPLY_FORMS = ['free_text', 'choice', 'approval', 'external_tool', 'pickup'] as const;
export type ReplyForm = (typeof REPLY_FORMS)[number];

export const SECTION_STATES = [
  'unanswered',
  'deferred',
  'answered',
  'not_started',
  'in_progress',
  'done',
] as const;
export type SectionState = (typeof SECTION_STATES)[number];

/** The states a section runs through when it is answered rather than taken. */
export const ANSWERING_STATES = ['unanswered', 'deferred', 'answered'] as const;
/** The states a taken request runs through. */
export const REQUEST_STATES = ['not_started', 'in_progress', 'done'] as const;

/**
 * Which state machine a section runs is decided by its reply form, not by its
 * kind. `pickup` is taken and started; every other form is answered; no form
 * owes nothing and therefore has no state. Total, and non-overlapping.
 */
export function statesFor(replyForm: ReplyForm | null): readonly SectionState[] {
  if (replyForm === null) return [];
  return replyForm === 'pickup' ? REQUEST_STATES : ANSWERING_STATES;
}

/** Where a section starts life. Null when nothing is owed. */
export function initialStateFor(replyForm: ReplyForm | null): SectionState | null {
  if (replyForm === null) return null;
  return replyForm === 'pickup' ? 'not_started' : 'unanswered';
}

const TRANSITIONS: Record<SectionState, readonly SectionState[]> = {
  unanswered: ['answered', 'deferred'],
  deferred: ['unanswered'],
  answered: [],
  not_started: ['in_progress'],
  // Back to not started is the stale path: taken, then no movement for long
  // enough that nobody is really working on it.
  in_progress: ['done', 'not_started'],
  done: [],
};

export function canAdvance(replyForm: ReplyForm | null, from: SectionState, to: SectionState) {
  const allowed = statesFor(replyForm);
  if (!allowed.includes(from) || !allowed.includes(to)) return false;
  return TRANSITIONS[from].includes(to);
}

/**
 * Whether `picker` may take this section: an unstarted pickup request that is
 * addressed to it or to nobody, in an item somebody else raised.
 *
 * The picker never takes what it raised itself — writing the item is the
 * claim that the work is done, so picking up its own request would be
 * answering itself. This is a comparison, not a check, like `canAnswer`.
 */
export function canPickUp(
  picker: string,
  itemSender: string,
  section: { replyForm: ReplyForm | null; state: SectionState | null; recipient: string | null },
): boolean {
  return (
    picker !== itemSender &&
    section.replyForm === 'pickup' &&
    section.state === 'not_started' &&
    (section.recipient === null || section.recipient === picker)
  );
}

/**
 * A section that owes nothing: answered, done, or never asked for anything.
 *
 * Deferred is not settled. Postponing is not finishing, so an item with
 * nothing but deferred sections stays open — it just stops being reminded
 * about and sits below the unanswered ones.
 */
export function isSettled(state: SectionState | null): boolean {
  return state === null || state === 'answered' || state === 'done';
}

const nonEmpty = z.string().trim().min(1);

const optionSchema = z.object({
  value: nonEmpty,
  label: nonEmpty,
  /**
   * Which one the writer would take. The screen only marks it and never
   * reorders, which is why the writer has to put it first — the order the
   * person reads is the order the agent wrote.
   */
  recommended: z.boolean().optional(),
});
export type SectionOption = z.infer<typeof optionSchema>;

const bodyBase = z.object({ text: nonEmpty });

/**
 * Only the two schemes that navigate. The screen puts a link in an `href`, and
 * a `javascript:` link runs as script in the screen when clicked, so the agent
 * that writes an item could otherwise hand the person something to execute.
 * A plain `z.url()` takes every scheme, so the check is here.
 */
const linkSchema = z.url({
  protocol: /^https?$/,
  error: 'a link has to be an http or https URL',
});

/**
 * The varying half of a section. What it must carry depends on the reply form:
 * a choice without options cannot be answered.
 *
 * A link is optional: signing in somewhere or confirming with a person is work
 * done elsewhere with no address to hand over.
 */
export const bodySchema = bodyBase.extend({
  options: z.array(optionSchema).optional(),
  link: linkSchema.optional(),
});
export type SectionBody = z.infer<typeof bodySchema>;

export const sectionInputSchema = z
  .object({
    kind: z.enum(SECTION_KINDS),
    replyForm: z.enum(REPLY_FORMS).nullable().default(null),
    // Who owes the answer. Absent means anyone, which is what lets an
    // unaddressed request be taken by whoever reaches it first.
    recipient: nonEmpty.nullable().default(null),
    body: bodySchema,
  })
  .superRefine((section, ctx) => {
    const options = section.body.options ?? [];

    if (section.replyForm === 'choice') {
      if (options.length < 2) {
        ctx.addIssue({
          code: 'custom',
          path: ['body', 'options'],
          message: 'a choice needs at least two options to be a choice',
        });
      }

      const marked = options.flatMap((option, index) => (option.recommended === true ? [index] : []));

      if (marked.length > 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['body', 'options'],
          message: 'at most one option can be recommended, or the mark says nothing',
        });
      }

      // The screen leads with the first option, so a mark on any other one
      // promises something the reader is not shown first.
      if (marked.length === 1 && marked[0] !== 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['body', 'options'],
          message: 'the recommended option has to be the first one',
        });
      }

      // Inside the branch with the rest of the option rules, because all of
      // them are about being answered: a report that names the same thing twice
      // for the record is not refused for it.
      const values = options.map((option) => option.value);
      const repeated = values.find((value, index) => values.indexOf(value) !== index);

      if (repeated !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['body', 'options'],
          message: `${repeated} is offered twice, and an answer can only name one of them`,
        });
      }
    }
  });

export type SectionInput = z.input<typeof sectionInputSchema>;
export type Section = z.output<typeof sectionInputSchema>;
