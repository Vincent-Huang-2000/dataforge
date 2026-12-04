import type { DBCore, Middleware } from 'dexie';

/** Compound keys cannot collide with the string-keyed settings in V2 backups. */
export function projectChangeKey(id: string): ['project-change', string] {
  return ['project-change', id];
}

export function projectGenerationKey(id: string): ['project-generation', string] {
  return ['project-generation', id];
}

export function newLocalToken(): string {
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
}

/**
 * One local token per changed project, written in the SAME IDB transaction as
 * the data. Cover bulk writes, undo and derived fields without reading bodies
 * or relying on their timestamps. A deletion/move out is visible in the row
 * count; restoring that count necessarily adds/puts a row into this project.
 */
export const trackProjectChanges: Middleware<DBCore> = {
  stack: 'dbcore',
  name: 'Project change tokens',
  create(core) {
    return {
      ...core,
      transaction(stores, mode, options) {
        if (
          mode === 'readwrite' &&
          !stores.includes('settings') &&
          (stores.includes('projects') || stores.includes('examples'))
        ) {
          stores = [...stores, 'settings'];
        }
        return core.transaction(stores, mode, options);
      },
      table(name) {
        const table = core.table(name);
        if (name !== 'projects' && name !== 'examples') return table;
        return {
          ...table,
          async mutate(request) {
            const result = await table.mutate(request);
            if (request.type !== 'add' && request.type !== 'put') return result;
            const ids = new Set<string>();
            request.values.forEach((row, i) => {
              if (i in result.failures) return;
              const id = name === 'projects' ? row.id : row.projectId;
              // An ownerless legacy backup row is not part of any project file.
              if (typeof id === 'string') ids.add(id);
            });
            if (ids.size) {
              try {
                const value = newLocalToken();
                const tokens = await core.table('settings').mutate({
                  type: 'put',
                  trans: request.trans,
                  values: Array.from(ids, (id) => ({ key: projectChangeKey(id), value })),
                });
                if (tokens.numFailures) throw Object.values(tokens.failures)[0];
              } catch (error) {
                // Even a caller that catches a BulkError may not commit untracked edits.
                request.trans.abort();
                throw error;
              }
            }
            return result;
          },
        };
      },
    };
  },
};
