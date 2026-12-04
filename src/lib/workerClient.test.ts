import { expose } from 'comlink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeProjectFile } from '@/engine/projectFile';
import { createExample } from '@/engine/types';
import type { Example, ImportResult, Project } from '@/engine/types';
import {
  importFileToProject,
  mergeParseErrors,
  readProjectFile,
  writeProjectFile,
} from '@/lib/workerClient';
import { projectFileWorkerApi } from '@/workers/projectFile.worker';
import { terminateProjectFileWorker } from '@/lib/projectFileClient';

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
  let lastPort: MessagePort;
  let failStartup: boolean;
  let ignoreStartup: boolean;
  let holdEncode: (() => void) | undefined;
  beforeEach(() => {
    failStartup = false;
    ignoreStartup = false;
    holdEncode = undefined;
    vi.stubGlobal('Worker', function Worker() {
      const { port1, port2 } = new MessageChannel();
      lastPort = port1;
      if (failStartup) queueMicrotask(() => port1.dispatchEvent(new Event('error')));
      else if (!ignoreStartup) {
        port2.addEventListener('message', (event) => {
          if (holdEncode && event.data.path?.[0] === 'encodeProjectFile') {
            event.stopImmediatePropagation();
            holdEncode();
          }
        });
        expose(projectFileWorkerApi, port2);
      }
      return Object.assign(port1, {
        terminate() {
          port1.close();
          port2.close();
        },
      });
    });
  });

  afterEach(() => {
    terminateProjectFileWorker();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('transfers both binary buffers rather than copying them', async () => {
    let outgoing!: ArrayBuffer;
    const encode = projectFileWorkerApi.encodeProjectFile;
    vi.spyOn(projectFileWorkerApi, 'encodeProjectFile').mockImplementation(
      (...args) => (outgoing = encode(...args)),
    );
    const data = await writeProjectFile({ project, examples: [row] }, 30);
    expect(outgoing.byteLength).toBe(0);
    const file = new File([], 'A.dfproject');
    vi.spyOn(file, 'arrayBuffer').mockResolvedValue(data);
    expect((await readProjectFile(file)).examples[0].id).toBe('a');
    expect(data.byteLength).toBe(0);
  });

  it('rejects failed startup and in-flight calls, then creates a fresh endpoint', async () => {
    failStartup = true;
    await expect(writeProjectFile({ project, examples: [] }, 30)).rejects.toThrow(/worker/i);
    failStartup = false;
    await writeProjectFile({ project, examples: [] }, 30);
    const entered = new Promise<void>((resolve) => {
      holdEncode = resolve;
    });
    const work = writeProjectFile({ project, examples: [] }, 30);
    await entered;
    holdEncode = undefined;
    lastPort.dispatchEvent(new Event('messageerror'));
    await expect(work).rejects.toThrow(/worker/i);
    expect((await writeProjectFile({ project, examples: [] }, 30)).byteLength).toBeGreaterThan(0);
  });

  it('releases callers when a worker never acknowledges startup', async () => {
    vi.useFakeTimers();
    ignoreStartup = true;
    const rejection = expect(writeProjectFile({ project, examples: [] }, 30)).rejects.toThrow(
      /did not start/i,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;
    vi.useRealTimers();
    ignoreStartup = false;
    expect((await writeProjectFile({ project, examples: [] }, 30)).byteLength).toBeGreaterThan(0);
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
