/**
 * Restricted ZIP32 envelope for native project files. Inspect the directory before inflating.
 * No DOM, no React — safe in Web Workers and Node (vitest).
 */
import { Inflate, zipSync } from 'fflate';

const LOCAL = 0x04034b50,
  CENTRAL = 0x02014b50,
  END = 0x06054b50,
  DESCRIPTOR = 0x08074b50;
const MANIFEST = 'project.json',
  ROWS = 'examples.jsonl',
  ASSETS = 'assets/';
const INFLATE_BUDGET = 64 * 1024 * 1024;
const ZIP32_SENTINEL = 0xffffffff;

function damaged(detail: string): never {
  throw new Error(`Damaged or incomplete project ZIP: ${detail}.`);
}
function unsupported(detail: string): never {
  throw new Error(`Unsupported project ZIP ${detail}.`);
}

interface Entry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  packed: number;
  size: number;
  local: number;
}

// CRC-32/ISO-HDLC, over the uncompressed bytes (not decoded or reserialized text).
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let value = i;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let value = -1;
  for (let i = 0; i < bytes.length; i++)
    value = (value >>> 8) ^ CRC_TABLE[(value ^ bytes[i]) & 255];
  return ~value >>> 0;
}

function unpack(entry: Entry, packed: Uint8Array): Uint8Array {
  let data = packed;
  if (entry.method === 8) {
    if (!packed.length) damaged(`${entry.name}: empty DEFLATE stream`);
    data = new Uint8Array(entry.size);
    let offset = 0;
    try {
      const stream = new Inflate((chunk) => {
        if (offset + chunk.length > entry.size) throw new Error('unexpected expanded length');
        data.set(chunk, offset);
        offset += chunk.length;
      });
      // Limit transient inflater output even if a member misstates its expanded length.
      for (let i = 0; i < packed.length; i += 4096) {
        const end = Math.min(i + 4096, packed.length);
        stream.push(packed.subarray(i, end), end === packed.length);
      }
    } catch {
      damaged(`${entry.name}: invalid DEFLATE data or expanded length`);
    }
    if (offset !== entry.size) damaged(`${entry.name}: expanded length mismatch`);
  }
  if (data.length !== entry.size || crc32(data) !== entry.crc)
    damaged(`${entry.name}: length or CRC-32 mismatch`);
  return data;
}

