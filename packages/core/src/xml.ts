/**
 * Just enough XML to read what XMind 8 wrote: elements, attributes and text.
 * The browser has a parser of its own and the command has none, and one reader
 * for both is one set of answers.
 */

export type XmlElement = {
  /** As written, prefix included. */
  name: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  text: string;
};

export class NotXml extends Error {
  constructor() {
    super('this is not readable as XML');
    this.name = 'NotXml';
  }
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const unescaped = (text: string): string =>
  text.replaceAll(
    /&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi,
    (whole, hex?: string, decimal?: string, name?: string) => {
      if (name !== undefined) return NAMED[name] ?? whole;
      const point = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    },
  );

// A comment, a CDATA section, an instruction, a tag, or text, each only where the
// one before it ended: looked for further on, a file of nothing but `<` would
// take as long as its length squared. A document type is
// none of them: XMind writes none, and one is where entities would be made.
const PIECE =
  /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/?)([^\s/>!?<]+)((?:\s+[^\s=>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gy;
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** The outermost element. */
export function readXml(source: string): XmlElement {
  const top: XmlElement = { name: '', attributes: {}, children: [], text: '' };
  const open = [top];
  let read = 0;

  for (const piece of source.matchAll(PIECE)) {
    read += piece[0].length;

    const [, cdata, closing, name, attributes = '', alone, text] = piece;
    const inside = open.at(-1);
    if (inside === undefined) throw new NotXml();

    if (cdata !== undefined) inside.text += cdata;
    else if (text !== undefined) inside.text += unescaped(text);
    else if (name === undefined) continue;
    else if (closing === '/') {
      if (open.length === 1 || inside.name !== name) throw new NotXml();
      open.pop();
    } else {
      const element: XmlElement = {
        name,
        attributes: Object.fromEntries(
          [...attributes.matchAll(ATTRIBUTE)].map(([, key = '', double, single]) => [
            key,
            unescaped(double ?? single ?? ''),
          ]),
        ),
        children: [],
        text: '',
      };
      inside.children.push(element);
      if (alone !== '/') open.push(element);
    }
  }

  const [outermost] = top.children;
  if (read !== source.length || open.length !== 1 || outermost === undefined || top.children.length > 1) {
    throw new NotXml();
  }
  return outermost;
}
