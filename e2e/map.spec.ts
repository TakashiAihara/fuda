import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { createDatabase, type Database } from '../apps/server/src/db/client.ts';
import { emptyDatabase } from '../apps/server/src/db/empty.ts';
import { PERSON_IDENTITY, resolveTestDatabaseUrl } from './database.ts';

/**
 * The mind map and the tasks, driven the way a person drives them: with the
 * keys and the mouse, and then by asking the server what it holds.
 *
 * What an agent does goes through the API with its own sender, which is how an
 * agent does it.
 */

const SESSION = 'session:worker';

type NodeRow = {
  id: string;
  parentId: string | null;
  text: string;
  role: string | null;
  markers: string[];
  collapsed: boolean;
  taskState: string | null;
  heldBy: string | null;
  finishedBy: string | null;
};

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

async function posted<T = NodeRow>(request: APIRequestContext, path: string, data: unknown): Promise<T> {
  const response = await request.post(`/api${path}`, { data });

  expect(response.ok(), await response.text()).toBe(true);

  return (await response.json()) as T;
}

const add = (request: APIRequestContext, text: string, over: Record<string, unknown> = {}) =>
  posted(request, '/nodes', { text, ...over });

async function nodes(request: APIRequestContext): Promise<NodeRow[]> {
  return ((await (await request.get('/api/nodes')).json()) as { nodes: NodeRow[] }).nodes;
}

/** The whole tree as nested text, in order: what moving and adding is about. */
async function outline(request: APIRequestContext): Promise<string[]> {
  const all = await nodes(request);
  const under = (parentId: string | null, depth: number): string[] =>
    all
      .filter((node) => node.parentId === parentId)
      .flatMap((node) => [`${'  '.repeat(depth)}${node.text}`, ...under(node.id, depth + 1)]);

  return under(null, 0);
}

const byText = async (request: APIRequestContext, text: string): Promise<NodeRow> => {
  const found = (await nodes(request)).find((node) => node.text === text);

  expect(found, `no node called ${text}`).toBeDefined();

  return found as NodeRow;
};

const mapOf = (page: Page) => page.getByRole('tree', { name: 'mind map' });
/** The node itself, without what is under it. */
const pill = (page: Page, text: string) =>
  page.locator('.map .node').filter({ has: page.getByText(text, { exact: true }) });
const editor = (page: Page) => page.getByRole('textbox', { name: "the node's text" });
const pane = (page: Page) => page.getByRole('region', { name: 'the selected item' });

const openMap = async (page: Page, query = '') => {
  await page.goto(`/?view=map${query}`);
  await expect(mapOf(page)).toBeVisible();
};

/** Writes a line where the last key opened one. */
const writeLine = async (page: Page, text: string) => {
  await expect(editor(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await expect(editor(page)).toHaveCount(0);
};

test('a tree is grown with the keys alone, each one going on from the node the last one added', async ({
  page,
  request,
}) => {
  await openMap(page);
  await mapOf(page).focus();

  await page.keyboard.press('Tab');
  await writeLine(page, 'fuda');
  await page.keyboard.press('Tab');
  await writeLine(page, 'the map');
  await page.keyboard.press('Enter');
  await writeLine(page, 'the tasks');
  await page.keyboard.press('Shift+Enter');
  await writeLine(page, 'the list');
  await page.keyboard.press('F2');
  await expect(editor(page)).toHaveValue('the list');
  await writeLine(page, 'the first list');

  await expect.poll(() => outline(request)).toEqual(['fuda', '  the map', '  the first list', '  the tasks']);
  await expect(page.locator('.node.selected')).toHaveText('the first list');
});

test('Escape gives a line up, and clicking elsewhere keeps it', async ({ page, request }) => {
  await add(request, 'one');
  await add(request, 'two');
  await openMap(page);

  await pill(page, 'one').click();
  await page.keyboard.press('Tab');
  await editor(page).fill('given up');
  await page.keyboard.press('Escape');
  await expect(editor(page)).toHaveCount(0);

  await pill(page, 'one').dblclick();
  await editor(page).fill('one, kept');
  await pill(page, 'two').click();

  await expect(pill(page, 'one, kept')).toBeVisible();
  await expect.poll(() => outline(request)).toEqual(['one, kept', 'two']);
  await expect(page.locator('.node.selected')).toHaveText('two');
});

test('the arrows walk the tree, Alt with them moves the node, and dragging puts it under another', async ({
  page,
  request,
}) => {
  const top = await add(request, 'top');
  await add(request, 'a', { parentId: top.id });
  await add(request, 'b', { parentId: top.id });
  await add(request, 'c', { parentId: top.id });
  await openMap(page);

  await pill(page, 'top').click();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.node.selected')).toHaveText('a');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.node.selected')).toHaveText('c');

  // Two at once: the second is about where the first one left it.
  await page.keyboard.press('Alt+ArrowUp');
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => outline(request)).toEqual(['top', '  c', '  a', '  b']);

  await pill(page, 'b').dragTo(pill(page, 'c'));
  await expect.poll(() => outline(request)).toEqual(['top', '  c', '    b', '  a']);
  await expect(page.locator('.node.selected')).toHaveText('b');
});

