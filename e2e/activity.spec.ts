import { expect, test, type APIRequestContext, type ElementHandle, type Page } from '@playwright/test';
import { createDatabase, type ServerDatabase } from '../apps/server/src/db/client.ts';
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

  try {
    await page.goto('/');

    const region = page.getByRole('region', { name: 'activity' });

    // The loading text is the positive control for the load being pending: an
    // errored or not yet rendered region would not say it.
    await expect(region).toContainText('asking fuda…');
    await expect(region).not.toContainText('Nothing has been written yet.');
    await expect(region.getByRole('listitem')).toHaveCount(0);
    await page.waitForTimeout(500);

    // Read once, with no retrying: a retry would wait for the load to finish.
    expect(await page.locator('[aria-live="polite"]').count()).toBe(1);
  } finally {
    held.resolve();
  }

  await expect(page.getByRole('region', { name: 'activity' })).toContainText('Nothing has been written yet.');
  await expect(page.locator('[aria-live="polite"]')).toHaveCount(1);
});

test('the live container is the same element before and after the first activity load answers', async ({
  page,
}) => {
  const held = Promise.withResolvers<void>();

  await page.route('**/api/activity*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();

    await held.promise;

    return route.continue();
  });

  let before: ElementHandle | null = null;

  try {
    await page.goto('/');
    await expect(page.getByRole('region', { name: 'activity' })).toContainText('asking fuda…');

    before = await page.locator('[aria-live="polite"]').elementHandle();
    expect(before).not.toBeNull();
    expect(await before?.evaluate((element) => element.isConnected)).toBe(true);
  } finally {
    held.resolve();
  }

  await expect(page.getByRole('region', { name: 'activity' })).toContainText('Nothing has been written yet.');

  // A remount would leave the handle taken before the load on a detached node.
  expect(await before?.evaluate((element) => element.isConnected)).toBe(true);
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

/**
 * The clamp on `.toast-text` in styles.css (`-webkit-line-clamp`): a toast
 * shows this many lines of a long line and no more.
 */
const TOAST_LINE_CLAMP = 4;

/** What a toast adds around its text: padding and border, top and bottom. */
const TOAST_CHROME_MAX_PX = 40;

test('a toast for a very long line is cut at the clamp and its text does not spill', async ({
  page,
  request,
}) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'activity' })).toContainText('Nothing has been written yet.');

  await writeLine(request, { text: 'x'.repeat(1000) });

  const toast = toastsOn(page).first();

  await expect(toast).toBeVisible();

  const measured = await toast.evaluate((element, clamp) => {
    type Style = { overflow: string; lineHeight: string; fontSize: string };
    type Box = { clientHeight: number; scrollHeight: number };
    const view = globalThis as unknown as { getComputedStyle: (e: unknown) => Style };
    // The deepest element holding the long text: the box the clamp acts on.
    const text =
      [...element.querySelectorAll('*')]
        .toReversed()
        .find((child) => (child.textContent ?? '').includes('xxxxxxxxxx')) ?? null;

    if (text === null) return null;

    const style = view.getComputedStyle(text);
    const box = text as unknown as Box;
    const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2;
    const toastBox = element.getBoundingClientRect();
    const textBox = text.getBoundingClientRect();

    return {
      overflow: style.overflow,
      cut: box.scrollHeight > box.clientHeight,
      textHeight: textBox.height,
      allowed: lineHeight * clamp,
      chrome: toastBox.height - textBox.height,
    };
  }, TOAST_LINE_CLAMP);

  expect(measured).not.toBeNull();

  // Clipping is what stops the clamped-off lines painting past the box.
  expect(measured?.overflow).toBe('hidden');
  // The text really is longer than what is shown, so the clamp is acting.
  expect(measured?.cut).toBe(true);
  expect(measured?.textHeight ?? Infinity).toBeLessThanOrEqual((measured?.allowed ?? 0) + 1);
  // The toast is the clamped text and its own padding, nothing taller.
  expect(measured?.chrome ?? Infinity).toBeLessThanOrEqual(TOAST_CHROME_MAX_PX);
});

for (const [how, answer] of [
  ['never answers', 'hold'],
  ['fails', 'fail'],
] as const) {
  test(`a line links to its item under the item's summary while the item fetch ${how}`, async ({
    page,
    request,
  }) => {
    const items = await raiseRequests(request, [
      'first item to advance',
      'second item to advance',
      'third item to advance',
    ]);
    const held = Promise.withResolvers<void>();

    await page.route(/\/api\/items\/[^/?]+$/, async (route) => {
      if (answer === 'hold') await held.promise;

      return route.fulfill({ status: 500, json: { error: 'no' } });
    });

    try {
      await page.goto('/');

      const region = page.getByRole('region', { name: 'activity' });

      // Present at once, from the line itself, and still there a while later:
      // not waiting on a fetch and not blinking with its refetches.
      for (const item of items) {
        await expect(region.getByRole('button', { name: item.summary })).toBeVisible();
      }

      await page.waitForTimeout(1500);

      for (const item of items) {
        await expect(region.getByRole('button', { name: item.summary })).toHaveCount(1);
      }

      await expect(region.getByRole('button', { name: 'the item' })).toHaveCount(0);
    } finally {
      held.resolve();
    }
  });
}

test('rendering the lines of several items makes no request for any of the items', async ({
  page,
  request,
}) => {
  const items = await raiseRequests(request, ['alpha to advance', 'beta to advance', 'gamma to advance']);
  const asked: string[] = [];

  page.on('request', (made) => {
    const { pathname } = new URL(made.url());

    if (/^\/api\/items\/[^/]+$/.test(pathname)) asked.push(pathname);
  });

  await page.goto('/');

  const region = page.getByRole('region', { name: 'activity' });

  // Every line rendered, each with its link: the positive control for the
  // region having done all it does with them.
  for (const item of items) {
    await expect(region.getByRole('button', { name: item.summary })).toBeVisible();
  }

  await page.waitForTimeout(1000);

  expect(asked).toEqual([]);
});

/** One pickup request per summary, each with a line written against it. */
async function raiseRequests(request: APIRequestContext, summaries: string[]) {
  const items: { id: string; summary: string }[] = [];

  for (const summary of summaries) {
    const written = await request.post('/api/items', {
      data: {
        summary,
        sender: SESSION,
        sections: [{ kind: 'request', replyForm: 'pickup', body: { text: 'do it' } }],
      },
    });

    expect(written.status()).toBe(201);

    const item = (await written.json()) as { id: string; sections: { id: string }[] };

    await writeLine(request, { text: `on ${summary}`, sectionId: item.sections[0]?.id });
    items.push({ id: item.id, summary });
  }

  return items;
}

function toastsOn(page: Page) {
  return page.locator('[aria-live="polite"] > *');
}
