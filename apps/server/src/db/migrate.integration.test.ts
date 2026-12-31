import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDisposable } from './disposable.ts';
import { createDatabase, type Database } from './client.ts';
import { runMigrations } from './migrate.ts';
import { createItemRepository } from '../repository/items.ts';

// Real PostgreSQL, driven the way the server drives it.
//
// Deliberately not FUDA_DATABASE_URL. This suite drops the public schema, and a
// developer with FUDA_DATABASE_URL exported at their own fuda would lose it by
// running the tests. A separate variable makes destroying the database an
// explicit choice; the guard below makes reusing the real one impossible even
// when both are set to the same thing by accident.
const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

describe.skipIf(!url)('migrations', () => {
  let database: Database;

  beforeAll(async () => {
    database = createDatabase(url as string);
    await database.sql`drop schema if exists public cascade`;
    await database.sql`create schema public`;
    await database.sql`drop table if exists drizzle.__drizzle_migrations`;
  });

  afterAll(async () => {
    await database.close();
  });

  it('installs pg_trgm, which the search index needs', async () => {
    await runMigrations(database);

    const rows = await database.sql`select 1 from pg_extension where extname = 'pg_trgm'`;

    expect(rows).toHaveLength(1);
  });

  it('indexes the searchable text of an item for ILIKE', async () => {
    await runMigrations(database);

    const rows = await database.sql`
      select indexdef from pg_indexes
      where schemaname = 'public' and tablename = 'items'
        and indexdef ilike '%using gin%' and indexdef ilike '%gin_trgm_ops%'`;

    expect(rows).toHaveLength(1);
  });

  it('is idempotent, because the server migrates on every start', async () => {
    await runMigrations(database);
    const [before] = await database.sql`select count(*)::int as count from drizzle.__drizzle_migrations`;

    await runMigrations(database);
    const [after] = await database.sql`select count(*)::int as count from drizzle.__drizzle_migrations`;

    // Each migration is applied once, however many times the server restarted.
    // Counted rather than hardcoded: the number of migrations grows.
    expect(after?.['count']).toBe(before?.['count']);
    expect(before?.['count']).toBeGreaterThan(0);
  });

  it('refuses a second section at a position its item already holds', async () => {
    await runMigrations(database);
    const written = await createItemRepository(database).write({
      summary: 'two reports',
      sender: 'session:test',
      attribution: {},
      originItemId: null,
      originSectionId: null,
      taskNodeId: null,
      sections: [
        { kind: 'report', replyForm: null, recipient: null, body: { text: 'first' } },
        { kind: 'report', replyForm: null, recipient: null, body: { text: 'second' } },
      ],
    });

    expect(written.sections.map((section) => section.position)).toEqual([0, 1]);

    await expect(
      database.sql`insert into sections (item_id, position, kind, body)
        values (${written.id}, 1, 'report', '{"text":"third"}'::jsonb)`,
    ).rejects.toThrow('sections_item_id_position_key');
  });

  it('creates the activity table, apart from items and sections', async () => {
    await runMigrations(database);

    const columns = await database.sql`select column_name, data_type, is_nullable
      from information_schema.columns
      where table_schema = 'public' and table_name = 'activity'
      order by column_name`;

    expect(columns.map((c) => [c['column_name'], c['data_type'], c['is_nullable']])).toEqual([
      ['id', 'uuid', 'NO'],
      ['section_id', 'uuid', 'YES'],
      ['sender', 'text', 'NO'],
      ['task_node_id', 'uuid', 'YES'],
      ['text', 'text', 'NO'],
      ['written_at', 'timestamp with time zone', 'NO'],
    ]);
  });

  it('gives an activity line a uuid v7 id and a time without being told either', async () => {
    await runMigrations(database);

    const [line] = await database.sql`insert into activity (sender, text)
      values ('session:test', 'a line') returning id::text as id, written_at is not null as timed`;

    expect(line?.['id']?.[14]).toBe('7');
    expect(line?.['timed']).toBe(true);
  });

  it('indexes activity by sender and then newest first', async () => {
    await runMigrations(database);

    const indexes = await database.sql`select indexdef from pg_indexes
      where schemaname = 'public' and tablename = 'activity' and indexdef like '%(sender, written_at DESC)%'`;

    expect(indexes).toHaveLength(1);
  });

  it('indexes activity by time and then id, newest first', async () => {
    await runMigrations(database);

    const indexes = await database.sql`select indexdef from pg_indexes
      where schemaname = 'public' and tablename = 'activity' and indexdef like '%(written_at DESC, id DESC)%'`;

    expect(indexes).toHaveLength(1);
  });

  it('keeps a line, with no section, when its section is deleted', async () => {
    await runMigrations(database);
    const written = await createItemRepository(database).write({
      summary: 'a request',
      sender: 'session:test',
      attribution: {},
      originItemId: null,
      originSectionId: null,
      taskNodeId: null,
      sections: [{ kind: 'request', replyForm: 'pickup', recipient: null, body: { text: 'tidy' } }],
    });
    const sectionId = written.sections[0]?.id ?? '';

    await database.sql`insert into activity (sender, text, section_id)
      values ('session:test', 'a kept line', ${sectionId})`;
    await database.sql`delete from sections where id = ${sectionId}`;

    const lines = await database.sql`select text, section_id from activity where text = 'a kept line'`;

    expect(lines.map((line) => [line['text'], line['section_id']])).toEqual([['a kept line', null]]);
  });

  it('refuses an activity line for a section that does not exist', async () => {
    await runMigrations(database);

    await expect(
      database.sql`insert into activity (sender, text, section_id)
        values ('session:test', 'a line', '019ff5f5-a041-7cae-b500-fd404389868b')`,
    ).rejects.toThrow('violates foreign key constraint');
  });

  it('leaves the database answering afterwards', async () => {
    expect(await database.probe()).toBe(true);
  });
});
