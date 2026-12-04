/**
 * Native single-project archive: preserve the saved model, including drafts.
 * No DOM, no React — safe in Web Workers and Node (vitest).
 */
import { isRecord } from '@/engine/detection';
import { DATASET_TYPES, SPLITS } from '@/engine/types';
import type {
  Example,
  Message,
  Project,
  QualityIssue,
  ToolCall,
  ToolDefinition,
} from '@/engine/types';

export type ProjectSnapshot = { project: Project; examples: Example[] };
export type ProjectFileV1 = ProjectSnapshot & {
  format: 'dataforge-project';
  version: 1;
  exportedAt: number;
};

export const PROJECT_FILE_EXTENSION = '.dfproject';
const FORMAT = 'dataforge-project';

export function isProjectFileName(name: string): boolean {
  return name.toLowerCase().endsWith(PROJECT_FILE_EXTENSION);
}

type Reader<T> = (value: unknown, path: string) => T;

function invalid(path: string, reason: string): never {
  throw new Error(`Invalid project file at ${path}: ${reason}.`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype) return true;
  if (prototype !== null) return false;
  // JSON.rawJSON wrappers also have a null prototype, but stringify as their payload.
  return !('isRawJSON' in JSON && typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(value));
}

function readDataProperty(parent: object, key: string, path: string): unknown {
  const property = Object.getOwnPropertyDescriptor(parent, key);
  if (!property) return undefined;
  if (!property.enumerable || !('value' in property)) {
    invalid(path, 'expected an enumerable data property');
  }
  return property.value;
}

/** Validate in place so large archives don't need a second tree of rows/messages. */
function objectOf<T extends object>(fields: { [K in keyof T]-?: Reader<T[K]> }): Reader<T> {
  const entries = Object.entries<Reader<unknown>>(fields);
  return (value, path) => {
    if (!isPlainRecord(value)) invalid(path, 'expected an object');
    for (const key of Reflect.ownKeys(value)) {
      if (!Object.hasOwn(fields, key)) invalid(`${path}.${String(key)}`, 'unexpected V1 field');
    }
    for (const [key, read] of entries) {
      const fieldPath = `${path}.${key}`;
      read(readDataProperty(value, key, fieldPath), fieldPath);
    }
    return value as T;
  };
}

function arrayOf<T>(read: Reader<T>): Reader<T[]> {
  return (value, path) => {
    if (!Array.isArray(value)) invalid(path, 'expected an array');
    for (let i = 0; i < value.length; i++) read(value[i], `${path}[${i}]`);
    return value;
  };
}

function optional<T>(read: Reader<T>): Reader<T | undefined> {
  return (value, path) => (value === undefined ? undefined : read(value, path));
}

function nullable<T>(read: Reader<T>): Reader<T | null> {
  return (value, path) => (value === null ? null : read(value, path));
}

function oneOf<const T extends string | number>(choices: readonly T[]): Reader<T> {
  return (value, path) => {
    const choice = choices.find((item) => Object.is(item, value));
    if (choice === undefined) invalid(path, `expected one of ${choices.join(', ')}`);
    return choice;
  };
}

const readString: Reader<string> = (value, path) => {
  if (typeof value !== 'string') invalid(path, 'expected a string');
  return value;
};

const readId: Reader<string> = (value, path) => {
  const id = readString(value, path);
  if (!id.trim()) invalid(path, 'expected a nonempty ID');
  return id;
};

const readBoolean: Reader<boolean> = (value, path) => {
  if (typeof value !== 'boolean') invalid(path, 'expected a boolean');
  return value;
};

const readNumber: Reader<number> = (value, path) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalid(path, 'expected a finite number');
  }
  if (Object.is(value, -0)) invalid(path, 'negative zero would be saved as zero');
  return value;
};

function checkJsonProperty(
  parent: object,
  key: string,
  path: string,
  ancestors: Set<object>,
): void {
  checkJsonValue(readDataProperty(parent, key, path), path, ancestors);
}

/** JSON.stringify alone drops undefined, invokes toJSON, turns NaN/holes into null, etc. */
function checkJsonValue(value: unknown, path: string, ancestors: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    readNumber(value, path);
    return;
  }
  if (!Array.isArray(value) && !isPlainRecord(value)) invalid(path, 'expected a JSON value');
  if (ancestors.has(value)) invalid(path, 'circular reference');
  ancestors.add(value);
  if (Array.isArray(value)) {
    // A dense JSON array has one own key per index plus the built-in length.
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1
    ) {
      invalid(path, 'expected a JSON array without holes or extra properties');
    }
    for (let i = 0; i < value.length; i++) {
      checkJsonProperty(value, String(i), `${path}[${i}]`, ancestors);
    }
  } else {
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') invalid(path, 'JSON object keys must be strings');
      checkJsonProperty(value, key, `${path}.${key}`, ancestors);
    }
  }
  ancestors.delete(value);
}

const readJsonRecord: Reader<Record<string, unknown>> = (value, path) => {
  if (!isPlainRecord(value)) invalid(path, 'expected a JSON object');
  checkJsonValue(value, path, new Set());
  return value;
};