test('markers go on with their keys, one priority at a time, however quickly they are pressed', async ({
  page,
  request,
}) => {
  await add(request, 'an idea');
  await openMap(page);
  await pill(page, 'an idea').click();

  await page.keyboard.press('1');
  await page.keyboard.press('3');
  await page.keyboard.press('f');
  await page.keyboard.press('d');
  await page.keyboard.press('d');

  await expect
    .poll(async () => (await byText(request, 'an idea')).markers.toSorted())
    .toEqual(['done', 'flag', 'priority-3']);
  await expect(pill(page, 'an idea').getByRole('img', { name: 'priority 3' })).toBeVisible();
});

test('d pressed twice takes a task and finishes it, the second seeing the first', async ({
  page,
  request,
}) => {
  await add(request, 'a task', { role: 'task' });
  await openMap(page);
  await pill(page, 'a task').click();

  await page.keyboard.press('d');
  await page.keyboard.press('d');
  await expect(pill(page, 'a task').getByRole('img', { name: 'task, done' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.keyboard.press('d');
  await expect.poll(async () => (await byText(request, 'a task')).taskState).toBe('not_started');
});

test('a branch is folded for good, while levels and drilling down only change the view', async ({
  page,
  request,
}) => {
  const project = await add(request, 'a project', { role: 'project' });
  const part = await add(request, 'a part', { parentId: project.id });
  await add(request, 'a detail', { parentId: part.id });
  await add(request, 'something else');
  await openMap(page);

  await pill(page, 'a part').click();
  await page.keyboard.press('-');
  await expect(pill(page, 'a detail')).toHaveCount(0);
  await expect.poll(async () => (await byText(request, 'a part')).collapsed).toBe(true);
  await page.reload();
  await expect(pill(page, 'a part')).toBeVisible();
  await expect(pill(page, 'a detail')).toHaveCount(0);
  await page.getByRole('button', { name: 'unfold a part' }).click();
  await expect(pill(page, 'a detail')).toBeVisible();

  await page.keyboard.press('Alt+1');
  await expect(pill(page, 'a part')).toHaveCount(0);
  await page.keyboard.press('Alt+0');
  await expect(pill(page, 'a detail')).toBeVisible();

  await pill(page, 'a project').click();
  await page.keyboard.press('F6');
  await expect(pill(page, 'something else')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`under=${project.id}`));
  await page.keyboard.press('Shift+F6');
  await expect(pill(page, 'something else')).toBeVisible();

  expect((await nodes(request)).some((node) => node.collapsed)).toBe(false);
});

test('a branch folded before its last child was deleted shows the next one', async ({ page, request }) => {
  const part = await add(request, 'a part');
  const detail = await add(request, 'a detail', { parentId: part.id });
  expect((await request.patch(`/api/nodes/${part.id}`, { data: { collapsed: true } })).ok()).toBe(true);
  expect((await request.delete(`/api/nodes/${detail.id}`)).ok()).toBe(true);
  await openMap(page);

  await pill(page, 'a part').click();
  await page.keyboard.press('Tab');
  await writeLine(page, 'another detail');

  await expect(pill(page, 'another detail')).toBeVisible();
});

test('the map is alone until a node is opened, and Escape gives the keys back to the page', async ({
  page,
  request,
}) => {
  await add(request, 'one', { note: 'the **first** note' });
  await add(request, 'two');
  await openMap(page);

  await expect(pane(page)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'activity' })).toHaveCount(0);

  await pill(page, 'one').click();
  await expect(pane(page)).toHaveCount(0);
  await page.keyboard.press('F4');
  await expect(pane(page).getByRole('textbox', { name: 'text' })).toHaveValue('one');
  await expect(pane(page).locator('strong')).toHaveText('first');

  // What is open is what is selected.
  await pill(page, 'two').click();
  await expect(pane(page).getByRole('textbox', { name: 'text' })).toHaveValue('two');
  await pane(page).getByRole('button', { name: 'close', exact: true }).click();
  await expect(pane(page)).toHaveCount(0);

  // The top has nothing to open, so going there closes what was.
  await pill(page, 'one').click();
  await page.keyboard.press('F4');
  await expect(pane(page)).toBeVisible();
  await pill(page, 'Everything').click();
  await expect(pane(page)).toHaveCount(0);

  await mapOf(page).focus();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Mind map' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Tasks', exact: true })).toBeFocused();
  expect(await outline(request)).toEqual(['one', 'two']);
});

