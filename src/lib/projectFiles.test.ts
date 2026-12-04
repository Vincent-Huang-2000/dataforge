import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { createExample, type Example, type Project } from '@/engine/types';
import { db, getProjectSnapshot } from '@/lib/db';
import { projectFileName } from '@/lib/projectFiles';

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

async function seed(project: Project, examples: Example[]) {
  await db.projects.add(project);
  await db.examples.bulkAdd(examples);
}

afterEach(async () => {
  await db.delete({ disableAutoOpen: false });
});

describe('project downloads', () => {
  it('reads every type from A and nothing from B', async () => {
    const a1 = e('a1', 'A', {
      messages: [{ role: 'assistant', content: '已送达。', reasoning: '先查状态。' }],
      tags: ['待复查'],
    });
    const a2 = e('a2', 'A', { type: 'rl', answer: '42', split: 'test' });
    await seed(p('A'), [a1, a2]);
    await seed(p('B'), [e('b1', 'B', { messages: [{ role: 'user', content: 'Only in B' }] })]);
    await db.settings.add({ key: 'private-setting', value: 'QA-SETTING-ONLY' });

    expect(await getProjectSnapshot('A')).toEqual({ project: p('A'), examples: [a1, a2] });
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
