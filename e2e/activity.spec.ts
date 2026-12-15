import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createDatabase, type Database } from '../apps/server/src/db/client.ts';
import { emptyDatabase } from '../apps/server/src/db/empty.ts';
import { resolveTestDatabaseUrl } from './database.ts';

/**
 * The third region of the screen: activity, kept and shown newest first, with a
 * toast for what arrives while the screen is open.
 *
 * Lines are written through `POST /api/activity`, which is how an agent writes
 * one. The screen is never given a line any other way.
 */

const SESSION = 'session:worker';

type StoredLine = { id: string; writtenAt: string };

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

async function writeLine(request: APIRequestContext, body: Record<string, unknown>): Promise<StoredLine> {
  const response = await request.post('/api/activity', { data: { sender: SESSION, ...body } });

  expect(response.status()).toBe(201);

  return (await response.json()) as StoredLine;
}

test('lines already written are kept in the region, newest first, and do not toast', async ({
  page,
  request,
}) => {
  await writeLine(request, { text: 'read the old reader' });
  const newer = await writeLine(request, { text: 'moved the reader behind the interface' });

  await page.goto('/');

  const region = page.getByRole('region', { name: 'activity' });
  const lines = region.getByRole('listitem');

  await expect(lines).toHaveCount(2);
  await expect(lines).toContainText(['moved the reader behind the interface', 'read the old reader']);
  await expect(lines.first()).toContainText(SESSION);
  await expect(lines.first().locator('time')).toHaveAttribute('datetime', newer.writtenAt);

  // History is looked back at, not announced. The two lines being listed is the
  // positive control for the screen having loaded them at all.
  await page.waitForTimeout(1000);
  await expect(toastsOn(page)).toHaveCount(0);
});

test('a line written while the screen is open appears at the top and passes as a toast', async ({
  page,
  request,
}) => {
  await writeLine(request, { text: 'already there' });

  await page.goto('/');

  const region = page.getByRole('region', { name: 'activity' });
  const lines = region.getByRole('listitem');

  await expect(lines).toHaveCount(1);

  await writeLine(request, { text: 'the third reader is not about timing' });

  const toast = toastsOn(page).filter({ hasText: 'the third reader is not about timing' });

  await expect(toast).toBeVisible();
  await expect(toast).toContainText(SESSION);
  await expect(lines).toHaveCount(2);
  await expect(lines.first()).toContainText('the third reader is not about timing');
  await expect(lines.last()).toContainText('already there');

  // The toast passes; the line stays, because being able to look back at it is
  // most of the reason it is kept.
  await expect(toast).toBeHidden({ timeout: 15_000 });
  await expect(lines).toHaveCount(2);
});

test('each line written while the screen is open toasts once, however many arrive after it', async ({
  page,
  request,
}) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'activity' })).toContainText('Nothing has been written yet.');

  await writeLine(request, { text: 'line A arrives first' });

  const toastA = toastsOn(page).filter({ hasText: 'line A arrives first' });

  await expect(toastA).toHaveCount(1);

  await writeLine(request, { text: 'line B arrives second' });

  const toastB = toastsOn(page).filter({ hasText: 'line B arrives second' });

  await expect(toastB).toHaveCount(1);
  await expect(toastA).toHaveCount(1);

  // Give a wrongly repeated toast time to show up before calling it absent.
  await page.waitForTimeout(1500);
  await expect(toastA).toHaveCount(1);
  await expect(toastB).toHaveCount(1);
});

test('a line that advances a request links to its item, and selecting it opens the item', async ({
  page,
  request,
}) => {
  const written = await request.post('/api/items', {
    data: {
      summary: 'tidy the fixtures before the next run',
      sender: SESSION,
      sections: [{ kind: 'request', replyForm: 'pickup', body: { text: 'tidy the fixtures' } }],
    },
  });

  expect(written.status()).toBe(201);

  const item = (await written.json()) as { id: string; summary: string; sections: { id: string }[] };

  await writeLine(request, { text: 'taking the fixtures now', sectionId: item.sections[0]?.id });
  await writeLine(request, { text: 'a line about nothing in particular' });

  await page.goto('/');

  const region = page.getByRole('region', { name: 'activity' });
  const advancing = region.getByRole('listitem').filter({ hasText: 'taking the fixtures now' });
  const plain = region.getByRole('listitem').filter({ hasText: 'a line about nothing in particular' });

  await expect(plain).toBeVisible();
  await expect(plain.getByRole('button')).toHaveCount(0);

  await advancing.getByRole('button', { name: item.summary }).click();

  await expect(
    page.getByRole('region', { name: 'the selected item' }).getByRole('heading', { name: item.summary }),
  ).toBeVisible();
});

test('at most three toasts are on screen, the newest three, and each reads sender then text', async ({
  page,
  request,
}) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'activity' })).toContainText('Nothing has been written yet.');

  for (const n of [1, 2, 3, 4, 5]) await writeLine(request, { text: `quick line ${n}` });

  const toasts = toastsOn(page);

  await expect(toasts).toHaveCount(3);
  await expect(toasts).toContainText([
    `${SESSION} quick line 3`,
    `${SESSION} quick line 4`,
    `${SESSION} quick line 5`,
  ]);

  // Give a fourth toast time to show up before calling it absent.
  await page.waitForTimeout(1000);
  await expect(toasts).toHaveCount(3);
});

