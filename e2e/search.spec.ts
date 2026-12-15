import { expect, test, type APIRequestContext } from '@playwright/test';
import { createDatabase, type Database } from '../apps/server/src/db/client.ts';
import { emptyDatabase } from '../apps/server/src/db/empty.ts';
import { PERSON_IDENTITY, resolveTestDatabaseUrl } from './database.ts';

/**
 * The search box on the list, driven the way a person drives it: type, wait
 * for the list to narrow, clear. Items go in through `POST /api/items`.
 */

const PERSON = PERSON_IDENTITY;
const SESSION = 'session:worker';

let database: Database;

test.beforeAll(() => {
  database = createDatabase(resolveTestDatabaseUrl(process.env));
});

test.afterAll(async () => {
  await database.close();
});

test.beforeEach(async () => {
  await emptyDatabase(database);
});

async function writeItem(request: APIRequestContext, summary: string, text: string): Promise<string> {
  const response = await request.post('/api/items', {
    data: {
      summary,
      sender: SESSION,
      sections: [{ kind: 'question', replyForm: 'free_text', recipient: PERSON, body: { text } }],
    },
  });

  expect(response.status()).toBe(201);

  return ((await response.json()) as { id: string }).id;
}

test('typing a term narrows the list, closed ones are searched with the closed view, clearing brings the list back', async ({
  page,
  request,
}) => {
  await writeItem(request, 'rename the reader', 'about the okapi');
  await writeItem(request, 'okapi in the summary', 'plain');
  await writeItem(request, 'unrelated', 'plain');
  const retired = await writeItem(request, 'retired okapi', 'plain');

  const closing = await request.post(`/api/items/${retired}/close`, { data: { sender: SESSION } });

  expect(closing.status()).toBe(200);

  const list = page.getByRole('region', { name: 'the list' });
  const box = list.getByLabel('Search');

  await page.goto('/');

  await expect(list.getByRole('button', { name: 'unrelated' })).toBeVisible();
  await expect(box).toHaveAttribute('type', 'search');

  await box.fill('OKAPI');

  await expect(list.getByRole('button', { name: 'rename the reader' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'okapi in the summary' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'unrelated' })).toHaveCount(0);
  await expect(list.getByRole('button', { name: 'retired okapi' })).toHaveCount(0);

  await list.getByLabel('Closed').check();

  await expect(list.getByRole('button', { name: 'retired okapi' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'okapi in the summary' })).toHaveCount(0);

  await list.getByLabel('Closed').uncheck();
  await box.fill('');

  await expect(list.getByRole('button', { name: 'unrelated' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'rename the reader' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'retired okapi' })).toHaveCount(0);
});