test('nodes are made tasks one by one or a branch at a time', async ({ page, request }) => {
  const project = await add(request, 'a project', { role: 'project' });
  const part = await add(request, 'a part', { parentId: project.id });
  await add(request, 'left', { parentId: part.id });
  await add(request, 'right', { parentId: part.id });
  await openMap(page);

  await pill(page, 'a part').click();
  await page.getByRole('button', { name: 'Its leaves as tasks' }).click();
  await expect(pill(page, 'left').getByRole('img', { name: 'task, not started' })).toBeVisible();
  await expect(pill(page, 'right').getByRole('img', { name: 'task, not started' })).toBeVisible();

  await pill(page, 'left').click();
  await page.getByRole('button', { name: 'Task', exact: true }).click();
  await expect(pill(page, 'left').getByRole('img', { name: 'task, not started' })).toHaveCount(0);

  const roles = Object.fromEntries((await nodes(request)).map((node) => [node.text, node.role]));
  expect(roles).toEqual({ 'a project': 'project', 'a part': null, left: null, right: 'task' });
});

test('work that was started is not deleted, and the map says which', async ({ page, request }) => {
  const project = await add(request, 'a project', { role: 'project' });
  const task = await add(request, 'started work', { parentId: project.id, role: 'task' });
  await posted(request, `/tasks/${task.id}/take`, {});
  await posted(request, `/tasks/${task.id}/release`, {});
  await add(request, 'a passing thought');
  await openMap(page);
  page.on('dialog', (dialog) => void dialog.accept());

  await pill(page, 'a project').click();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('alert')).toContainText('“started work”');

  await pill(page, 'a passing thought').click();
  await page.keyboard.press('Delete');
  await expect.poll(() => outline(request)).toEqual(['a project', '  started work']);
});

test('the tasks are all shown when the node they were narrowed to is gone', async ({ page, request }) => {
  const project = await add(request, 'a project', { role: 'project' });
  await add(request, 'a task', { role: 'task' });
  await page.goto(`/?view=tasks&under=${project.id}`);
  const list = page.getByRole('region', { name: 'the tasks' });
  await expect(list).toContainText('No task is open.');

  expect((await request.delete(`/api/nodes/${project.id}`)).ok()).toBe(true);

  await expect(list.getByRole('group', { name: 'Not started' })).toContainText('a task');
  await expect(list.getByLabel('Under')).toHaveValue('');
});

