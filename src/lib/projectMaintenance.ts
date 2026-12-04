/** Quality and analytics operations that persist results computed by the engine worker. */
import type { CleaningOptions, Example, ModelInfo } from '@/engine/types';
import { db } from '@/lib/db';
import { beginProjectWrites } from '@/lib/projectWrites';
import { withUndo } from '@/lib/undo';
import { analyzeExamples, cleanExamples, countTokensFor } from '@/lib/workerClient';

const CHUNK = 1000;

export async function applyProjectCleaning(
  projectId: string,
  options: CleaningOptions,
  onProgress: (fraction: number) => void,
): Promise<number | null> {
  const commit = await beginProjectWrites(projectId);
  const examples = await db.examples.where('projectId').equals(projectId).toArray();
  if (!examples.length) return null;
  let changed = 0;
  const ids = examples.map((e) => e.id);
  await withUndo('Clean dataset', ids, async () => {
    const now = Date.now();
    for (let i = 0; i < examples.length; i += CHUNK) {
      const slice = examples.slice(i, i + CHUNK);
      const results = await cleanExamples(slice, options);
      const dirty = results
        .filter((r) => r.changed.length > 0)
        .map((r) => ({ ...r.example, updatedAt: now }));
      if (dirty.length) await commit(() => db.examples.bulkPut(dirty));
      changed += dirty.length;
      onProgress((i + slice.length) / examples.length);
    }
  });
  if (changed) await commit(() => db.projects.update(projectId, { updatedAt: Date.now() }));
  return changed;
}

export async function scanProject(
  projectId: string,
  model: ModelInfo | undefined,
  onAnalyze: (total: number) => void,
  onSave: (fraction: number) => void,
) {
  const commit = await beginProjectWrites(projectId);
  const examples = await db.examples.where('projectId').equals(projectId).toArray();
  if (!examples.length) return null;
  onAnalyze(examples.length);
  const result = await analyzeExamples(examples, model);
  onSave(0);
  for (let i = 0; i < examples.length; i += CHUNK) {
    const slice = examples.slice(i, i + CHUNK);
    // Derived fields only. Don't overwrite edits or advance a sample's updatedAt.
    const updates = slice.map((e, j) => ({
      key: e.id,
      changes: {
        qualityScore: result.reports[i + j]?.score ?? null,
        qualityIssues: result.reports[i + j]?.issues ?? [],
      },
    }));
    await commit(() => db.examples.bulkUpdate(updates));
    onSave((i + slice.length) / examples.length);
  }
  return { summary: result.summary, count: examples.length };
}

export async function countProjectTokens(
  projectId: string,
  ids: string[],
  onProgress: (done: number) => void,
): Promise<number> {
  const commit = await beginProjectWrites(projectId);
  let counted = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const keys = ids.slice(i, i + CHUNK);
    const rows = await db.examples.bulkGet(keys);
    const targets = rows.filter(
      (e): e is Example => e !== undefined && e.projectId === projectId && e.tokenCount == null,
    );
    const counts = await countTokensFor(targets);
    const updates = targets.map((e, j) => ({
      key: e.id,
      changes: { tokenCount: counts[j] ?? null },
    }));
    await commit(() => db.examples.bulkUpdate(updates));
    counted += targets.length;
    onProgress(i + keys.length);
  }
  return counted;
}
