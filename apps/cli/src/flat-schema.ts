import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';

type JsonObject = {
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
};

/**
 * A choice between objects, advertised as one object with everything any of
 * them takes. The Claude API refuses a tool whose schema is a choice at its top
 * level, and with it every request of the session that has the tool. What goes
 * with what is said in words; the choice itself still decides what is accepted.
 *
 * `tag` is the field the objects are told apart by.
 */
export function flat<Input, Output>(
  schema: StandardSchemaWithJSON<Input, Output>,
  tag: string,
): StandardSchemaWithJSON<Input, Output> {
  const standard = schema['~standard'];

  return {
    '~standard': {
      ...standard,
      jsonSchema: {
        ...standard.jsonSchema,
        input: (options) => {
          const { oneOf, ...rest } = standard.jsonSchema.input(options);
          return { ...rest, ...oneObject(oneOf as JsonObject[], tag) };
        },
      },
    },
  };
}

function oneObject(choices: JsonObject[], tag: string): Record<string, unknown> {
  const nameOf = (choice: JsonObject) => String(choice.properties[tag]?.['const']);
  const names = [...new Set(choices.flatMap((choice) => Object.keys(choice.properties)))];

  const properties = names.map((name): [string, unknown] => {
    if (name === tag) return [name, { type: 'string', enum: choices.map(nameOf) }];

    const takers = choices.filter((choice) => name in choice.properties);
    const needers = takers.filter((choice) => choice.required?.includes(name));
    const shapes = [...new Set(takers.map((choice) => JSON.stringify(choice.properties[name])))].map(
      (shape) => JSON.parse(shape) as Record<string, unknown>,
    );
    const said = [
      ...(takers.length === choices.length ? [] : [`only with ${tag} ${takers.map(nameOf).join(', ')}`]),
      ...(needers.length === 0 || needers.length === choices.length
        ? []
        : [`required with ${tag} ${needers.map(nameOf).join(', ')}`]),
    ];

    return [
      name,
      {
        ...(shapes.length === 1 ? shapes[0] : { anyOf: shapes }),
        ...(said.length === 0 ? {} : { description: said.join('; ') }),
      },
    ];
  });

  return {
    type: 'object',
    properties: Object.fromEntries(properties),
    required: names.filter((name) => choices.every((choice) => choice.required?.includes(name))),
    additionalProperties: false,
  };
}