test('what an agent does to a task shows as it happens, and the person finishes it', async ({
  page,
  request,
}) => {
  const project = await posted(request, '/nodes', { sender: SESSION, role: 'project', text: 'the screen' });
  const task = await posted(request, '/nodes', {
    sender: SESSION,
    role: 'task',
    parentId: project.id,
    text: 'draw the tree',
    priority: 2,
  });
  await page.goto('/?view=tasks');
  const list = page.getByRole('region', { name: 'the tasks' });
  await expect(list.getByRole('group', { name: 'Not started' })).toContainText('draw the tree');

  await posted(request, `/tasks/${task.id}/take`, { sender: SESSION });
  await posted(request, '/items', {
    sender: SESSION,
    summary: 'drew one node',
    taskNodeId: task.id,
    sections: [{ kind: 'notice', body: { text: 'draw the rest of them', next: true } }],
  });
  const row = list.getByRole('group', { name: 'In progress' }).getByRole('button');
  await expect(row).toContainText('Next: draw the rest of them');
  await expect(row).toContainText('the screen');

  await row.click();
  await expect(pane(page)).toContainText(`held by ${SESSION}`);
  await expect(page.getByRole('region', { name: 'activity' })).toContainText('took: draw the tree');

  // Into what was written on it, and back.
  await pane(page)
    .getByRole('button', { name: /drew one node/ })
    .click();
  await expect(pane(page).getByRole('heading', { name: 'drew one node' })).toBeVisible();
  await pane(page).getByRole('button', { name: '← draw the tree' }).click();

  await pane(page).getByRole('button', { name: 'Finish' }).click();
  await expect(pane(page)).toContainText('finished by you');
  await expect(list).toContainText('No task is open.');
  await list.getByRole('checkbox', { name: 'Done' }).check();
  await expect(list.getByRole('group', { name: 'Done' })).toContainText('draw the tree');
  expect(await byText(request, 'draw the tree')).toMatchObject({
    taskState: 'done',
    heldBy: null,
    finishedBy: PERSON_IDENTITY,
  });
});

test('a node is changed where it is open, and keeps what could not be saved', async ({ page, request }) => {
  const task = await add(request, 'a task', { role: 'task' });
  await openMap(page, `&node=${task.id}`);
  const open = pane(page);

  await open.getByLabel('due').fill('2027-01-08');
  await open.getByLabel('due').press('Enter');
  await expect(pill(page, 'a task')).toContainText('01-08');

  await open.getByLabel('add a link').fill('https://example.com/spec');
  await open.getByLabel('add a link').press('Enter');
  await expect(open.getByRole('link', { name: 'https://example.com/spec' })).toBeVisible();

  await open.getByLabel('add a link').fill('javascript:alert(1)');
  await open.getByLabel('add a link').press('Enter');
  await expect(open.getByRole('alert')).toBeVisible();
  await expect(open.getByLabel('add a link')).toHaveValue('javascript:alert(1)');

  await open.getByRole('button', { name: 'write a note' }).click();
  await open.getByRole('textbox', { name: 'the note' }).fill('why it matters');
  await open.getByRole('button', { name: 'Save the note' }).click();
  await expect(open.locator('.body')).toHaveText('why it matters');
});

test('a task is made to repeat where it is open, and finishing it makes the next round', async ({
  page,
  request,
}) => {
  const task = await add(request, 'water the plants', { role: 'task', dueOn: '2099-01-31' });
  await openMap(page, `&node=${task.id}`);
  const open = pane(page);

  await open.getByLabel('repeats').selectOption('on days of the week');
  // The 31st of January 2099 is a Saturday, and the only day it repeats on cannot be taken away.
  await expect(open.getByRole('button', { name: 'Sat' })).toHaveAttribute('aria-pressed', 'true');
  await expect(open.getByRole('button', { name: 'Sat' })).toBeDisabled();

  await open.getByLabel('repeats').selectOption('every so many months');
  await expect(open.getByRole('spinbutton', { name: 'on day' })).toHaveValue('31');
  await open.getByRole('spinbutton', { name: 'how many months' }).fill('2');
  await open.getByRole('spinbutton', { name: 'how many months' }).press('Enter');
  await expect(mapOf(page).getByRole('img', { name: 'repeats every 2 months on day 31' })).toBeVisible();

  await open.getByRole('button', { name: 'Finish' }).click();
  await open.getByRole('button', { name: 'its next round' }).click();
  await expect(open.getByLabel('due')).toHaveValue('2099-03-31');
  await expect(open.getByText('not started')).toBeVisible();
  expect(await outline(request)).toEqual(['water the plants', 'water the plants']);
});

