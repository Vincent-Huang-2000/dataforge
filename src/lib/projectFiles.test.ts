import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectFileV1 } from '@/engine/projectFile';
import { decodeProjectFile, encodeProjectFile, type ProjectSnapshot } from '@/engine/projectFile';
import { unzipSync } from 'fflate';
import { analyzeDataset, cleanExample } from '@/engine/quality';
import {
  createExample,
  DEFAULT_CLEANING,
  type Example,
  type Job,
  type Project,
} from '@/engine/types';
import { generateSynthetic } from '@/lib/ai/generate';
import type { ChatFn } from '@/lib/ai/runner';
import { bulkAddExamples, DataForgeDB, db, getBackupSettings, getProjectSnapshot } from '@/lib/db';
import { importProjectFile, setFlagged, summarizeSnapshot } from '@/lib/mutations';
import { downloadProjectFile, projectFileName, projectForExportRoute } from '@/lib/projectFiles';
import { applyProjectCleaning, countProjectTokens, scanProject } from '@/lib/projectMaintenance';
import { undo, useUndoStore, withUndo } from '@/lib/undo';
import * as workerClient from '@/lib/workerClient';

function p(id: string): Project {
  return {
    id,
    name: '客服对话',
    description: '',
    targetModelId: null,
    datasetType: 'sft',
    createdAt: 10,
    updatedAt: 10,
  };
}

function e(id: string, projectId: string, patch: Partial<Example> = {}): Example {
  return createExample({
    id,
    projectId,
    messages: [{ role: 'user', content: '查一下订单' }],
    createdAt: 10,
    updatedAt: 10,
    ...patch,
  });
}

function f(project: Project, examples: Example[]) {
  return decodeProjectFile(encodeProjectFile({ project, examples }, 30));
}

async function seed(project: Project, examples: Example[]) {
  await db.projects.add(project);
  await db.examples.bulkAdd(examples);
}

