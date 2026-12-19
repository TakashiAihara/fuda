import { expect, test, type APIRequestContext } from '@playwright/test';
import { createDatabase, type ServerDatabase } from '../apps/server/src/db/client.ts';
import { emptyDatabase } from '../apps/server/src/db/empty.ts';
import { PERSON_IDENTITY, resolveTestDatabaseUrl } from './database.ts';

/**
 * The search box on the list, driven the way a person drives it: type, wait
 * for the list to narrow, clear. Items go in through `POST /api/items`.
 */

const PERSON = PERSON_IDENTITY;
const SESSION = 'session:worker';

let database: ServerDatabase;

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

test('the Closed view lists every closed item, answered and report-only included, and search narrows among them', async ({
  page,
  request,
}) => {
  const answered = await request.post('/api/items', {
    data: {
      summary: 'answered kestrel',
      sender: SESSION,
      sections: [{ kind: 'question', replyForm: 'free_text', recipient: PERSON, body: { text: 'plain' } }],
    },
  });
  const answeredItem = (await answered.json()) as { id: string; sections: { id: string }[] };

  const replied = await request.post(`/api/sections/${answeredItem.sections[0]?.id}/reply`, {
    data: { reply: { text: 'ok' } },
  });

  expect(replied.status()).toBe(200);

  const reports = await request.post('/api/items', {
    data: {
      summary: 'reports only plover',
      sender: SESSION,
      sections: [{ kind: 'report', body: { text: 'nothing to answer' } }],
    },
  });
  const reportsItem = (await reports.json()) as { id: string };

  for (const id of [answeredItem.id, reportsItem.id]) {
    const closing = await request.post(`/api/items/${id}/close`, { data: { sender: SESSION } });

    expect(closing.status()).toBe(200);
  }

  const list = page.getByRole('region', { name: 'the list' });

  await page.goto('/');
  await list.getByLabel('Closed').check();

  await expect(list.getByRole('button', { name: 'answered kestrel' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'reports only plover' })).toBeVisible();

  await list.getByLabel('Search').fill('plover');

  await expect(list.getByRole('button', { name: 'reports only plover' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'answered kestrel' })).toHaveCount(0);
});

test('the search box is capped at 200 characters', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByRole('region', { name: 'the list' }).getByLabel('Search')).toHaveAttribute(
    'maxlength',
    '200',
  );
});

test('the empty state says no item matches while a term is set, not that nothing is waiting', async ({
  page,
}) => {
  const list = page.getByRole('region', { name: 'the list' });

  await page.goto('/');

  await expect(list.getByText('Nothing is waiting on you')).toBeVisible();

  await list.getByLabel('Search').fill('nothing-has-this');

  await expect(list.getByText('No items match')).toBeVisible();
  await expect(list.getByText('Nothing is waiting on you')).toHaveCount(0);
});

test('the Closed view is headed Closed items and its empty state says no item matches', async ({ page }) => {
  const list = page.getByRole('region', { name: 'the list' });

  await page.goto('/');
  await list.getByLabel('Closed').check();

  await expect(page.getByRole('heading', { name: 'Closed items' })).toBeVisible();
  await expect(list.getByText('No items match')).toBeVisible();
  await expect(list.getByText('Nothing is waiting on you')).toHaveCount(0);
});
