import { expect, it } from 'vitest';
import { z } from 'zod';
import { flat } from './flat-schema.ts';

const shape = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('circle'), at: z.string(), radius: z.number() }),
  z.strictObject({ kind: z.literal('dot'), at: z.string().nullable(), label: z.string().optional() }),
]);

it('advertises a choice between objects as one object, saying what goes with what', () => {
  expect(flat(shape, 'kind')['~standard'].jsonSchema.input({ target: 'draft-2020-12' })).toEqual({
    $schema: expect.any(String),
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['circle', 'dot'] },
      at: { anyOf: [{ type: 'string' }, { type: ['string', 'null'] }] },
      radius: { type: 'number', description: 'only with kind circle; required with kind circle' },
      label: { type: 'string', description: 'only with kind dot' },
    },
    required: ['kind', 'at'],
    additionalProperties: false,
  });
});

it('still accepts only what the choice does', async () => {
  const validate = flat(shape, 'kind')['~standard'].validate;

  expect(await validate({ kind: 'dot', at: null })).toEqual({ value: { kind: 'dot', at: null } });
  expect(await validate({ kind: 'dot', at: null, radius: 1 })).toHaveProperty('issues');
});