async function confirmLocal(file: ProjectSnapshot) {
  const result = await importProjectFile(file);
  if (result.kind !== 'conflict') throw new Error('Expected an existing local project');
  return result.local;
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const reply = { content: '[{"instruction":"Question?","response":"Generated answer"}]' };

function generate(projectId: string, chatFn: ChatFn) {
  return generateSynthetic({
    projectId,
    chatFn,
    technique: 'persona',
    count: 1,
    provider: { id: 'openai', apiKey: '', enabled: true },
    model: 'test',
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  useUndoStore.getState().clear();
  await db.delete({ disableAutoOpen: false });
});

describe('project downloads', () => {
  it('waits for the new route’s project before offering its file', () => {
    const a = p('A');
    const b = p('B');
    expect(projectForExportRoute('A', a)).toEqual(a);
    expect(projectForExportRoute('B', a)).toBeUndefined();
    expect(projectForExportRoute('B', undefined)).toBeUndefined();
    expect(projectForExportRoute('B', b)).toEqual(b);
  });

  it('shares a pending download across callers, lets B finish and releases A on failure', async () => {
    await seed(p('A'), []);
    await seed(p('B'), []);
    let releaseA!: () => void;
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const writes: string[] = [];
    vi.spyOn(workerClient, 'writeProjectFile').mockImplementation(async ({ project }) => {
      writes.push(project.id);
      if (project.id === 'A') await holdA;
      throw new Error(`Could not encode ${project.id}`);
    });

    const first = downloadProjectFile('A');
    let second: Promise<void> | undefined;
    try {
      await expect(downloadProjectFile('B')).rejects.toThrow('Could not encode B');
      second = downloadProjectFile('A');
    } finally {
      releaseA();
      await Promise.allSettled([first, second]);
    }
    expect(writes.toSorted()).toEqual(['A', 'B']);

    await expect(downloadProjectFile('A')).rejects.toThrow('Could not encode A');
    expect(writes.filter((id) => id === 'A')).toHaveLength(2);
  });

  it('reads every type from A and nothing from B', async () => {
    const a1 = e('a1', 'A', {
      messages: [{ role: 'assistant', content: '已送达。', reasoning: '先查状态。' }],
      tags: ['待复查'],
    });
    const a2 = e('a2', 'A', { type: 'rl', answer: '42', split: 'test' });
    await seed(p('A'), [a1, a2]);
    await seed(p('B'), [e('b1', 'B', { messages: [{ role: 'user', content: 'Only in B' }] })]);
    await db.settings.add({ key: 'private-setting', value: 'QA-SETTING-ONLY' });

    const snapshot = await getProjectSnapshot('A');
    expect(snapshot).toEqual({ project: p('A'), examples: [a1, a2] });
    const first = encodeProjectFile(snapshot, 30);
    const contents = Object.values(unzipSync(new Uint8Array(first)))
      .map((b) => new TextDecoder().decode(b))
      .join('\n');
    expect(contents).not.toMatch(/QA-SETTING-ONLY|Only in B/);
    await setFlagged(['a1'], true);
    const next = encodeProjectFile(await getProjectSnapshot('A'), 31);
    expect(decodeProjectFile(first).examples[0].flagged).toBe(false);
    expect(decodeProjectFile(next).examples[0].flagged).toBe(true);
  });

  it('saves empty projects but not missing projects', async () => {
    await seed(p('A'), []);
    expect(await getProjectSnapshot('A')).toEqual({ project: p('A'), examples: [] });
    await expect(getProjectSnapshot('missing')).rejects.toThrow();
  });

  it('keeps readable filenames', () => {
    expect(projectFileName('客服/对话')).toBe('客服-对话.dfproject');
    expect(projectFileName('')).toBe('project.dfproject');
    expect(projectFileName('研究🧪 2026.  ')).toBe('研究🧪 2026.dfproject');
    expect(projectFileName('a<b>c:d"e\\f|g?h*i\0j\u007fk')).toBe('a-b-c-d-e-f-g-h-i-j-k.dfproject');
  });

  it('falls back for empty stems and reserved device names, even with an extension', () => {
    for (const name of ['... ', 'CON', 'nUl.json', 'COM1', 'lpt².txt']) {
      expect(projectFileName(name)).toBe('project.dfproject');
    }
    expect(projectFileName('CONversations')).toBe('CONversations.dfproject');
  });
});

describe('importProjectFile', () => {
  it.each([1, 2] as const)(
    'uses the same cancel/copy/replace boundary for V%d bytes',
    async (version) => {
      const snapshot = { project: p('A'), examples: [e('file-only', 'A', { reviewed: true })] };
      const legacy: ProjectFileV1 = {
        format: 'dataforge-project',
        version: 1,
        exportedAt: 30,
        ...snapshot,
      };
      const file = decodeProjectFile(
        version === 1
          ? new TextEncoder().encode(JSON.stringify(legacy)).buffer
          : encodeProjectFile(snapshot, 30),
      );
      await seed(p('A'), [e('local-only', 'A')]);
      const before = await getProjectSnapshot('A');
      const local = await confirmLocal(file);
      expect(await getProjectSnapshot('A')).toStrictEqual(before);
      const copy = await importProjectFile(file, { kind: 'copy' });
      if (copy.kind !== 'opened') throw new Error('expected copy');
      expect((await getProjectSnapshot(copy.projectId)).examples[0]).toMatchObject({
        reviewed: true,
        projectId: copy.projectId,
      });
      expect(await importProjectFile(file, { kind: 'replace', local })).toEqual({
        kind: 'opened',
        projectId: 'A',
      });
      expect(await getProjectSnapshot('A')).toEqual(snapshot);
    },
  );
  it('summarizes the last project or example edit, including empty files', () => {
    const project = p('A');
    const summary = { id: 'A', name: '客服对话', modifiedAt: 10, exampleCount: 0 };
    expect(summarizeSnapshot(f(project, []))).toEqual(summary);

    const examples = [e('first', 'A', { updatedAt: 21 }), e('last', 'A')];
    expect(summarizeSnapshot(f(project, examples))).toEqual({
      ...summary,
      modifiedAt: 21,
      exampleCount: 2,
    });
    expect(summarizeSnapshot(f({ ...project, updatedAt: 25 }, examples))).toEqual({
      ...summary,
      modifiedAt: 25,
      exampleCount: 2,
    });
  });

  it('opens by ID, not name, exactly once', async () => {
    await seed(p('B'), [e('b1', 'B', { updatedAt: 100 })]);
    const beforeB = await getProjectSnapshot('B');
    const file = f(p('A'), [e('a1', 'A', { updatedAt: 20, reviewed: true })]);

    const results = await Promise.all([
      importProjectFile(file),
      importProjectFile(file, { kind: 'open' }),
    ]);
    expect(results.map((r) => r.kind).sort()).toEqual(['conflict', 'opened']);
    expect(results).toContainEqual({ kind: 'opened', projectId: 'A' });
    expect(results).toContainEqual({
      kind: 'conflict',
      local: expect.objectContaining({
        id: 'A',
        name: '客服对话',
        modifiedAt: 20,
        exampleCount: 1,
      }),
    });
    expect(await getProjectSnapshot('A')).toEqual({
      project: file.project,
      examples: file.examples,
    });
    expect(await getProjectSnapshot('B')).toEqual(beforeB);
  });

  it('rejects an empty file on first open if orphaned examples still use its project ID', async () => {
    const orphan = e('local-only', 'A', { flagged: true });
    await bulkAddExamples([orphan]);

    await expect(importProjectFile(f(p('A'), []))).rejects.toThrow(/local examples.*project ID/i);
    expect(await db.projects.get('A')).toBeUndefined();
    expect(await db.examples.toArray()).toEqual([orphan]);
  });

  it('reports edits and requires a fresh decision', async () => {
    const project = { ...p('A'), name: '本机新名' };
    const marked = e('marked', 'A', { flagged: true, updatedAt: 50 });
    await seed(project, [marked]);
    const file = f({ ...p('A'), updatedAt: 80 }, [e('marked', 'A')]);
    const local = await confirmLocal(file);

    expect(local).toMatchObject({ id: 'A', name: '本机新名', modifiedAt: 50, exampleCount: 1 });
    expect(await getProjectSnapshot('A')).toEqual({ project, examples: [marked] });

    await db.examples.update(marked.id, { updatedAt: 60 });
    expect(await importProjectFile(file, { kind: 'replace', local })).toMatchObject({
      kind: 'conflict',
      local: { id: 'A', name: '本机新名', modifiedAt: 60, exampleCount: 1 },
    });
    expect(await getProjectSnapshot('A')).toEqual({
      project,
      examples: [{ ...marked, updatedAt: 60 }],
    });
  });

  it('checks the whole confirmed summary even when the timestamp matches', async () => {
    const project = { ...p('A'), updatedAt: 40 };
    const examples = [e('older', 'A')];
    await seed(project, examples);
    const file = f({ ...project, name: '文件版本' }, [e('new', 'A')]);
    const local = await confirmLocal(file);
    for (const changed of [{ id: 'B' }, { name: '旧名字' }, { exampleCount: 0 }]) {
      const result = await importProjectFile(file, {
        kind: 'replace',
        local: { ...local, ...changed },
      });
      expect(result).toEqual({ kind: 'conflict', local });
    }
    expect(await getProjectSnapshot('A')).toEqual({ project, examples });
  });

  it('requires fresh confirmation after undo even with identical visible details', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(50);
    const project = { ...p('A'), updatedAt: 100 };
    const original = e('local-only', 'A');
    await seed(project, [original]);
    await seed(p('B'), [e('other', 'B')]);
    await withUndo('Flag', [original.id], () => setFlagged([original.id], true));
    const file = f(project, []);
    const local = await confirmLocal(file);
    expect((await db.examples.get(original.id))?.flagged).toBe(true);

    expect(await undo()).toBe('Flag');
    const fresh = await importProjectFile(file, { kind: 'replace', local });
    expect(fresh.kind).toBe('conflict');
    if (fresh.kind !== 'conflict') throw new Error('The unconfirmed version was replaced');
    const visible = { id: 'A', name: project.name, modifiedAt: 100, exampleCount: 1 };
    expect(local).toMatchObject(visible);
    expect(fresh.local).toMatchObject(visible);
    expect(await getProjectSnapshot('A')).toEqual({ project, examples: [original] });

    const otherTab = new DataForgeDB();
    try {
      await otherTab.examples.update('other', { reviewed: true });
      expect(await importProjectFile(file, { kind: 'replace', local: fresh.local })).toEqual({
        kind: 'opened',
        projectId: 'A',
      });
    } finally {
      otherTab.close();
    }
    expect(await getProjectSnapshot('A')).toEqual({ project, examples: [] });
    expect((await db.examples.get('other'))?.reviewed).toBe(true);
  });

  it('detects timestamp-preserving metadata writes from a second connection and consumes a confirmation once', async () => {
    const project = p('A');
    const original = e('row', 'A', { meta: { annotation: new Map([['review', 1]]) } });
    await seed(project, [original]);
    const file = f(project, [e('row', 'A')]);
    const local = await confirmLocal(file);
    const otherTab = new DataForgeDB();
    try {
      await otherTab.examples.update('row', { meta: { annotation: new Map([['review', 2]]) } });
    } finally {
      otherTab.close();
    }
    const fresh = await importProjectFile(file, { kind: 'replace', local });
    expect(fresh.kind).toBe('conflict');
    if (fresh.kind !== 'conflict') throw new Error('The newer annotation was lost');
    expect((await db.examples.get('row'))?.meta.annotation).toEqual(new Map([['review', 2]]));

    const replace = () => importProjectFile(file, { kind: 'replace', local: fresh.local });
    const results = await Promise.all([replace(), replace()]);
    expect(results.map(({ kind }) => kind).sort()).toEqual(['conflict', 'opened']);
    expect(await getProjectSnapshot('A')).toEqual({ project, examples: file.examples });
  });

  it('opens pre-token records without a migration and keeps local bookkeeping out of both formats', async () => {
    const project = p('__proto__');
    const row = e('row', project.id);
    await db.open();
    // Previous versions used these same stores and wrote no companion settings.
    const tx = db.backendDB().transaction(['projects', 'examples'], 'readwrite');
    tx.objectStore('projects').add(project);
    tx.objectStore('examples').add(row);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    const file = f(project, []);
    const local = await confirmLocal(file);
    expect(await db.settings.count()).toBe(0);
    await db.examples.update(row.id, { reviewed: true });
    const fresh = await importProjectFile(file, { kind: 'replace', local });
    expect(fresh.kind).toBe('conflict');
    if (fresh.kind !== 'conflict') throw new Error('Lost the first edit of an older record');
    expect(await importProjectFile(file, { kind: 'replace', local: fresh.local })).toEqual({
      kind: 'opened',
      projectId: project.id,
    });
    expect(await getProjectSnapshot(project.id)).toEqual({ project, examples: [] });

    const setting = { key: 'theme', value: 'dark' };
    await db.settings.bulkPut([setting, { key: 'hf-token', value: 'private' }]);
    expect(await getBackupSettings()).toEqual([setting]);
  });

  it('keeps the V2 backup merge permissive for old examples without an owner', async () => {
    const { projectId: _omitted, ...legacy } = e('old', 'A');
    // V2 restore accepts records with a string primary key, including incomplete ones.
    await db.table('examples').bulkPut([legacy]);
    expect(await db.examples.get('old')).toEqual(legacy);
  });

  it('asks to reopen the file if the confirmed project disappeared', async () => {
    await seed(p('A'), []);
    const file = f(p('A'), [e('a1', 'A')]);
    const local = await confirmLocal(file);
    await db.projects.delete('A');

    await expect(importProjectFile(file, { kind: 'replace', local })).rejects.toThrow(/open/i);
    expect(await db.projects.get('A')).toBeUndefined();
    expect(await db.examples.count()).toBe(0);
  });

  it('replaces the entire set, even when empty', async () => {
    await seed(p('A'), [e('local-only', 'A'), e('shared', 'A', { flagged: true, updatedAt: 60 })]);
    await seed(p('B'), [e('untouched', 'B')]);
    const beforeB = await getProjectSnapshot('B');
    const oldVersion = { ...p('A'), name: '文件版本', description: '旧标注', updatedAt: 8 };
    for (const examples of [[e('shared', 'A', { flagged: false, tags: ['旧标签'] })], []]) {
      const file = f(oldVersion, examples);
      const local = await confirmLocal(file);
      expect(await importProjectFile(file, { kind: 'replace', local })).toEqual({
        kind: 'opened',
        projectId: 'A',
      });
      expect(await getProjectSnapshot('A')).toEqual({
        project: file.project,
        examples: file.examples,
      });
      expect(await getProjectSnapshot('B')).toEqual(beforeB);
    }
  });

  it('keeps copies independent', async () => {
    const source = e('s', 'A', {
      messages: [
        { role: 'user', content: 's' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 's', name: 'lookup', arguments: '{"id":"s"}' }],
        },
        { role: 'tool', toolCallId: 's', content: 's' },
      ],
      meta: { sourceExampleId: 'local-only', duplicatedFrom: { custom: 's' } },
      updatedAt: 18,
    });
    const derived = e('d', 'A', {
      type: 'preference',
      chosen: [{ role: 'assistant', content: 's' }],
      rejected: [{ role: 'assistant', content: '' }],
      meta: {
        sourceExampleId: 's',
        duplicatedFrom: 's',
        customId: 's',
        nested: { duplicatedFrom: 's' },
      },
      tags: ['待复查'],
      createdAt: 14,
      updatedAt: 20,
    });
    await seed({ ...p('A'), name: '本机新名' }, [source, derived, e('local-only', 'A')]);
    await seed({ ...p('B'), name: '客服对话 (copy 3)' }, []);
    const beforeA = await getProjectSnapshot('A');
    const originalIds = beforeA.examples.map((row) => row.id);
    // The derived row comes first: its source must already have a new ID.
    const file = f(
      { ...p('A'), description: '文件说明', targetModelId: 'from-file', datasetType: 'preference' },
      [derived, source],
    );
    const originalFile = structuredClone(file);
    vi.spyOn(Date, 'now').mockReturnValue(100);

    const results = await Promise.all([
      importProjectFile(file, { kind: 'copy' }),
      importProjectFile(file, { kind: 'copy' }),
    ]);
    const copies = await Promise.all(
      results.map((result) => {
        if (result.kind !== 'opened') throw new Error('Copy returned a conflict');
        return getProjectSnapshot(result.projectId);
      }),
    );
    const names = new Set(copies.map(({ project }) => project.name));
    expect(names).toEqual(new Set(['客服对话 (copy)', '客服对话 (copy 2)']));
    expect(new Set(['A', ...copies.map(({ project }) => project.id)]).size).toBe(3);
    const copyIds = copies.flatMap(({ examples }) => examples.map((row) => row.id));
    expect(new Set(copyIds).size).toBe(4);
    expect(copyIds.some((id) => originalIds.includes(id))).toBe(false);
    for (const { project, examples } of copies) {
      expect(project).toEqual({
        ...file.project,
        id: project.id,
        name: project.name,
        createdAt: 100,
        updatedAt: 100,
      });
      expect(examples).toHaveLength(2);
      const copy = examples.find((row) => row.type === 'sft')!;
      const pair = examples.find((row) => row.type === 'preference')!;
      expect(copy).toEqual({ ...source, id: copy.id, projectId: project.id });
      expect(pair).toEqual({
        ...derived,
        id: pair.id,
        projectId: project.id,
        meta: { ...derived.meta, sourceExampleId: copy.id, duplicatedFrom: copy.id },
      });
    }
    const editedId = copies[0].examples[0].id;
    await setFlagged([editedId], true);
    expect((await db.examples.get(editedId))?.flagged).toBe(true);
    expect(await getProjectSnapshot(copies[1].project.id)).toEqual(copies[1]);
    expect(await getProjectSnapshot('A')).toEqual(beforeA);
    expect(file).toEqual(originalFile);
  });

  it('does not replace while a target job is active', async () => {
    await seed(p('A'), [e('local-only', 'A')]);
    await seed(p('B'), []);
    const beforeA = await getProjectSnapshot('A');
    const file = f({ ...p('A'), name: '文件版本' }, []);
    const local = await confirmLocal(file);
    const job: Job = {
      id: 'job-A',
      projectId: 'A',
      kind: 'enhance',
      status: 'running',
      progress: 0,
      detail: '',
      total: 1,
      done: 0,
      failed: 0,
      createdAt: 10,
      updatedAt: 10,
      params: {},
    };
    const otherJob = { ...job, id: 'job-B', projectId: 'B' };
    await db.jobs.bulkAdd([job, otherJob]);

    for (const status of ['pending', 'running'] as const) {
      await db.jobs.update(job.id, { status });
      await expect(importProjectFile(file, { kind: 'replace', local })).rejects.toThrow(/job/i);
      expect(await getProjectSnapshot('A')).toEqual(beforeA);
    }
    expect(await importProjectFile(file, { kind: 'copy' })).toMatchObject({ kind: 'opened' });
    expect(await getProjectSnapshot('A')).toEqual(beforeA);
    await db.jobs.update(job.id, { status: 'completed' });

    expect(await importProjectFile(file, { kind: 'replace', local })).toEqual({
      kind: 'opened',
      projectId: 'A',
    });
    expect(await getProjectSnapshot('A')).toEqual({ project: file.project, examples: [] });
    expect(await db.jobs.toArray()).toEqual([{ ...job, status: 'completed' }, otherJob]);
  });

  it('does not insert a held generation response after Dismiss and an accepted empty restore', async () => {
    await seed(p('A'), [e('old', 'A')]);
    await seed(p('B'), []);
    const file = f(p('A'), []);
    const local = await confirmLocal(file);
    const entered = gate();
    const resume = gate();
    const handle = generate('A', async () => {
      entered.release();
      await resume.promise;
      return reply;
    });
    try {
      await entered.promise;
      // The indicator dismisses the persisted job without aborting the transport.
      const otherTab = new DataForgeDB();
      try {
        await otherTab.jobs.update(handle.jobId, { status: 'cancelled', updatedAt: Date.now() });
      } finally {
        otherTab.close();
      }
      expect(await importProjectFile(file, { kind: 'replace', local })).toEqual({
        kind: 'opened',
        projectId: 'A',
      });
      expect(await generate('B', async () => reply).promise).toMatchObject({ done: 1 });
    } finally {
      resume.release();
      await handle.promise;
    }
    expect(await getProjectSnapshot('A')).toEqual({ project: file.project, examples: [] });
    expect((await getProjectSnapshot('B')).examples).toHaveLength(1);
    expect(await generate('A', async () => reply).promise).toMatchObject({ done: 1 });
  });

  it.each(['clean', 'scan', 'tokens'] as const)(
    'discards held %s results after replacement',
    async (operation) => {
      await seed(p('A'), [e('shared', 'A', { messages: [{ role: 'user', content: '  old  ' }] })]);
      const rows =
        operation === 'clean' ? [] : [e('shared', 'A', { tokenCount: 17, qualityScore: 73 })];
      const file = f(p('A'), rows);
      const local = await confirmLocal(file);
      const entered = gate();
      const resume = gate();
      const hold = async () => {
        entered.release();
        await resume.promise;
      };
      vi.spyOn(workerClient, 'cleanExamples').mockImplementation(async (examples, opts) => {
        await hold();
        return examples.map((row) => cleanExample(row, opts));
      });
      vi.spyOn(workerClient, 'analyzeExamples').mockImplementation(async (examples) => {
        await hold();
        return analyzeDataset(examples);
      });
      vi.spyOn(workerClient, 'countTokensFor').mockImplementation(async () => {
        await hold();
        return [99];
      });
      const work =
        operation === 'clean'
          ? applyProjectCleaning('A', DEFAULT_CLEANING, () => {})
          : operation === 'scan'
            ? scanProject(
                'A',
                undefined,
                () => {},
                () => {},
              )
            : countProjectTokens('A', ['shared'], () => {});
      try {
        await entered.promise;
        expect(await importProjectFile(file, { kind: 'replace', local })).toEqual({
          kind: 'opened',
          projectId: 'A',
        });
      } finally {
        resume.release();
        await Promise.allSettled([work]);
      }
      expect(await getProjectSnapshot('A')).toEqual({ project: file.project, examples: rows });
      await expect(work).rejects.toThrow(/project.*replaced/i);
    },
  );

  it('lets a genuine writer finish after an ordinary edit and a rolled-back replacement', async () => {
    await seed(p('A'), [e('old', 'A')]);
    await seed(p('B'), [e('foreign', 'B')]);
    const entered = gate();
    const resume = gate();
    const handle = generate('A', async () => {
      entered.release();
      await resume.promise;
      return reply;
    });
    try {
      await entered.promise;
      await db.jobs.update(handle.jobId, { status: 'cancelled' });
      await setFlagged(['old'], true);
      const file = f(p('A'), [e('foreign', 'A')]);
      const local = await confirmLocal(file);
      await expect(importProjectFile(file, { kind: 'replace', local })).rejects.toThrow(
        /example ID/i,
      );
    } finally {
      resume.release();
      await handle.promise;
    }
    expect(await handle.promise).toMatchObject({ done: 1, status: 'completed' });
    expect((await getProjectSnapshot('A')).examples).toHaveLength(2);
    expect((await db.examples.get('old'))?.flagged).toBe(true);

    vi.spyOn(workerClient, 'cleanExamples').mockRejectedValueOnce(new Error('Worker failed'));
    await expect(applyProjectCleaning('A', DEFAULT_CLEANING, () => {})).rejects.toThrow(
      'Worker failed',
    );
    const empty = f(p('A'), []);
    expect(
      await importProjectFile(empty, { kind: 'replace', local: await confirmLocal(empty) }),
    ).toEqual({ kind: 'opened', projectId: 'A' });
  });

  it('rolls back replacement if an incoming example ID belongs to B', async () => {
    await seed(p('A'), [e('local-only', 'A')]);
    await seed(p('B'), [e('owned-by-B', 'B')]);
    const beforeA = await getProjectSnapshot('A');
    const beforeB = await getProjectSnapshot('B');
    const file = f({ ...p('A'), name: '文件版本' }, [e('new-in-A', 'A'), e('owned-by-B', 'A')]);

    const local = await confirmLocal(file);
    await expect(importProjectFile(file, { kind: 'replace', local })).rejects.toThrow(
      /example ID.*local data is unchanged.*keep both/i,
    );
    expect(await getProjectSnapshot('A')).toEqual(beforeA);
    expect(await getProjectSnapshot('B')).toEqual(beforeB);
  });

  it('does not take another project’s example ID on first open', async () => {
    await seed(p('B'), [e('owned-by-B', 'B')]);
    const beforeB = await getProjectSnapshot('B');
    const file = f(p('A'), [e('new-in-A', 'A'), e('owned-by-B', 'A')]);

    await expect(importProjectFile(file)).rejects.toThrow(
      /example ID.*local data is unchanged.*browser profile/i,
    );
    expect(await db.projects.get('A')).toBeUndefined();
    expect(await db.examples.get('new-in-A')).toBeUndefined();
    expect(await getProjectSnapshot('B')).toEqual(beforeB);
  });

  it('rolls back on quota failure after a successful batch', async () => {
    await seed(p('A'), [e('local-only', 'A')]);
    const beforeA = await getProjectSnapshot('A');
    const examples = Array.from({ length: 5001 }, (_, i) => e(`incoming-${i}`, 'A'));
    const file = f({ ...p('A'), name: '文件版本' }, examples);
    const bulkAdd = db.examples.bulkAdd.bind(db.examples);
    const quota = new DOMException('Out of space', 'QuotaExceededError');
    vi.spyOn(db.examples, 'bulkAdd').mockImplementationOnce(bulkAdd).mockRejectedValueOnce(quota);

    const local = await confirmLocal(file);
    await expect(importProjectFile(file, { kind: 'replace', local })).rejects.toMatchObject({
      name: 'QuotaExceededError',
    });
    expect(await getProjectSnapshot('A')).toEqual(beforeA);
    expect(await confirmLocal(file)).toEqual(local);
  });

  it('leaves no project after quota failure on first open', async () => {
    const file = f(p('A'), [e('incoming', 'A')]);
    const quota = new DOMException('Out of space', 'QuotaExceededError');
    vi.spyOn(db.examples, 'bulkAdd').mockRejectedValueOnce(quota);

    await expect(importProjectFile(file)).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await db.projects.get('A')).toBeUndefined();
    expect(await db.examples.count()).toBe(0);
  });

  it('preserves mixed batch errors when a key collision coincides with a quota failure', async () => {
    const file = f(p('A'), [e('a1', 'A'), e('a2', 'A')]);
    const failure = new Dexie.BulkError('Example batch failed', {
      0: new DOMException('ID in use', 'ConstraintError'),
      1: new DOMException('Out of space', 'QuotaExceededError'),
    });
    vi.spyOn(db.examples, 'bulkAdd').mockRejectedValueOnce(failure);

    await expect(importProjectFile(file)).rejects.toBe(failure);
    expect(await db.projects.get('A')).toBeUndefined();
  });
});