test('the person writes to an agent from a node, and its reply comes back there', async ({
  page,
  request,
}) => {
  await posted(request, '/activity', { sender: SESSION, text: 'here' });
  const node = await add(request, 'a plan');
  await openMap(page, `&node=${node.id}`);
  const messages = pane(page).getByRole('group', { name: 'messages' });

  await messages.getByRole('textbox', { name: 'a message' }).fill('is this still true?');
  // Nobody in particular is likely here, so who it goes to has to be chosen.
  await expect(messages.getByRole('button', { name: 'Send' })).toBeDisabled();
  await messages.getByRole('combobox', { name: 'to' }).selectOption(SESSION);
  await messages.getByRole('button', { name: 'Send' }).click();

  await expect(messages.getByRole('list', { name: 'messages' })).toContainText('waiting for a reply');
  await expect(messages.getByRole('textbox', { name: 'a message' })).toHaveValue('');

  const pulled = await posted<{ messages: { sectionId: string; text: string }[] }>(request, '/pickup', {
    sender: SESSION,
  });
  expect(pulled.messages.map(({ text }) => text)).toEqual(['is this still true?']);
  await posted(request, `/sections/${pulled.messages[0]?.sectionId}/reply`, {
    sender: SESSION,
    reply: { text: 'yes, since Monday' },
  });

  await expect(messages).toContainText('yes, since Monday');
  await expect(messages).not.toContainText('waiting for a reply');
});

test('a message that waits is taken back', async ({ page, request }) => {
  await posted(request, '/activity', { sender: SESSION, text: 'here' });
  const node = await add(request, 'a plan');
  await posted(request, '/messages', { nodeId: node.id, recipient: SESSION, text: 'never mind' });
  await openMap(page, `&node=${node.id}`);
  const messages = pane(page).getByRole('group', { name: 'messages' });

  await messages.getByRole('button', { name: 'Take it back' }).click();

  await expect(messages).toContainText('taken back');
  const { messages: waiting } = await posted<{ messages: unknown[] }>(request, '/pickup', {
    sender: SESSION,
  });
  expect(waiting).toEqual([]);
});

test('a second link waits for the first to be saved', async ({ page, request }) => {
  const node = await add(request, 'has links');
  const held = Promise.withResolvers<void>();
  await page.route(`**/api/nodes/${node.id}`, async (route) => {
    if (route.request().method() === 'PATCH') await held.promise;
    return route.continue();
  });
  await openMap(page, `&node=${node.id}`);
  const link = pane(page).getByLabel('add a link');

  try {
    await link.fill('https://example.com/one');
    await link.press('Enter');
    await expect(link).toBeDisabled();
  } finally {
    held.resolve();
  }
  // Filling waits until the field takes something again.
  await link.fill('https://example.com/two');
  await link.press('Enter');

  await expect(pane(page).getByRole('link', { name: 'https://example.com/two' })).toBeVisible();
  await expect(pane(page).getByRole('link', { name: 'https://example.com/one' })).toBeVisible();
});

test('what is typed while a field is being saved is not lost', async ({ page, request }) => {
  const node = await add(request, 'first');
  const held = Promise.withResolvers<void>();
  await page.route(`**/api/nodes/${node.id}`, async (route) => {
    if (route.request().method() === 'PATCH') await held.promise;
    return route.continue();
  });
  await openMap(page, `&node=${node.id}`);
  const text = pane(page).getByLabel('text', { exact: true });

  try {
    await text.fill('second');
    await text.press('Enter');
    await text.fill('second and more');
  } finally {
    held.resolve();
  }
  await expect(pill(page, 'second')).toBeVisible();
  await expect(text).toHaveValue('second and more');
  await text.press('Enter');

  await expect(pill(page, 'second and more')).toBeVisible();
});

/** Where something is on the page. It has to be there. */
const boxOf = async (locator: Locator) => {
  const box = await locator.boundingBox();

  expect(box, 'it is not drawn').not.toBeNull();

  return box as { x: number; y: number; width: number; height: number };
};

const suggest = (request: APIRequestContext, change: Record<string, unknown>, sender = SESSION) =>
  posted<{ id: string }>(request, '/suggestions', { ...change, sender });
