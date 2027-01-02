import { nodeTextSchema, PRIORITY_MARKERS } from './node.ts';
import { type Outline, OUTLINE_DEPTH } from './outline.ts';
import { readXml, type XmlElement } from './xml.ts';
import { openZip } from './zip.ts';

/** What a file has that fuda has no place for, or takes only from Kaneo. Said after an import, never dropped quietly. */
export const NOT_CARRIED = [
  'notes',
  'links',
  'labels',
  'markers',
  'images',
  'floating topics',
  'summaries',
  'relationships',
] as const;
export type NotCarried = Record<(typeof NOT_CARRIED)[number], number>;

export type XmindSheet = {
  title: string;
  nodes: Outline;
  notCarried: NotCarried;
  /**
   * Why this sheet cannot be imported, or null. Told of the sheet and not of the
   * file, whose other sheets may be fine. Its nodes are then none.
   */
  problem: string | null;
};

export class NotXmind extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotXmind';
  }
}

const UNPACKED_AT_MOST = 50 * 1024 * 1024;

/** A topic, from whichever of the two formats it was in. */
type Topic = {
  title: string;
  markers: string[];
  has: { [Name in 'notes' | 'links' | 'labels' | 'images']: number };
  children: () => { attached: Topic[]; floating: number; summaries: number };
};

const nothing = (): NotCarried => ({
  notes: 0,
  links: 0,
  labels: 0,
  markers: 0,
  images: 0,
  'floating topics': 0,
  summaries: 0,
  relationships: 0,
});

function sheetOf(title: string, root: Topic, relationships: number): XmindSheet {
  const nodes: Outline = [];
  const notCarried = { ...nothing(), relationships };
  const named = title.trim() || root.title.trim();

  // Not by recursion: how deep a map goes is the file's to say.
  const left: { topic: Topic; under: number | null; depth: number }[] = [
    { topic: root, under: null, depth: 1 },
  ];
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const { topic, under, depth } = next;
    const text = nodeTextSchema.safeParse(topic.title);
    if (!text.success || depth > OUTLINE_DEPTH) {
      const above = under === null ? null : nodes[under]?.text;
      const where = above === undefined || above === null ? 'at the centre' : `under “${above}”`;
      const problem = text.success
        ? `“${named}” is more than ${OUTLINE_DEPTH} levels deep`
        : topic.title.trim() === ''
          ? `a topic ${where} of “${named}” has no title, so it cannot be imported`
          : `a topic ${where} of “${named}” is longer than a node can be (2000 characters)`;
      return { title: named, nodes: [], notCarried: nothing(), problem };
    }

    const priorities = topic.markers.flatMap((marker) => {
      const level = /^priority-([1-9])$/.exec(marker)?.[1];
      return level === undefined ? [] : [Math.min(Number(level), PRIORITY_MARKERS.length)];
    });
    notCarried.markers += topic.markers.length - Math.min(priorities.length, 1);
    for (const name of ['notes', 'links', 'labels', 'images'] as const) notCarried[name] += topic.has[name];

    const at = nodes.push({ text: text.data, priority: priorities[0] ?? null, under }) - 1;
    const { attached, floating, summaries } = topic.children();
    notCarried['floating topics'] += floating;
    notCarried.summaries += summaries;
    // Last in, first out, so the first child goes in last.
    for (let child = attached.length - 1; child >= 0; child -= 1) {
      const one = attached[child];
      if (one !== undefined) left.push({ topic: one, under: at, depth: depth + 1 });
    }
  }

  return { title: named, nodes, notCarried, problem: null };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const some = (value: unknown): number => (value === undefined || value === null || value === '' ? 0 : 1);

/** XMind 2020 and later. */
function topicOfJson(value: unknown): Topic {
  const topic = isRecord(value) ? value : {};
  return {
    title: textOf(topic['title']),
    markers: listOf(topic['markers']).map((marker) => (isRecord(marker) ? textOf(marker['markerId']) : '')),
    has: {
      notes: some(topic['notes']),
      links: some(topic['href']),
      labels: listOf(topic['labels']).length,
      images: some(topic['image']),
    },
    children: () => {
      const children = isRecord(topic['children']) ? topic['children'] : {};
      return {
        attached: listOf(children['attached']).map(topicOfJson),
        floating: listOf(children['detached']).length + listOf(children['callout']).length,
        summaries: listOf(children['summary']).length,
      };
    },
  };
}

const inside = (element: XmlElement | undefined, name: string) =>
  element?.children.filter((child) => child.name === name) ?? [];

/** XMind 8 and earlier. */
function topicOfXml(element: XmlElement): Topic {
  return {
    title: inside(element, 'title')[0]?.text ?? '',
    markers: inside(inside(element, 'marker-refs')[0], 'marker-ref').map(
      (marker) => marker.attributes['marker-id'] ?? '',
    ),
    has: {
      notes: inside(element, 'notes').length,
      links: some(element.attributes['xlink:href']),
      labels: inside(inside(element, 'labels')[0], 'label').length,
      images: inside(element, 'xhtml:img').length,
    },
    children: () => {
      const groups = inside(inside(element, 'children')[0], 'topics');
      const of = (...types: string[]) =>
        groups
          .filter((group) => types.includes(group.attributes['type'] ?? ''))
          .flatMap((group) => inside(group, 'topic'));
      return {
        attached: of('attached').map(topicOfXml),
        floating: of('detached', 'callout').length,
        summaries: of('summary').length,
      };
    },
  };
}

function sheetsOfJson(source: string): XmindSheet[] {
  let content: unknown;
  try {
    content = JSON.parse(source);
  } catch {
    throw new NotXmind('what is in this file cannot be read');
  }
  return listOf(content)
    .filter(isRecord)
    .map((sheet) =>
      sheetOf(textOf(sheet['title']), topicOfJson(sheet['rootTopic']), listOf(sheet['relationships']).length),
    );
}

const sheetsOfXml = (source: string): XmindSheet[] =>
  inside(readXml(source), 'sheet').map((sheet) => {
    const [root] = inside(sheet, 'topic');
    const title = inside(sheet, 'title')[0]?.text ?? '';
    if (root === undefined) {
      const problem = `“${title.trim()}” has nothing in it`;
      return { title: title.trim(), nodes: [], notCarried: nothing(), problem };
    }
    return sheetOf(title, topicOfXml(root), inside(inside(sheet, 'relationships')[0], 'relationship').length);
  });

/** Every sheet of an XMind file, as fuda would take it. */
export async function readXmind(bytes: Uint8Array<ArrayBuffer>): Promise<XmindSheet[]> {
  const zip = openZip(bytes);
  const decoder = new TextDecoder();

  // The newer one first: a file with both has only a notice in the older.
  const json = await zip.read('content.json', UNPACKED_AT_MOST);
  const xml = json === null ? await zip.read('content.xml', UNPACKED_AT_MOST) : null;
  const sheets =
    json !== null
      ? sheetsOfJson(decoder.decode(json))
      : xml !== null
        ? sheetsOfXml(decoder.decode(xml))
        : null;

  if (sheets === null) throw new NotXmind('this is not an XMind file');
  if (sheets.length === 0) throw new NotXmind('this file has no sheets in it');
  return sheets;
}