/** Check opaque fields before postMessage can drop keys, invoke getters, or fail without a path. */
export function validateProjectFileMetadata(examples: readonly Example[]): void {
  if (!Array.isArray(examples)) invalid('examples', 'expected an array');
  const ancestors = new Set<object>();
  for (let i = 0; i < examples.length; i++) {
    const path = `examples[${i}]`;
    const example = readDataProperty(examples, String(i), path);
    if (!isPlainRecord(example)) invalid(path, 'expected an object');
    checkJsonProperty(example, 'meta', `${path}.meta`, ancestors);
    const tools = readDataProperty(example, 'tools', `${path}.tools`);
    if (tools === undefined) continue;
    if (!Array.isArray(tools)) invalid(`${path}.tools`, 'expected an array');
    for (let j = 0; j < tools.length; j++) {
      const toolPath = `${path}.tools[${j}]`;
      const tool = readDataProperty(tools, String(j), toolPath);
      if (!isPlainRecord(tool)) invalid(toolPath, 'expected an object');
      checkJsonProperty(tool, 'parameters', `${toolPath}.parameters`, ancestors);
    }
  }
}

const readDatasetType = oneOf(DATASET_TYPES);
const readProject = objectOf<Project>({
  id: readId,
  name: readString,
  description: readString,
  targetModelId: nullable(readString),
  datasetType: readDatasetType,
  createdAt: readNumber,
  updatedAt: readNumber,
});

const readToolCall = objectOf<ToolCall>({
  id: readString,
  name: readString,
  arguments: readString,
});
const readMessages = arrayOf(
  objectOf<Message>({
    role: oneOf(['system', 'developer', 'user', 'assistant', 'tool']),
    content: readString,
    reasoning: optional(readString),
    toolCalls: optional(arrayOf(readToolCall)),
    toolCallId: optional(readString),
    name: optional(readString),
    weight: optional(oneOf([0, 1])),
  }),
);

const readTool = objectOf<ToolDefinition>({
  name: readString,
  description: optional(readString),
  parameters: readJsonRecord,
});

const readIssue = objectOf<QualityIssue>({
  type: oneOf([
    'empty_field',
    'missing_role',
    'invalid_role',
    'duplicate',
    'near_duplicate',
    'too_short',
    'too_long',
    'context_overflow',
    'refusal_pattern',
    'pii_detected',
    'encoding_error',
    'imbalanced_ratio',
    'special_token_conflict',
    'malformed_tool_call',
    'orphan_tool_result',
    'benchmark_contamination',
    'incoherent_turn_order',
  ]),
  severity: oneOf(['critical', 'high', 'medium', 'low']),
  message: readString,
  messageIndex: optional(readNumber),
  field: optional(oneOf(['messages', 'chosen', 'rejected', 'completion'])),
  autoFixable: readBoolean,
});

const readExample = objectOf<Example>({
  id: readId,
  projectId: readId,
  type: readDatasetType,
  messages: readMessages,
  chosen: optional(readMessages),
  rejected: optional(readMessages),
  completion: optional(readMessages),
  label: optional(readBoolean),
  answer: optional(readString),
  tools: optional(arrayOf(readTool)),
  split: oneOf(SPLITS),
  tags: arrayOf(readString),
  flagged: readBoolean,
  reviewed: readBoolean,
  qualityScore: nullable(readNumber),
  qualityIssues: arrayOf(readIssue),
  tokenCount: nullable(readNumber),
  createdAt: readNumber,
  updatedAt: readNumber,
  meta: readJsonRecord,
});

function validateFile(value: unknown): ProjectFileV1 {
  if (!isRecord(value) || value.format !== FORMAT) {
    throw new Error(`Not a DataForge project file: expected format "${FORMAT}".`);
  }
  const version = readNumber(value.version, 'version');
  if (version !== 1) {
    throw new Error(`Unsupported project file version ${version}. Expected version 1.`);
  }

  const exportedAt = readNumber(value.exportedAt, 'exportedAt');
  const project = readProject(value.project, 'project');
  const examples = value.examples;
  if (!Array.isArray(examples)) invalid('examples', 'expected an array');
  const ids = new Set<string>();
  for (let i = 0; i < examples.length; i++) {
    const path = `examples[${i}]`;
    const example = readExample(examples[i], path);
    if (example.projectId !== project.id) invalid(`${path}.projectId`, 'must match project.id');
    if (ids.has(example.id)) invalid(`${path}.id`, 'duplicate example ID');
    ids.add(example.id);
  }
  return { format: FORMAT, version, exportedAt, project, examples };
}

export function validateProjectSnapshot(
  snapshot: ProjectSnapshot,
  exportedAt: number,
): ProjectFileV1 {
  return validateFile({
    format: FORMAT,
    version: 1,
    exportedAt,
    project: snapshot.project,
    examples: snapshot.examples,
  });
}

export function encodeProjectFile(snapshot: ProjectSnapshot, exportedAt: number): ArrayBuffer {
  const file = validateProjectSnapshot(snapshot, exportedAt);
  return new TextEncoder().encode(JSON.stringify(file)).buffer;
}

export function decodeProjectFile(data: ArrayBuffer): ProjectFileV1 {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    throw new Error('Invalid project file: expected UTF-8 JSON.');
  }
  return validateFile(value);
}