const outcomes = async (request: APIRequestContext) =>
  ((await (await request.get('/api/suggestions')).json()) as { suggestions: { state: string }[] }).suggestions
    .map(({ state }) => state)
    .toReversed();
const cards = (page: Page) => page.getByRole('list', { name: 'suggestions' }).getByRole('listitem');

test('what an agent suggests shows on the map as it arrives, and is adopted, rewritten or rejected', async ({
  page,
  request,
}) => {
  const project = await add(request, 'fuda', { role: 'project' });
  const loose = await add(request, 'a loose thought');
  await openMap(page);
  await expect(page.getByText('suggestion')).toHaveCount(0);

  await suggest(request, {
    kind: 'add',
    nodeId: project.id,
    text: 'a calendar',
    note: 'asked for **twice**',
  });
  await suggest(request, { kind: 'move', nodeId: loose.id, otherNodeId: project.id });
  await suggest(request, { kind: 'delete', nodeId: loose.id });
  await expect(cards(page)).toHaveCount(3);
  await expect(page.locator('.node.ghost')).toHaveText('a calendar');
  await expect(page.getByRole('treeitem', { name: 'a loose thought, a change is suggested' })).toBeVisible();

  // From its place on the map to where it is decided.
  await page.locator('.node.ghost').click();
  await expect(cards(page).first()).toBeFocused();
  await expect(cards(page).first()).toContainText('Add a calendar under fuda');
  await expect(cards(page).first()).toContainText('asked for twice');

  await cards(page).first().getByRole('button', { name: 'Rewrite' }).click();
  await page.getByRole('textbox', { name: 'text' }).fill('a week, by day');
  await page.getByRole('textbox', { name: 'note' }).fill('');
  await page.getByRole('button', { name: 'Adopt this' }).click();
  await expect(page.locator('.node.selected')).toHaveText('a week, by day');
  await expect(page.locator('.node.ghost')).toHaveCount(0);

  await cards(page).filter({ hasText: 'Move' }).getByRole('button', { name: 'Adopt' }).click();
  await expect(cards(page)).toHaveCount(1);
  await cards(page).getByRole('button', { name: 'Reject' }).click();
  await expect(cards(page)).toHaveCount(0);
  await expect(mapOf(page)).toBeFocused();

  expect(await outline(request)).toEqual(['fuda', '  a week, by day', '  a loose thought']);
  expect(await outcomes(request)).toEqual(['adopted_rewritten', 'adopted', 'rejected']);
});

