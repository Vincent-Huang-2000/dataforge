import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeProjectFile, encodeProjectFile } from './projectFile';

const input = Uint8Array.from(
  readFileSync('specs/001-package-project-snapshots/contracts/examples/legacy-five.dfproject'),
);
const original = JSON.parse(new TextDecoder().decode(input));
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).buffer;

describe('PR #3 native project compatibility', () => {
  it('reads the fixed legacy bytes without changing any saved field', () => {
    const file = decodeProjectFile(input.buffer);
    expect(file).toStrictEqual(original);
    expect(new Set(file.examples.map((row) => row.type)).size).toBe(5);
    expect(new Set(file.examples.map((row) => row.split)).size).toBe(3);
  });

  it('projects legacy envelope keys, but rejects unknown nested fields', () => {
    expect(decodeProjectFile(bytes({ ...original, legacyNote: true }))).toStrictEqual(original);
    expect(() =>
      decodeProjectFile(bytes({ ...original, project: { ...original.project, settings: {} } })),
    ).toThrow('project.settings');
  });

  it('resaves as V2 without modifying the original bytes', () => {
    const copy = input.slice();
    const file = decodeProjectFile(input.buffer);
    expect(decodeProjectFile(encodeProjectFile(file, 55))).toStrictEqual({
      ...original,
      version: 2,
      exportedAt: 55,
    });
    expect(input).toEqual(copy);
  });
});
