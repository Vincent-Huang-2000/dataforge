/**
 * Portable project codec: write V2 ZIP, read V1 JSON or V2 ZIP without converting training rows.
 * No DOM, no React — safe in Web Workers and Node (vitest).
 */
import { isRecord } from './detection';
import {
  invalid,
  PROJECT_FORMAT,
  readExamples,
  readNumber,
  readOwnedExample,
  readProject,
  validateProjectSnapshot,
  type DecodedProjectFile,
  type ProjectSnapshot,
} from './projectFileSchema';
import { readProjectPackage, writeProjectPackage } from './projectPackageZip';

export { isProjectFileName, PROJECT_FILE_EXTENSION } from './projectFileSchema';
export type { ProjectFileV1, ProjectSnapshot, DecodedProjectFile } from './projectFileSchema';

function header(value: unknown, expectedVersion: 1 | 2) {
  if (!isRecord(value) || value.format !== PROJECT_FORMAT) {
    throw new Error(`Not a DataForge project file: expected format "${PROJECT_FORMAT}".`);
  }
  const version = readNumber(value.version, 'version');
  if (version !== expectedVersion) {
    throw new Error(
      `Unsupported project file version ${version}. Expected ${expectedVersion} for this container.`,
    );
  }
  return {
    format: PROJECT_FORMAT,
    version: expectedVersion,
    exportedAt: readNumber(value.exportedAt, 'exportedAt'),
    project: readProject(value.project, 'project'),
  } as const;
}

function parseJson(bytes: Uint8Array, path: string, decoder: TextDecoder): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    return invalid(path, 'expected valid UTF-8 JSON');
  }
}

export function encodeProjectFile(snapshot: ProjectSnapshot, exportedAt: number): ArrayBuffer {
  validateProjectSnapshot(snapshot, exportedAt);
  const { project, examples } = snapshot;
  const encoder = new TextEncoder();
  const manifest = encoder.encode(
    JSON.stringify(
      { format: PROJECT_FORMAT, version: 2, exportedAt, exampleCount: examples.length, project },
      null,
      2,
    ) + '\n',
  );
  const lines = examples.map((row) => encoder.encode(JSON.stringify(row) + '\n'));
  const rows = new Uint8Array(lines.reduce((n, line) => n + line.length, 0));
  let offset = 0;
  for (const line of lines) {
    rows.set(line, offset);
    offset += line.length;
  }
  return writeProjectPackage(manifest, rows);
}

export function decodeProjectFile(data: ArrayBuffer): DecodedProjectFile {
  const bytes = new Uint8Array(data);
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    const value = parseJson(bytes, 'V1 file', new TextDecoder('utf-8', { fatal: true }));
    const h = header(value, 1);
    // V1 historically ignored undeclared keys on the envelope, not inside the records.
    return {
      ...h,
      examples: readExamples((value as Record<string, unknown>).examples, h.project.id),
    };
  }
  const { manifest, rows } = readProjectPackage(bytes);
  // Preserve any BOM as a character: V2 disallows it, and JSON.parse will reject it.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const value = parseJson(manifest, 'project.json', decoder);
  const h = header(value, 2);
  const record = value as Record<string, unknown>;
  const count = record.exampleCount;
  if (
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    Object.is(count, -0)
  )
    invalid('project.json.exampleCount', 'expected a nonnegative safe integer');
  for (const key of Object.keys(record)) {
    if (!['format', 'version', 'exportedAt', 'exampleCount', 'project'].includes(key))
      invalid(`project.json.${key}`, 'unexpected field');
  }
  const examples: ProjectSnapshot['examples'] = [];
  const ids = new Set<string>();
  let start = 0;
  while (start < rows.length) {
    const lf = rows.indexOf(10, start);
    const end = lf < 0 ? rows.length : lf;
    const path = `examples.jsonl line ${examples.length + 1}`;
    examples.push(
      readOwnedExample(
        parseJson(rows.subarray(start, end), path, decoder),
        path,
        h.project.id,
        ids,
      ),
    );
    start = end + 1;
  }
  if (examples.length !== count)
    invalid('project.json.exampleCount', `expected ${count} rows, read ${examples.length}`);
  return { ...h, examples };
}
