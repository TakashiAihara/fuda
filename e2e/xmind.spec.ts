import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { createDatabase, type Database } from '../apps/server/src/db/client.ts';
import { emptyDatabase } from '../apps/server/src/db/empty.ts';
import { zipFile } from '../packages/core/src/test-support/zip-file.ts';
import { resolveTestDatabaseUrl } from './database.ts';

/**
 * An XMind file brought in through the browser, which is what unpacks and reads
 * it, and the branch it became saved as markdown.
 */

const sheet = (title: string, rootTopic: unknown) => ({ class: 'sheet', title, rootTopic });
const file = (name: string, content: string) => ({
  name,
  mimeType: 'application/octet-stream',
  buffer: Buffer.from(zipFile({ 'content.json': content })),
});
const MAP = file(
  'map.xmind',
  JSON.stringify([
    sheet('Plans', { title: 'plans' }),
    sheet('Ideas', {
      title: 'the ideas',
      labels: ['x'],
      children: {
        attached: [{ title: 'first', markers: [{ markerId: 'priority-1' }] }, { title: 'second' }],
      },
    }),
  ]),
);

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

test('a sheet of an XMind file goes under the selected node, and comes out as markdown', async ({
  page,
  request,
}) => {
  const made = await request.post('/api/nodes', { data: { text: 'home' } });
  expect(made.ok()).toBe(true);
  const home = (await made.json()) as { id: string };
  // Folded, so that what comes in would be out of sight.
  await request.post('/api/nodes', { data: { text: 'hidden', parentId: home.id } });
  await request.patch(`/api/nodes/${home.id}`, { data: { collapsed: true } });

  await page.goto('/?view=map');
  const pill = (text: string) =>
    page.locator('.map .node').filter({ has: page.getByText(text, { exact: true }) });
  await pill('home').click();
  await page.getByRole('button', { name: 'Import' }).click();

  const dialog = page.getByRole('dialog', { name: 'import from XMind' });
  await expect(dialog).toContainText('It goes under home');
  const bring = dialog.getByRole('button', { name: 'Import' });
  await expect(bring).toBeDisabled();

  await dialog.getByLabel('the XMind file').setInputFiles(file('broken.xmind', '[{"rootTopic":{}}]'));
  await expect(dialog.getByRole('alert')).toContainText('has no title');
  await expect(dialog).not.toContainText('0 nodes');
  await expect(bring).toBeDisabled();

  await dialog.getByLabel('the XMind file').setInputFiles(MAP);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog).toContainText('1 nodes');
  await dialog.getByLabel('sheet').selectOption('Ideas');
  await expect(dialog).toContainText('3 nodes. What does not come over: 1 labels.');
  await bring.click();

  await expect(dialog).toBeHidden();
  await expect(pill('second')).toBeVisible();

  // What came in is selected, so the export is of that.
  const saved = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export' }).click();
  const download = await saved;
  expect(download.suggestedFilename()).toBe('fuda.md');
  expect(await readFile(await download.path(), 'utf8')).toBe('- the ideas\n  - first\n  - second\n');
});
