import { deflateRawSync } from 'node:zlib';

/** A zip file with these in it, packed unless `stored`, as XMind's are. */
export function zipFile(
  files: Record<string, string>,
  { stored = false, encrypted = false, comment = '' } = {},
): Uint8Array<ArrayBuffer> {
  const parts: Buffer[] = [];
  const entries: Buffer[] = [];
  let at = 0;

  for (const [path, content] of Object.entries(files)) {
    const name = Buffer.from(path);
    const packed = stored ? Buffer.from(content) : deflateRawSync(content);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(name.length, 26);
    // Room of its own that the list at the end does not have, as zips have.
    local.writeUInt16LE(4, 28);
    parts.push(local, name, Buffer.alloc(4), packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(encrypted ? 1 : 0, 8);
    entry.writeUInt16LE(stored ? 0 : 8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    entries.push(entry, name);
    at += 30 + name.length + 4 + packed.length;
  }

  const list = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  end.writeUInt16LE(comment.length, 20);

  return new Uint8Array(Buffer.concat([...parts, list, end, Buffer.from(comment)]));
}
