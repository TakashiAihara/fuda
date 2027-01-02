import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';

const LONGEST = 200;

export type SenderRule = {
  /** Who a call is from that does not say. */
  fallback: string | null;
  /** The person's name, which no agent goes by: what is sent under it counts as done by the person. */
  person: string;
};

/** What keeps a name from being a sender, or nothing. */
export function senderProblem(sender: string, { person }: Pick<SenderRule, 'person'>): string | null {
  if (sender === '') return 'a sender cannot be empty';
  if (sender.length > LONGEST) return `a sender is ${LONGEST} characters at most`;
  // One line wherever it is shown.
  if (/\p{Cc}/u.test(sender)) return 'a sender is one line of text';
  if (sender.toLowerCase() === person.toLowerCase()) {
    return `${person} is the person who reads this, not you. Go by a name of your own`;
  }
  return null;
}

/**
 * A tool's input with who calls it put in front. Taken off again here, so that
 * what is behind it is checked and answered as if it had not been there.
 */
export function signed<Input>(
  schema: StandardSchemaWithJSON<unknown, Input>,
  rule: SenderRule,
): StandardSchemaWithJSON<unknown, { sender: string; input: Input }> {
  const inner = schema['~standard'];

  return {
    '~standard': {
      version: inner.version,
      vendor: inner.vendor,
      validate: async (value) => {
        const { sender: said = rule.fallback, ...rest } = (value ?? {}) as Record<string, unknown>;
        if (typeof said !== 'string') {
          return {
            issues: [
              {
                message:
                  'say who you are: the name this conversation goes by in fuda, the same in every call',
                path: ['sender'],
              },
            ],
          };
        }

        const sender = said.trim();
        const problem = senderProblem(sender, rule);
        if (problem !== null) return { issues: [{ message: problem, path: ['sender'] }] };

        const checked = await inner.validate(rest);
        return checked.issues === undefined ? { value: { sender, input: checked.value } } : checked;
      },
      jsonSchema: {
        ...inner.jsonSchema,
        input: (options) => {
          const {
            properties = {},
            required = [],
            ...shape
          } = inner.jsonSchema.input(options) as {
            properties?: Record<string, unknown>;
            required?: string[];
          };
          return {
            ...shape,
            properties: {
              sender: {
                type: 'string',
                minLength: 1,
                maxLength: LONGEST,
                description: `The name this conversation goes by in fuda, the same in every call of it.${
                  rule.fallback === null ? '' : ` Without one the call is from ${rule.fallback}.`
                }`,
              },
              ...properties,
            },
            required: rule.fallback === null ? ['sender', ...required] : required,
          };
        },
      },
    },
  };
}
