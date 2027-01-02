import { expect, test } from '@playwright/test';
import { type ChildProcess, spawn } from 'node:child_process';
import { resolveTestDatabaseUrl } from './database.ts';
import { resolveE2ePort } from './port.ts';

/**
 * The screen of a fuda that has a token. The server the other tests share has
 * none, so this starts its own beside it, once the bundle they are both served
 * from has been built.
 */

const TOKEN = 'browser-test-token-of-32-characters';
// The next one up, or down from the last there is.
const shared = resolveE2ePort(process.env);
const port = shared === 65535 ? shared - 1 : shared + 1;
const origin = `http://127.0.0.1:${port}`;

let server: ChildProcess;

const start = async (token: string) => {
  server = spawn('bun', ['apps/server/src/index.ts'], {
    env: {
      ...process.env,
      FUDA_DATABASE_URL: resolveTestDatabaseUrl(process.env),
      FUDA_PORT: String(port),
      FUDA_BASE_URL: origin,
      FUDA_TOKEN: token,
    },
    stdio: 'ignore',
  });
  await expect
    .poll(
      () =>
        fetch(`${origin}/health`).then(
          ({ ok }) => ok,
          () => false,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
};
const stop = () =>
  new Promise<void>((resolve) => {
    server.once('exit', () => resolve());
    // Asked nicely, it would wait for the stream of the page that is still open.
    server.kill('SIGKILL');
  });

test.beforeEach(() => start(TOKEN));
test.afterEach(stop);

test('asks for the token once, and then shows the screen', async ({ page }) => {
  await page.goto(`${origin}/?view=map`);
  const token = page.getByLabel('Token');
  await expect(token).toBeFocused();
  await page.screenshot({ path: 'test-results/sign-in.png' });

  await token.fill('not the token at all');
  await page.getByRole('button', { name: 'Open' }).click();
  await expect(page.getByRole('alert')).toHaveText('That is not the token.');

  await token.fill(TOKEN);
  await token.press('Enter');
  await expect(page.getByRole('region', { name: 'the mind map' })).toBeVisible();

  // The screen is there while it asks, so what it was answered is what counts.
  const asked = page.waitForResponse('**/api/me');
  await page.reload();
  expect((await asked).status()).toBe(200);
  await expect(page.getByRole('region', { name: 'the mind map' })).toBeVisible();
  expect(page.url()).not.toContain(TOKEN);
  expect(await page.evaluate('document.cookie')).toBe('');
});

test('asks again, where it was open, once the token is another', async ({ page }) => {
  await page.goto(origin);
  await page.getByLabel('Token').fill(TOKEN);
  await page.getByRole('button', { name: 'Open' }).click();
  await expect(page.getByRole('region', { name: 'the list' })).toBeVisible();

  await stop();
  await start(`${TOKEN}-2`);

  // Nothing is clicked: the event stream is what comes back and is refused.
  await expect(page.getByLabel('Token')).toBeVisible({ timeout: 20_000 });
  await page.getByLabel('Token').fill(`${TOKEN}-2`);
  await page.getByRole('button', { name: 'Open' }).click();
  await expect(page.getByRole('region', { name: 'the list' })).toBeVisible();
});
