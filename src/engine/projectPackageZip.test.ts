import { strToU8, Zip, ZipPassThrough, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readProjectPackage, writeProjectPackage } from './projectPackageZip';

const header = strToU8('123456789');
const rows = strToU8('one line\n');
const names = { 'project.json': header, 'examples.jsonl': rows };

/** The streaming ZIP writer emits data descriptors and preserves individual entries. */
function described(entries: [string, Uint8Array][]) {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((err, chunk) => {
    if (err) throw err;
    chunks.push(chunk);
  });
  for (const [name, data] of entries) {
    const entry = new ZipPassThrough(name);
    zip.add(entry);
    entry.push(data, true);
  }
  zip.end();
  return Uint8Array.from(Buffer.concat(chunks));
}

describe('native ZIP32 envelope', () => {
  it.each([0, 6] as const)('reads independent entries at compression level %d', (level) => {
    const packed = zipSync(
      { 'examples.jsonl': rows, 'assets/': new Uint8Array(), 'project.json': header },
      { level },
    );
    expect(readProjectPackage(packed)).toEqual({ manifest: header, rows });
  });

  it('supports data descriptors and rejects duplicate directory members', () => {
    expect(readProjectPackage(described(Object.entries(names)))).toEqual({
      manifest: header,
      rows,
    });
    expect(() =>
      readProjectPackage(described([...Object.entries(names), ['project.json', header]])),
    ).toThrow(/duplicate/i);
  });

  it('rejects CRC damage even if the changed text could still parse', () => {
    const data = zipSync(names, { level: 0 });
    const index = Buffer.from(data).indexOf(header);
    expect(index).toBeGreaterThan(0);
    data[index] = 50;
    expect(() => readProjectPackage(data)).toThrow(/CRC/i);
    expect(() => readProjectPackage(data.subarray(0, -4))).toThrow(/damaged|incomplete/i);
  });

  it('checks corresponding headers, sizes, and supported flags', () => {
    const packet = zipSync(names, { level: 0 });
    for (const offset of [6, 18, 22, 30]) {
      const bad = packet.slice();
      bad[offset] ^= 1;
      expect(() => readProjectPackage(bad)).toThrow();
    }
  });

  it('bounds actual and declared inflation, but can reopen its larger STORE output', () => {
    expect(() => readProjectPackage(zipSync(names, { level: 6 }), 10)).toThrow(/budget|limit/i);
    const wire = writeProjectPackage(header, rows, 10);
    expect(new DataView(wire).getUint16(8, true)).toBe(0);
    expect(readProjectPackage(new Uint8Array(wire), 10)).toEqual({ manifest: header, rows });
  });

  it('checks actual DEFLATE output even when both headers agree on an incorrect length', () => {
    const packet = zipSync(names, { level: 6 });
    const view = new DataView(packet.buffer);
    const central = view.getUint32(packet.length - 22 + 16, true);
    view.setUint32(central + 24, header.length - 1, true);
    view.setUint32(22, header.length - 1, true);
    expect(() => readProjectPackage(packet)).toThrow(/expanded length/i);
  });
});
