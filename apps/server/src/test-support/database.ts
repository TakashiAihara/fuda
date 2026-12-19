import type { PGlite } from '@electric-sql/pglite';
import type postgres from 'postgres';
import { createDatabase, createEmbeddedDatabase, type ServerDatabase } from '../db/client.ts';
import { assertDisposable } from '../db/disposable.ts';

/**
 * `FUDA_TEST_DATABASE_URL=embedded` runs the suites against the embedded
 * store, in memory and in this process, so the binary's store answers to the
 * same scenarios as a PostgreSQL server. Nothing on disk is touched, so there
 * is nothing for the disposable check to guard.
 */
export const EMBEDDED = 'embedded';

/** The suites' target: a disposable PostgreSQL URL, `embedded`, or unset to skip. */
export function testDatabaseTarget(env: Record<string, string | undefined>): string | undefined {
  const target = env['FUDA_TEST_DATABASE_URL'];

  if (target !== undefined && target !== EMBEDDED) assertDisposable(target, env['FUDA_DATABASE_URL']);

  return target;
}

type Identifier = { identifier: string };

const isIdentifier = (value: unknown): value is Identifier =>
  typeof value === 'object' && value !== null && 'identifier' in value;

/**
 * The part of postgres.js the suites write through — tagged templates whose
 * values are parameters, and `sql(name)` for a column name — over PGlite.
 * Anything else they call is absent, and fails loudly where it is used.
 */
function sqlOver(client: PGlite): postgres.Sql {
  const sql = (first: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof first === 'string') return { identifier: first } satisfies Identifier;

    const params: unknown[] = [];
    let text = first[0] ?? '';

    values.forEach((value, i) => {
      if (isIdentifier(value)) {
        text += `"${value.identifier.replaceAll('"', '""')}"`;
      } else {
        params.push(value);
        text += `$${params.length}`;
      }

      text += first[i + 1] ?? '';
    });

    return client.query(text, params).then((result) => result.rows);
  };

  return sql as unknown as postgres.Sql;
}

export async function openTestDatabase(target: string): Promise<ServerDatabase> {
  if (target !== EMBEDDED) return createDatabase(target);

  const database = await createEmbeddedDatabase('memory://');

  return { ...database, sql: sqlOver(database.client) };
}
