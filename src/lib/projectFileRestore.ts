/** Restore a validated native project file without touching other projects or restamping rows. */
import Dexie from 'dexie';
import type { ProjectFileV1, ProjectSnapshot } from '@/engine/projectFile';
import type { Example, Project } from '@/engine/types';
import { db, getProjectExampleCount } from '@/lib/db';
import { newLocalToken, projectChangeKey, projectGenerationKey } from '@/lib/projectChanges';

export interface ProjectFileSummary {
  id: string;
  name: string;
  modifiedAt: number;
  exampleCount: number;
}

export interface LocalProjectFileSummary extends ProjectFileSummary {
  /** Browser-local witness; older projects without a token start at null. */
  changeToken: string | null;
}

export type ProjectFileChoice =
  { kind: 'open' } | { kind: 'copy' } | { kind: 'replace'; local: LocalProjectFileSummary };

type ImportResult =
  { kind: 'opened'; projectId: string } | { kind: 'conflict'; local: LocalProjectFileSummary };

const BATCH_SIZE = 5000;

export function summarizeSnapshot({ project, examples }: ProjectSnapshot): ProjectFileSummary {
  let modifiedAt = project.updatedAt;
  for (const example of examples) modifiedAt = Math.max(modifiedAt, example.updatedAt);
  return { id: project.id, name: project.name, modifiedAt, exampleCount: examples.length };
}

async function localSummary({ id, name, updatedAt }: Project): Promise<LocalProjectFileSummary> {
  const [exampleCount, latestKey, token] = await Promise.all([
    getProjectExampleCount(id),
    db.examples.where('[projectId+updatedAt]').between([id, -Infinity], [id, Infinity]).lastKey(),
    db.settings.get(projectChangeKey(id)),
  ]);
  // The compound index supplies [projectId, updatedAt] without loading message bodies.
  const latestExampleAt = (latestKey as [string, number] | undefined)?.[1] ?? updatedAt;
  return {
    id,
    name,
    modifiedAt: Math.max(updatedAt, latestExampleAt),
    exampleCount,
    changeToken: typeof token?.value === 'string' ? token.value : null,
  };
}

function sameSummary(
  current: LocalProjectFileSummary,
  confirmed: LocalProjectFileSummary,
): boolean {
  return (
    current.id === confirmed.id &&
    current.name === confirmed.name &&
    current.modifiedAt === confirmed.modifiedAt &&
    current.exampleCount === confirmed.exampleCount &&
    current.changeToken === confirmed.changeToken
  );
}

async function addExamples(
  examples: Example[],
  copy?: (example: Example) => Example,
): Promise<void> {
  for (let start = 0; start < examples.length; start += BATCH_SIZE) {
    const batch = examples.slice(start, start + BATCH_SIZE);
    // IDs are global: add, never put. A collision aborts the surrounding transaction.
    try {
      await db.examples.bulkAdd(copy ? batch.map(copy) : batch);
    } catch (error) {
      if (
        error instanceof Dexie.BulkError &&
        error.failures.length > 0 &&
        error.failures.every((failure) => failure.name === 'ConstraintError')
      ) {
        throw new Error(
          'An incoming example ID is already in use locally. Your local data is unchanged. ' +
            'Choose Keep both if offered, or open the file in a different browser profile.',
          { cause: error },
        );
      }
      throw error;
    }
  }
}

async function copyProject({ project, examples }: ProjectSnapshot): Promise<string> {
  const names = new Set((await db.projects.toArray()).map(({ name }) => name));
  let name = `${project.name} (copy)`;
  for (let suffix = 2; names.has(name); suffix++) {
    name = `${project.name} (copy ${suffix})`;
  }

  const projectId = crypto.randomUUID();
  const copyIds = new Map<string, string>();
  for (const example of examples) copyIds.set(example.id, crypto.randomUUID());

  const now = Date.now();
  await db.projects.add({ ...project, id: projectId, name, createdAt: now, updatedAt: now });
  await addExamples(examples, (example) => {
    const meta = { ...example.meta };
    for (const key of ['sourceExampleId', 'duplicatedFrom']) {
      const sourceId = meta[key];
      if (typeof sourceId === 'string') meta[key] = copyIds.get(sourceId) ?? sourceId;
    }
    return { ...example, id: copyIds.get(example.id)!, projectId, meta };
  });
  return projectId;
}

export function importProjectFile(
  file: ProjectFileV1,
  choice: ProjectFileChoice = { kind: 'open' },
): Promise<ImportResult> {
  return db.transaction('rw', [db.projects, db.examples, db.jobs, db.settings], async () => {
    if (choice.kind === 'copy') return { kind: 'opened', projectId: await copyProject(file) };

    const projectId = file.project.id;
    const existing = await db.projects.get(projectId);
    if (existing) {
      const local = await localSummary(existing);
      if (choice.kind === 'open' || !sameSummary(local, choice.local)) {
        return { kind: 'conflict', local };
      }
      const activeJob = await db.jobs
        .where('projectId')
        .equals(projectId)
        .filter(({ status }) => status === 'pending' || status === 'running')
        .first();
      if (activeJob) {
        throw new Error(
          'Finish or cancel the active job before replacing this project, or keep both versions.',
        );
      }

      await db.examples.where('projectId').equals(projectId).delete();
      await db.projects.put(file.project);
      // Invalidate outstanding results in every tab only if this replacement commits.
      await db.settings.put({ key: projectGenerationKey(projectId), value: newLocalToken() });
    } else {
      if (choice.kind === 'replace') {
        throw new Error('The local project no longer exists. Open the project file again.');
      }
      if ((await getProjectExampleCount(projectId)) > 0) {
        throw new Error(
          'Local examples still use this project ID, but the local project is missing. No local data was changed.',
        );
      }
      await db.projects.add(file.project);
    }
    await addExamples(file.examples);
    return { kind: 'opened', projectId };
  });
}
