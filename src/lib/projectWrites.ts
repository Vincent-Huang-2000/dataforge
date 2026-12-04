import { db } from '@/lib/db';
import { newLocalToken, projectGenerationKey } from '@/lib/projectChanges';

export class ProjectReplacedError extends Error {
  constructor() {
    super(
      'The project was replaced or removed. Start the operation again to use the current data.',
    );
    this.name = 'ProjectReplacedError';
  }
}

/** Capture before reading inputs. Only the final database writes belong inside commit(). */
export async function beginProjectWrites(projectId: string) {
  const key = projectGenerationKey(projectId);
  const generation = await db.transaction('rw', [db.settings, db.projects], async () => {
    if (!(await db.projects.get(projectId))) throw new ProjectReplacedError();
    const stored = await db.settings.get(key);
    if (typeof stored?.value === 'string') return stored.value;
    const value = newLocalToken();
    await db.settings.put({ key, value });
    return value;
  });

  return function commit<T>(write: () => Promise<T>): Promise<T> {
    return db.transaction('rw', [db.settings, db.examples, db.projects], async () => {
      if ((await db.settings.get(key))?.value !== generation) throw new ProjectReplacedError();
      return write();
    });
  };
}