export function readProjectPackage(bytes: Uint8Array, budget = INFLATE_BUDGET) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (n: number) => view.getUint16(n, true);
  const u32 = (n: number) => view.getUint32(n, true);
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const text = (n: number, len: number) => decoder.decode(bytes.subarray(n, n + len));
  function checkExtra(pos: number, end: number) {
    while (pos < end) {
      if (pos + 4 > end) damaged('truncated ZIP extra field');
      if (u16(pos) === 1) unsupported('configuration (ZIP64)');
      pos += 4 + u16(pos + 2);
    }
    if (pos !== end) damaged('bad ZIP extra field length');
  }

  let eocd = bytes.length - 22;
  const lower = Math.max(0, eocd - 65535);
  while (eocd >= lower && !(u32(eocd) === END && eocd + 22 + u16(eocd + 20) === bytes.length))
    eocd--;
  if (eocd < lower) damaged('missing end of central directory');
  const count = u16(eocd + 10),
    directory = u32(eocd + 16);
  if (u16(eocd + 4) || u16(eocd + 6) || u16(eocd + 8) !== count)
    unsupported('configuration (multi-disk)');
  if (count === 65535 || directory === ZIP32_SENTINEL || u32(eocd + 12) === ZIP32_SENTINEL)
    unsupported('configuration (ZIP64)');
  if (directory + u32(eocd + 12) !== eocd) damaged('invalid central directory bounds');
  const entries: Entry[] = [];
  const names = new Set<string>();
  let cursor = directory,
    inflated = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > eocd || u32(cursor) !== CENTRAL)
      damaged('incomplete central directory entry');
    const nameLength = u16(cursor + 28),
      extraLength = u16(cursor + 30);
    const nameStart = cursor + 46,
      extraStart = nameStart + nameLength,
      end = extraStart + extraLength + u16(cursor + 32);
    if (end > eocd) damaged('invalid directory member length');
    const name = text(nameStart, nameLength);
    if (names.has(name)) damaged(`duplicate member "${name}"`);
    if (name !== MANIFEST && name !== ROWS && name !== ASSETS) {
      if (name.startsWith(ASSETS))
        throw new Error(`Media attachments are not supported in this version: ${name}.`);
      unsupported(`member "${name}" (expected a native project package)`);
    }
    names.add(name);
    const entry: Entry = {
      name,
      flags: u16(cursor + 8),
      method: u16(cursor + 10),
      crc: u32(cursor + 16),
      packed: u32(cursor + 20),
      size: u32(cursor + 24),
      local: u32(cursor + 42),
    };
    if (entry.flags & ~0x080e || (entry.method !== 0 && entry.method !== 8) || u16(cursor + 34))
      unsupported('configuration (flags, compression or disk number)');
    if ([entry.packed, entry.size, entry.local].includes(ZIP32_SENTINEL))
      unsupported('configuration (ZIP64)');
    checkExtra(extraStart, extraStart + extraLength);
    const attrs = u32(cursor + 38);
    const kind = u16(cursor + 4) >>> 8 === 3 ? attrs >>> 28 : 0;
    if ((kind && kind !== (name === ASSETS ? 4 : 8)) || (name !== ASSETS && attrs & 16))
      unsupported(`member type for "${name}"`);
    if (name === ASSETS && entry.size !== 0) unsupported('nonempty assets directory');
    if (entry.method === 0 && entry.size !== entry.packed)
      damaged(`${name}: stored length mismatch`);
    if (entry.method === 8 && (inflated += entry.size) > budget)
      throw new Error(
        'Project ZIP exceeds the DEFLATE budget. Repackage large text members using STORE.',
      );
    entries.push(entry);
    cursor = end;
  }
  if (cursor !== eocd) damaged('directory count or length mismatch');
  for (const required of [MANIFEST, ROWS]) if (!names.has(required)) damaged(`missing ${required}`);

  // Central directory order is not required to match local record order. Check all
  // local headers and descriptors before allocating any member's expanded buffer.
  entries.sort((a, b) => a.local - b.local);
  if (entries[0].local !== 0) damaged('unexpected bytes before the first local record');
  const members = entries.map((entry, i) => {
    const at = entry.local,
      limit = entries[i + 1]?.local ?? directory;
    if (at + 30 > limit || limit > directory || u32(at) !== LOCAL)
      damaged('invalid local record bounds');
    const nameStart = at + 30,
      extraStart = nameStart + u16(at + 26),
      start = extraStart + u16(at + 28),
      end = start + entry.packed;
    if (
      end > limit ||
      u16(at + 6) !== entry.flags ||
      u16(at + 8) !== entry.method ||
      text(nameStart, extraStart - nameStart) !== entry.name
    )
      damaged(`${entry.name}: local header mismatch`);
    checkExtra(extraStart, start);
    const descriptor = Boolean(entry.flags & 8);
    for (const [offset, expected] of [
      [14, entry.crc],
      [18, entry.packed],
      [22, entry.size],
    ]) {
      const local = u32(at + offset);
      if (local !== expected && !(descriptor && local === 0))
        damaged(`${entry.name}: inconsistent local sizes or CRC`);
    }
    if (descriptor) {
      const d = limit - 12;
      if (
        !(d === end || (d === end + 4 && u32(end) === DESCRIPTOR)) ||
        u32(d) !== entry.crc ||
        u32(d + 4) !== entry.packed ||
        u32(d + 8) !== entry.size
      )
        damaged(`${entry.name}: invalid data descriptor`);
    } else if (end !== limit) damaged(`${entry.name}: unexpected local record length`);
    return { entry, packed: bytes.subarray(start, end) };
  });
  const contents = new Map(members.map(({ entry, packed }) => [entry.name, unpack(entry, packed)]));
  return { manifest: contents.get(MANIFEST)!, rows: contents.get(ROWS)! };
}

export function writeProjectPackage(
  manifest: Uint8Array,
  rows: Uint8Array,
  budget = INFLATE_BUDGET,
): ArrayBuffer {
  const size = manifest.length + rows.length;
  // Two classic local headers, two directory records (including names) and EOCD.
  if (size + 2 * (30 + 46 + MANIFEST.length + ROWS.length) + 22 >= ZIP32_SENTINEL)
    unsupported('size (requires ZIP64)');
  // Business timestamps live in project.json. Do not depend on the machine clock
  // being within the DOS date range to produce a valid container.
  return zipSync(
    { [MANIFEST]: manifest, [ROWS]: rows },
    { level: size <= budget ? 6 : 0, mtime: new Date(2000, 0, 1) },
  ).buffer;
}
