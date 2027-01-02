import { describe, expect, it } from 'vitest';
import { outlineSchema } from './outline.ts';
import { zipFile } from './test-support/zip-file.ts';
import { readXmind } from './xmind.ts';
import { openZip } from './zip.ts';

const json = (...sheets: unknown[]) => zipFile({ 'content.json': JSON.stringify(sheets) });
const sheet = (rootTopic: unknown, over = {}) => ({ class: 'sheet', title: 'Map 1', rootTopic, ...over });
const topic = (title: string, attached: unknown[] = [], over = {}) => ({
  title,
  ...(attached.length === 0 ? {} : { children: { attached } }),
  ...over,
});
/** The nodes as nested text, which is what the order and `under` are for. */
const nested = (nodes: { text: string; under: number | null }[]) => {
  const depths: number[] = [];
  return nodes.map(({ text, under }, index) => {
    depths[index] = under === null ? 0 : (depths[under] ?? 0) + 1;
    return `${'  '.repeat(depths[index] ?? 0)}${text}`;
  });
};
const only = async (file: Uint8Array<ArrayBuffer>) => {
  const [first] = await readXmind(file);
  if (first === undefined) throw new Error('there is no sheet');
  return first;
};
const none = {
  notes: 0,
  links: 0,
  labels: 0,
  markers: 0,
  images: 0,
  'floating topics': 0,
  summaries: 0,
  relationships: 0,
};

describe('an XMind file, 2020 and later', () => {
  it('is its topics, each under its own and in order', async () => {
    const read = await only(
      json(sheet(topic('centre', [topic('a', [topic('a1'), topic('a2', [topic('deep')])]), topic('b')]))),
    );

    expect(read.title).toBe('Map 1');
    expect(nested(read.nodes)).toEqual(['centre', '  a', '    a1', '    a2', '      deep', '  b']);
    expect(read.notCarried).toEqual(none);
    expect(outlineSchema.safeParse(read.nodes).success).toBe(true);
  });

  it('keeps the priority, the lowest four as one, and counts every other marker', async () => {
    const marked = (...ids: string[]) => topic('t', [], { markers: ids.map((markerId) => ({ markerId })) });
    const { nodes, notCarried } = await only(
      json(sheet(topic('centre', [marked('priority-1'), marked('flag-red', 'priority-7', 'task-done')]))),
    );

    expect(nodes.map(({ priority }) => priority)).toEqual([null, 1, 4]);
    expect(notCarried.markers).toBe(2);
  });

  it('counts what it leaves behind', async () => {
    const rich = topic('rich', [], {
      notes: { plain: { content: 'n' } },
      href: 'https://example.com',
      labels: ['x', 'y'],
      image: { src: 'xap:resources/a.png' },
      children: { detached: [topic('floating')], summary: [topic('sum')], callout: [topic('call')] },
    });
    const { nodes, notCarried } = await only(
      json(sheet(topic('centre', [rich]), { relationships: [{}, {}] })),
    );

    expect(nested(nodes)).toEqual(['centre', '  rich']);
    expect(notCarried).toEqual({
      ...none,
      notes: 1,
      links: 1,
      labels: 2,
      images: 1,
      'floating topics': 2,
      summaries: 1,
      relationships: 2,
    });
  });

  it('has each of its sheets, one without a name by its centre', async () => {
    const sheets = await readXmind(json(sheet(topic('one')), sheet(topic('two'), { title: '' })));
    expect(sheets.map(({ title }) => title)).toEqual(['Map 1', 'two']);
  });

  it('has nothing of a sheet with a topic that has no title, says where, and has the others', async () => {
    const sheets = await readXmind(
      json(
        sheet(topic('centre', [topic('a', [topic(' ')])])),
        sheet({}, { title: 'Map 2' }),
        sheet(topic('fine')),
      ),
    );

    expect(sheets.map(({ problem }) => problem)).toEqual([
      expect.stringContaining('a topic under “a” of “Map 1” has no title'),
      expect.stringContaining('a topic at the centre of “Map 2” has no title'),
      null,
    ]);
    expect(sheets.map(({ nodes }) => nodes.length)).toEqual([0, 0, 1]);
  });

  it('stops at a topic longer than a node can be', async () => {
    expect((await only(json(sheet(topic('x'.repeat(2001)))))).problem).toContain('longer than a node');
  });

  it.each([
    [1000, null],
    [1001, 'levels deep'],
    [20_000, 'levels deep'],
  ])('may be as deep as a tree can be: %i levels', async (total, problem) => {
    const levels = total - 1;
    const open = '{"title":"level","children":{"attached":['.repeat(levels);
    const deep = `[{"title":"deep","rootTopic":${open}{"title":"end"}${']}}'.repeat(levels)}}]`;
    const read = await only(zipFile({ 'content.json': deep }));
    if (problem === null) expect(outlineSchema.safeParse(read.nodes).data).toHaveLength(total);
    else expect(read.problem).toContain(problem);
  });
});