test('a task is handed to a new session, and shows how far that has come', async ({
  page,
  request,
  baseURL,
}) => {
  const task = await add(request, 'draw the calendar', { role: 'task' });
  await openMap(page, `&node=${task.id}`);
  const hand = pane(page).getByRole('button', { name: 'Hand to a session' });
  await hand.click();
  await expect(pane(page).getByRole('alert')).toContainText('no hand runner is connected');

  // A runner, as far as the server can tell.
  const leaving = new AbortController();
  const stream = await fetch(`${baseURL}/api/events?hands=true`, {
    headers: { 'x-fuda-client': 'test' },
    signal: leaving.signal,
  });
  const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let heard = '';
  const before = new Set<string>();
  const handed = async () => {
    for (;;) {
      // One may come twice, when it was asked for as the stream opened.
      const id = [...heard.matchAll(/"handId":"([^"]+)"/g)]
        .map((found) => found[1] ?? '')
        .find((each) => !before.has(each));
      if (id !== undefined) {
        before.add(id);
        return id;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('the stream ended before the hand came');
      heard += decoder.decode(value, { stream: true });
    }
  };

  await hand.click();
  await expect(pane(page)).toContainText('No hand runner took it up');
  await expect(pane(page).getByRole('alert')).toHaveCount(0);
  const first = await handed();
  const mine = crypto.randomUUID();
  await posted(request, `/tasks/${task.id}/hand/claim`, { handId: first, as: mine });
  await expect(pane(page)).toContainText('The hand runner is starting a session');
  await posted(request, `/tasks/${task.id}/hand/result`, { handId: mine, error: null });
  await expect(pane(page)).toContainText('has not taken it');
  await hand.click();
  await expect(pane(page).getByRole('alert')).toContainText('handed over a moment ago');
  await posted(request, `/tasks/${task.id}/hand/result`, { handId: mine, error: 'no terminal' });
  await expect(pane(page)).toContainText('No session was started on it');
  await expect(pane(page)).toContainText('no terminal');

  await hand.click();
  const second = await handed();
  expect(second).not.toBe(first);
  await posted(request, `/tasks/${task.id}/take`, { sender: SESSION });
  await expect(pane(page)).toContainText(`held by ${SESSION}`);
  await expect(pane(page)).not.toContainText('Handed over');
  await expect(hand).toHaveCount(0);
  leaving.abort();
});

test('adopting a suggestion leaves what is being written on the open node alone', async ({
  page,
  request,
}) => {
  const node = await add(request, 'being written');
  const child = await add(request, 'second', { parentId: node.id });
  await add(request, 'first', { parentId: node.id, place: 'first' });
  await suggest(request, { kind: 'move', nodeId: child.id, otherNodeId: node.id, place: 'first' });
  await openMap(page, `&node=${node.id}`);

  await pane(page).getByRole('button', { name: 'write a note' }).click();
  await pane(page).getByRole('textbox', { name: 'the note' }).fill('half a thought');
  await expect(cards(page)).toContainText('Move second under being written, first');
  await cards(page).getByRole('button', { name: 'Adopt' }).click();

  await expect(cards(page)).toHaveCount(0);
  await expect.poll(() => outline(request)).toEqual(['being written', '  second', '  first']);
  await expect(pane(page).getByRole('textbox', { name: 'the note' })).toHaveValue('half a thought');
});

test('a node deleted while it is open is not shown as if it were still there', async ({ page, request }) => {
  const node = await add(request, 'the old name');
  await add(request, 'under it', { parentId: node.id });
  await suggest(request, { kind: 'delete', nodeId: node.id });
  await request.patch(`/api/nodes/${node.id}`, { data: { text: 'the new name' } });
  await openMap(page, `&node=${node.id}`);
  await expect(pane(page).getByRole('textbox', { name: 'text' })).toHaveValue('the new name');

  // The mark leads to the card however it is clicked, and does not open the name for writing.
  await pill(page, 'the new name').getByRole('img', { name: 'a change is suggested' }).dblclick();
  await expect(editor(page)).toHaveCount(0);

  const asked = page.waitForEvent('dialog').then(async (dialog) => {
    await dialog.accept();
    return dialog.message();
  });
  await cards(page).getByRole('button', { name: 'Adopt' }).click();
  expect(await asked).toContain('the new name');

  await expect(pane(page)).toContainText('no such node');
  await expect(pane(page).getByRole('textbox')).toHaveCount(0);
});

test('a suggestion that cannot be adopted any more says why, and stays until it is decided', async ({
  page,
  request,
}) => {
  const project = await add(request, 'a project', { role: 'project' });
  const task = await add(request, 'a task', { parentId: project.id, role: 'task' });
  await suggest(request, { kind: 'delete', nodeId: project.id });
  await posted(request, `/tasks/${task.id}/take`, {});
  await openMap(page);
  page.on('dialog', (dialog) => void dialog.accept());

  await expect(cards(page)).toContainText('Delete a project and the node under it');
  await cards(page).getByRole('button', { name: 'Adopt' }).click();
  await expect(cards(page).getByRole('alert')).toContainText('“a task”');
  expect(await outline(request)).toEqual(['a project', '  a task']);
  expect(await outcomes(request)).toEqual(['waiting']);

  // Its node is where the button named after it leads.
  await cards(page).getByRole('button', { name: 'a project' }).click();
  await expect(page.locator('.node.selected')).toHaveText('a project');
});

test('the map takes the whole width until something is open, then the pane stands beside it', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const task = await add(request, 'a task', { role: 'task' });
  await add(request, 'under it', { parentId: task.id });
  await openMap(page);
  const region = page.getByRole('region', { name: 'the mind map' });

  expect(await boxOf(region)).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
  // A child is drawn to the right of what it is under.
  const [above, below] = [await boxOf(pill(page, 'a task')), await boxOf(pill(page, 'under it'))];
  expect(below.x).toBeGreaterThan(above.x + above.width);

  await pill(page, 'a task').click();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  const [map, open, activity] = [
    await boxOf(region),
    await boxOf(pane(page)),
    await boxOf(page.getByRole('region', { name: 'activity' })),
  ];
  expect(map.width).toBeGreaterThan(800);
  expect(map.height).toBe(800);
  expect(open.x).toBeGreaterThanOrEqual(map.x + map.width);
  expect(activity.x).toBe(open.x);
  expect(activity.y).toBeGreaterThanOrEqual(open.y + open.height);

  // Nothing pushes the page itself wider or taller than the window.
  const drawn = await page.evaluate(
    '[document.documentElement.scrollWidth, document.documentElement.scrollHeight]',
  );
  expect(drawn).toEqual([1280, 800]);
});