test('a live container is there before any toast, so the first one is announced', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'activity' })).toContainText('Nothing has been written yet.');

  await expect(page.locator('[aria-live="polite"]')).toHaveCount(1);
  await expect(toastsOn(page)).toHaveCount(0);
});

test('the live container is there while the first activity load is still pending', async ({ page }) => {
  const held = Promise.withResolvers<void>();

  await page.route('**/api/activity*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();

    await held.promise;

    return route.continue();
  });

  await page.goto('/');

  const region = page.getByRole('region', { name: 'activity' });

  // The region still showing nothing but its loading state is the positive
  // control for the load not having completed.
  await expect(region).not.toContainText('Nothing has been written yet.');
  await expect(region.getByRole('listitem')).toHaveCount(0);
  await page.waitForTimeout(500);

  // Read once, with no retrying: a retry would wait for the load to finish.
  expect(await page.locator('[aria-live="polite"]').count()).toBe(1);

  held.resolve();

  await expect(region).toContainText('Nothing has been written yet.');
  await expect(page.locator('[aria-live="polite"]')).toHaveCount(1);
});

test('a toast carries no live role of its own, so it is announced once by the container', async ({
  page,
  request,
}) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'activity' })).toContainText('Nothing has been written yet.');

  await writeLine(request, { text: 'announced once' });

  await expect(toastsOn(page).filter({ hasText: 'announced once' })).toHaveCount(1);
  await expect(
    page.locator('[role="status"], [role="alert"], [aria-live]:not([aria-live="polite"])'),
  ).toHaveCount(0);
  await expect(page.locator('[aria-live="polite"]')).toHaveCount(1);
  await expect(page.locator('[aria-live="polite"] [aria-live], [aria-live="polite"] [role]')).toHaveCount(0);
});

test('a toast for a very long line stays within 120px tall', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'activity' })).toContainText('Nothing has been written yet.');

  await writeLine(request, { text: 'x'.repeat(1000) });

  const toast = toastsOn(page).first();

  await expect(toast).toBeVisible();

  const box = await toast.boundingBox();

  expect(box).not.toBeNull();
  expect(box?.height ?? Infinity).toBeLessThanOrEqual(120);

  // The clamped text sits inside the toast's padding, not spilling past it.
  const spill = await toast.evaluate((element) => {
    // The deepest element holding the long text: the box the clamp acts on.
    const text =
      [...element.querySelectorAll('*')]
        .toReversed()
        .find((child) => (child.textContent ?? '').includes('xxxxxxxxxx')) ?? null;
    const style = (
      globalThis as unknown as { getComputedStyle: (e: unknown) => { paddingBottom: string } }
    ).getComputedStyle(element);
    const outer = element.getBoundingClientRect();
    const inner = (text ?? element).getBoundingClientRect();

    return {
      found: text !== null,
      bottom: inner.bottom,
      limit: outer.bottom - Number.parseFloat(style.paddingBottom),
    };
  });

  expect(spill.found).toBe(true);
  expect(spill.bottom).toBeLessThanOrEqual(spill.limit + 0.5);
});

test('a line whose item cannot be fetched still links to it, under a fallback name', async ({
  page,
  request,
}) => {
  const written = await request.post('/api/items', {
    data: {
      summary: 'fetched later than its line',
      sender: SESSION,
      sections: [{ kind: 'request', replyForm: 'pickup', body: { text: 'do it' } }],
    },
  });

  expect(written.status()).toBe(201);

  const item = (await written.json()) as { id: string; summary: string; sections: { id: string }[] };

  await writeLine(request, { text: 'working on it', sectionId: item.sections[0]?.id });

  // Every fetch of the item fails until the click is done, so the fallback name
  // is what is on screen, and the line is not waiting on a later success.
  let failing = true;
  const held = Promise.withResolvers<void>();
  const fetchedAndFailed = page.waitForResponse(
    (response) => response.url().endsWith(`/api/items/${item.id}`) && response.status() === 404,
  );

  await page.route(`**/api/items/${item.id}`, async (route) => {
    if (!failing) return route.continue();

    await held.promise;

    return route.fulfill({ status: 404, json: { error: 'no such item' } });
  });

  await page.goto('/');

  const line = page.getByRole('region', { name: 'activity' }).getByRole('listitem').filter({
    hasText: 'working on it',
  });

  // While the item fetch is pending, no fallback name is offered yet.
  await expect(line).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(line.getByRole('button', { name: 'the item' })).toHaveCount(0);

  held.resolve();
  await fetchedAndFailed;

  await expect(line.getByRole('button', { name: 'the item' })).toBeVisible();

  // Let the detail's own fetch through: only the row's link is under test.
  failing = false;
  await line.getByRole('button', { name: 'the item' }).click();

  await expect(
    page.getByRole('region', { name: 'the selected item' }).getByRole('heading', { name: item.summary }),
  ).toBeVisible();
});

function toastsOn(page: Page) {
  return page.locator('[aria-live="polite"] > *');
}
