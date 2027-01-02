import { expect, it } from 'vitest';
import { z } from 'zod';
import { flat } from './flat-schema.ts';
import { type SenderRule, signed } from './signed-schema.ts';

const rule: SenderRule = { fallback: null, person: 'Person' };
const tool = z.strictObject({ id: z.string(), depth: z.number().optional() });
const validate = (value: unknown, rules = rule) => signed(tool, rules)['~standard'].validate(value);
const advertised = (rules = rule) =>
  signed(tool, rules)['~standard'].jsonSchema.input({ target: 'draft-2020-12' });

it('asks for a sender first, and for what the tool asks for after it', () => {
  expect(advertised()).toMatchObject({
    type: 'object',
    properties: { sender: { type: 'string' }, id: { type: 'string' }, depth: { type: 'number' } },
    required: ['sender', 'id'],
    additionalProperties: false,
  });
});

it('asks for none where there is one to fall back on, and says which', () => {
  const schema = advertised({ ...rule, fallback: 'a connector' });

  expect(schema['required']).toEqual(['id']);
  expect(JSON.stringify(schema['properties'])).toContain('a connector');
});

it('keeps a choice between objects one object, which is all the Claude API takes', () => {
  const choice = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('a'), one: z.string() }),
    z.strictObject({ kind: z.literal('b'), two: z.string() }),
  ]);
  const schema = signed(flat(choice, 'kind'), rule)['~standard'].jsonSchema.input({
    target: 'draft-2020-12',
  });

  expect(schema).toMatchObject({ type: 'object', required: ['sender', 'kind'] });
  expect(Object.keys(schema)).not.toEqual(expect.arrayContaining([expect.stringMatching(/Of$/)]));
});

it('hands on the sender and, apart from it, what the tool asked for', async () => {
  expect(await validate({ sender: '  tax papers ', id: 'x' })).toEqual({
    value: { sender: 'tax papers', input: { id: 'x' } },
  });
  expect(await validate({ id: 'x' }, { ...rule, fallback: 'a connector' })).toEqual({
    value: { sender: 'a connector', input: { id: 'x' } },
  });
});

it('still refuses what the tool would', async () => {
  expect(await validate({ sender: 'a', id: 'x', other: 1 })).toHaveProperty('issues');
  expect(await validate({ sender: 'a' })).toHaveProperty('issues');
});

it.each([
  ['nothing', {}],
  ['something else than text', { sender: 3 }],
  ['an empty one', { sender: '  ' }],
  ['one of more than a line', { sender: 'a\nb' }],
  ['one nobody would read', { sender: 'a'.repeat(201) }],
  ["the person's name, however it is written", { sender: 'person' }],
])('refuses %s as the sender', async (_, sender) => {
  expect(await validate({ id: 'x', ...sender })).toEqual({
    issues: [{ message: expect.any(String), path: ['sender'] }],
  });
});

it('takes no arguments at all as no sender', async () => {
  expect(await validate(undefined)).toHaveProperty('issues');
});