/** Not an assertion: the pictures go with the run, for whoever reviews how it looks. */
for (const colorScheme of ['light', 'dark'] as const) {
  test(`pictures of the mind map and the tasks, ${colorScheme}`, async ({ page, request }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: 1440, height: 860 });

    const project = await add(request, 'The screen', { role: 'project' });
    const map = await add(request, 'mind map', { parentId: project.id });
    const drawing = await posted(request, '/nodes', {
      sender: SESSION,
      role: 'task',
      parentId: map.id,
      text: 'draw the tree from the flat list',
      priority: 1,
      dueOn: '2027-01-08',
      note: 'Siblings come **in order**.\n\n- the top is not a node\n- a missing parent is drawn at the top',
    });
    await posted(request, `/tasks/${drawing.id}/take`, { sender: SESSION });
    await posted(request, '/items', {
      sender: SESSION,
      summary: 'the first level is drawn',
      taskNodeId: drawing.id,
      sections: [{ kind: 'notice', body: { text: 'fold a branch', next: true } }],
    });
    await posted(request, '/activity', { sender: SESSION, text: 'reading the mock', taskNodeId: drawing.id });
    const finished = await add(request, 'choose the icons', { parentId: map.id, role: 'task' });
    await posted(request, `/tasks/${finished.id}/finish`, {});
    await add(request, 'keys as in XMind', {
      parentId: map.id,
      role: 'task',
      markers: ['priority-2', 'flag'],
    });
    const list = await add(request, 'list', { parentId: project.id });
    await add(request, 'does it need folders?', { parentId: list.id, markers: ['question'] });
    await add(request, 'calendar', { parentId: project.id, markers: ['star'], note: 'later' });
    const ideas = await add(request, 'Things to try');
    await add(request, 'read it aloud', { parentId: ideas.id, markers: ['doing', 'priority-4'] });
    await add(request, 'a printed week', { parentId: ideas.id, links: [{ url: 'https://example.com' }] });

    await suggest(request, {
      kind: 'add',
      nodeId: list.id,
      text: 'group it by project',
      note: 'Nine of the last ten items were about **two** projects.',
    });
    await suggest(request, { kind: 'merge', nodeId: ideas.id, otherNodeId: project.id });
    const asked = await posted<{ sections: { id: string }[] }>(request, '/messages', {
      nodeId: drawing.id,
      recipient: SESSION,
      text: 'Does it hold with a thousand nodes?',
    });
    await posted(request, `/sections/${asked.sections[0]?.id}/reply`, {
      sender: SESSION,
      reply: { text: 'Up to about three thousand. Past that the lines are slow.' },
    });

    await openMap(page);
    await expect(pill(page, 'a printed week')).toBeVisible();
    await expect(cards(page)).toHaveCount(2);
    await page.screenshot({ path: info.outputPath('map.png') });
    await openMap(page, `&node=${drawing.id}`);
    await expect(pane(page)).toContainText('the first level is drawn');
    await page.screenshot({ path: info.outputPath('map-open.png') });
    await page.goto(`/?view=tasks&node=${drawing.id}`);
    await expect(pane(page)).toContainText('the first level is drawn');
    await page.screenshot({ path: info.outputPath('tasks.png') });
  });
}
