import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { decodeProjectFile } from './projectFile';

// Produced by PowerShell Compress-Archive, not by our writer (quickstart §2).
const fixtures = 'specs/001-package-project-snapshots/contracts/examples';
it('restores an externally produced ZIP including distinct annotations for identical content', () => {
  const data = Uint8Array.from(readFileSync(`${fixtures}/three-external.dfproject`));
  const result = decodeProjectFile(data.buffer);
  const manifest = JSON.parse(readFileSync(`${fixtures}/text-bundle/project.json`, 'utf8'));
  const rows = readFileSync(`${fixtures}/text-bundle/examples.jsonl`, 'utf8')
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  expect(result.project).toStrictEqual(manifest.project);
  expect(result.examples).toStrictEqual(rows);
  expect(result.examples).toHaveLength(manifest.exampleCount);
  expect(result.examples[0].messages).toEqual(result.examples[1].messages);
  expect(result.examples.filter((e) => e.reviewed).map((e) => e.id)).toEqual(['text-a']);
});
