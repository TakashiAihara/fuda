/**
 * Just enough of a zip file to read one: where each entry is and what is in it.
 * Written here because the browser and the command both read XMind's files and
 * the platform already has the decompression.
 */

const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LOCAL = 0x04034b50;
const END_LENGTH = 22;
const COMMENT_AT_MOST = 0xffff;

export class NotAZip extends Error {
  constructor(message = 'this is not a zip file, or it is damaged') {
    super(message);
    this.name = 'NotAZip';
  }
}

export type Zip = {
  /** What is in an entry, or null when there is no such entry. Refused when it unpacks to more than `atMost` bytes. */
  read(name: string, atMost: number): Promise<Uint8Array<ArrayBuffer> | null>;
};

async function inflate(bytes: Uint8Array<ArrayBuffer>, atMost: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let length = 0;

  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      // Counted as it comes: what an entry says of its size is only what it says.
      if (length > atMost) throw new NotAZip('this unpacks to more than fuda reads');
      chunks.push(value);
    }
  } catch (error) {
    throw error instanceof NotAZip ? error : new NotAZip();
  } finally {
    void reader.cancel().catch(() => undefined);
  }

  const whole = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.length;
  }
  return whole;
}

export function openZip(bytes: Uint8Array<ArrayBuffer>): Zip {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const names = new TextDecoder();
  const entries = new Map<string, { method: number; encrypted: boolean; packed: number; at: number }>();

  // From the back: the end record is last, but for a comment of its own.
  let end = bytes.length - END_LENGTH;
  const last = Math.max(0, end - COMMENT_AT_MOST);
  // Its comment ends where the file does, which tells it from the same bytes in
  // that comment.
  const isEnd = (at: number) =>
    view.getUint32(at, true) === END && at + END_LENGTH + view.getUint16(at + 20, true) === bytes.length;
  while (end >= last && !isEnd(end)) end -= 1;
  if (end < last) throw new NotAZip();

  try {
    let at = view.getUint32(end + 16, true);
    for (let left = view.getUint16(end + 10, true); left > 0; left -= 1) {
      if (view.getUint32(at, true) !== ENTRY) throw new NotAZip();
      const name = view.getUint16(at + 28, true);
      entries.set(names.decode(bytes.subarray(at + 46, at + 46 + name)), {
        encrypted: (view.getUint16(at + 8, true) & 1) === 1,
        method: view.getUint16(at + 10, true),
        packed: view.getUint32(at + 20, true),
        at: view.getUint32(at + 42, true),
      });
      at += 46 + name + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
  } catch {
    // Past the end of the file counts as damaged too.
    throw new NotAZip();
  }

  return {
    async read(name, atMost) {
      const entry = entries.get(name);
      if (entry === undefined) return null;
      if (entry.encrypted) throw new NotAZip('this has a password on it');

      if (entry.at + 30 > bytes.length || view.getUint32(entry.at, true) !== LOCAL) throw new NotAZip();
      const from = entry.at + 30 + view.getUint16(entry.at + 26, true) + view.getUint16(entry.at + 28, true);
      if (from + entry.packed > bytes.length) throw new NotAZip();
      const packed = bytes.subarray(from, from + entry.packed);

      if (entry.method === 8) return inflate(packed, atMost);
      if (entry.method !== 0) throw new NotAZip('this is packed in a way fuda does not read');
      if (packed.length > atMost) throw new NotAZip('this unpacks to more than fuda reads');
      return packed;
    },
  };
}