const xml = (body: string) =>
  zipFile({
    'content.xml': `<?xml version="1.0" encoding="UTF-8" standalone="no"?><xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0" version="2.0">${body}</xmap-content>`,
  });

describe('an XMind 8 file', () => {
  it('is read the same way', async () => {
    const { title, nodes, notCarried } = await only(
      xml(`<sheet id="s"><topic id="r"><title>centre</title><children>
        <topics type="attached">
          <topic xlink:href="https://example.com"><title svg:width="5">R&amp;D &#x3042;</title>
            <marker-refs><marker-ref marker-id="priority-2"/><marker-ref marker-id="star-red"/></marker-refs>
            <notes><plain>n</plain></notes><labels><label>x</label></labels>
            <children><topics type="attached"><topic><title><![CDATA[a < b]]></title><xhtml:img xhtml:src="x"/></topic></topics></children>
          </topic>
          <topic><title>second</title></topic>
        </topics>
        <topics type="detached"><topic><title>floating</title></topic></topics>
        <topics type="summary"><topic><title>sum</title></topic></topics>
      </children></topic><title>Sheet 1</title><relationships><relationship id="1"/></relationships></sheet>`),
    );

    expect(title).toBe('Sheet 1');
    expect(nested(nodes)).toEqual(['centre', '  R&D あ', '    a < b', '  second']);
    expect(nodes.map(({ priority }) => priority)).toEqual([null, 2, null, null]);
    expect(notCarried).toEqual({
      notes: 1,
      links: 1,
      labels: 1,
      markers: 1,
      images: 1,
      'floating topics': 1,
      summaries: 1,
      relationships: 1,
    });
  });

  it.each([
    '<sheet><topic></sheet>',
    '<sheet><topic><title>a</title></topic>',
    'text < more',
    '<!DOCTYPE x [<!ENTITY a "b">]><sheet/>',
  ])('is refused when it is not XML all the way: %s', async (body) => {
    await expect(readXmind(xml(body))).rejects.toThrow('not readable as XML');
  });

  it('is refused at once when it is long and nothing like XML', async () => {
    const started = performance.now();
    await expect(readXmind(zipFile({ 'content.xml': '<'.repeat(2_000_000) }))).rejects.toThrow(
      'not readable',
    );
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('has its other sheets when one has nothing in it', async () => {
    const sheets = await readXmind(
      xml('<sheet><title>Empty</title></sheet><sheet><topic><title>fine</title></topic></sheet>'),
    );
    expect(sheets.map(({ title, problem }) => [title, problem])).toEqual([
      ['Empty', '“Empty” has nothing in it'],
      ['fine', null],
    ]);
  });

  it('gives way to the newer content, beside which it is only a notice', async () => {
    const both = zipFile({
      'content.xml': '<xmap-content><sheet><topic><title>update XMind</title></topic></sheet></xmap-content>',
      'content.json': JSON.stringify([sheet(topic('centre'))]),
    });
    expect((await only(both)).nodes[0]?.text).toBe('centre');
  });
});

describe('a file that is not one', () => {
  it.each([
    ['nothing', new Uint8Array()],
    ['something else', new TextEncoder().encode('just some text, longer than the end of a zip')],
  ])('is refused when it is %s', async (_, bytes) => {
    await expect(readXmind(bytes)).rejects.toThrow('not a zip file');
  });

  it('is refused when it is some other zip, or holds no sheet', async () => {
    await expect(readXmind(zipFile({ 'word/document.xml': '<a/>' }))).rejects.toThrow('not an XMind file');
    await expect(readXmind(json())).rejects.toThrow('no sheets');
    await expect(readXmind(zipFile({ 'content.json': '{' }))).rejects.toThrow('cannot be read');
  });

  it('is refused when it is cut short anywhere, and never read wrong', async () => {
    const whole = json(sheet(topic('centre', [topic('a')])));
    for (let length = 0; length < whole.length; length += 7) {
      await expect(readXmind(whole.slice(0, length))).rejects.toThrow();
    }
  });
});

describe('a zip', () => {
  it('is read packed or stored, with a comment after it', async () => {
    for (const stored of [true, false]) {
      const zip = openZip(
        zipFile(
          { a: 'one', 'b/ü': 'two' },
          { stored, comment: 'made by hand, PK\u0005\u0006 and all, in more than twenty-two bytes' },
        ),
      );
      expect(new TextDecoder().decode((await zip.read('b/ü', 100)) ?? new Uint8Array())).toBe('two');
      expect(await zip.read('c', 100)).toBeNull();
    }
  });

  it('unpacks no more than it was told to, whatever the entry says', async () => {
    for (const stored of [true, false]) {
      const zip = openZip(zipFile({ a: 'x'.repeat(100_000) }, { stored }));
      await expect(zip.read('a', 99_999)).rejects.toThrow('more than fuda reads');
      expect(await zip.read('a', 100_000)).toHaveLength(100_000);
    }
  });

  it('says so when it has a password', async () => {
    await expect(openZip(zipFile({ a: 'x' }, { encrypted: true })).read('a', 10)).rejects.toThrow('password');
  });
});
