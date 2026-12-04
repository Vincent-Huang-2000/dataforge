import { expose } from 'comlink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeProjectFile } from '@/engine/projectFile';
import { createExample } from '@/engine/types';
import type { Example, ImportResult, Project } from '@/engine/types';
import {
  importFileToProject,
  mergeParseErrors,
  terminateEngineWorker,
  writeProjectFile,
} from '@/lib/workerClient';
import { engineWorkerApi } from '@/workers/engine.worker';

/** Minimal ImportResult fixture. */
function importResult(errors: string[]): ImportResult {
  return {
    examples: [],
    schema: {
      format: 'openai-messages',
      confidence: 1,
      fieldMapping: {},
      sampleCount: 0,
      warnings: [],
    },
    skipped: 0,
    errors,
  };
}

describe('mergeParseErrors', () => {
  it('returns the input unchanged when there are no parse errors', () => {
    const result = importResult(['convert error']);
    expect(mergeParseErrors(result)).toBe(result);
    expect(mergeParseErrors(result, [])).toBe(result);
  });

  it('prepends parse errors before conversion errors', () => {
    const result = importResult(['convert error']);
    const merged = mergeParseErrors(result, ['line 3: bad JSON', 'line 9: bad JSON']);
    expect(merged.errors).toEqual(['line 3: bad JSON', 'line 9: bad JSON', 'convert error']);
  });

  it('never mutates the input result', () => {
    const result = importResult(['convert error']);
    const merged = mergeParseErrors(result, ['parse error']);
    expect(merged).not.toBe(result);
    expect(result.errors).toEqual(['convert error']);
    // Non-error fields are carried over untouched.
    expect(merged.schema).toBe(result.schema);
    expect(merged.examples).toBe(result.examples);
    expect(merged.skipped).toBe(0);
  });
});

describe('importFileToProject', () => {
  it('directs project files to Home before row conversion', async () => {
    await expect(importFileToProject(new File([], '客服.DFPROJECT'), 'A')).rejects.toThrow(
      'Open project files from Home → Open file.',
    );
  });
});

describe('writeProjectFile', () => {
  const project: Project = {
    id: 'A',
    name: '客服对话',
    description: '',
    targetModelId: null,
    datasetType: 'sft',
    createdAt: 10,
    updatedAt: 10,
  };
  const row = createExample({
    id: 'a',
    projectId: 'A',
    messages: [],
    createdAt: 10,
    updatedAt: 10,
  });

  // Exercise the real structured clone performed by postMessage in both directions.
  beforeEach(() => {
    vi.stubGlobal('Worker', function Worker() {
      const { port1, port2 } = new MessageChannel();
      expose(engineWorkerApi, port2);
      return Object.assign(port1, {
        terminate() {
          port1.close();
          port2.close();
        },
      });
    });
  });

  afterEach(() => {
    terminateEngineWorker();
    vi.unstubAllGlobals();
  });

  const invalidFields: [string, Partial<Example>][] = [
    ['meta', { meta: { [Symbol('private')]: 1 } }],
    ['meta.source.score', { meta: { source: { score: () => 1 } } }],
    ['tools[0].parameters', { tools: [{ name: 'f', parameters: { [Symbol('private')]: 1 } }] }],
    [
      'tools[0].parameters.properties.score',
      { tools: [{ name: 'f', parameters: { properties: { score: () => 1 } } }] },
    ],
  ];
  it.each(invalidFields)('reports invalid %s before cloning', async (path, patch) => {
    const examples = [row, { ...row, id: 'b', ...patch }];
    await expect(writeProjectFile({ project, examples }, 30)).rejects.toThrow(
      `examples[1].${path}`,
    );
  });

  it('preserves arbitrary JSON keys inside metadata and tool parameters', async () => {
    const meta = { settings: { source: '原文' } };
    const tools = [{ name: 'f', parameters: { properties: { settings: { default: false } } } }];
    const examples = [{ ...row, meta, tools }];
    const saved = decodeProjectFile(await writeProjectFile({ project, examples }, 30));
    expect(saved.examples[0].meta).toStrictEqual(meta);
    expect(saved.examples[0].tools).toStrictEqual(tools);
  });

  it('reports tool parameters hidden behind a non-enumerable tools field', async () => {
    const example = { ...row, tools: [{ name: 'f', parameters: { type: 'object' } }] };
    Object.defineProperty(example, 'tools', { enumerable: false });
    await expect(writeProjectFile({ project, examples: [example] }, 30)).rejects.toThrow(
      'examples[0].tools',
    );
  });

  it('identifies an undeclared uncloneable message field when the worker cannot receive it', async () => {
    const message = { role: 'assistant' as const, content: 'yes', legacyHook: () => false };
    const examples = [{ ...row, chosen: [message] }];
    await expect(writeProjectFile({ project, examples }, 30)).rejects.toThrow(
      'examples[0].chosen[0].legacyHook',
    );
  });
});
