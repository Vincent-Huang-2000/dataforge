/** The codec travels with the application; creating the actual Worker remains lazy. */
import { transfer, wrap, type Remote } from 'comlink';
import NativeWorker from '@/workers/projectFile.worker?worker&inline';
import type { projectFileWorkerApi } from '@/workers/projectFile.worker';
import {
  validateProjectFileMetadata,
  validateProjectSnapshot,
  type ProjectSnapshot,
} from '@/engine/projectFileSchema';

type Api = typeof projectFileWorkerApi;
interface Connection {
  api: Remote<Api>;
  ready: Promise<void>;
  error?: Error;
  pending: Set<(err: Error) => void>;
  close: (err: Error) => void;
}
let current: Connection | undefined;

// Comlink receives no reply if a script cannot start or its message channel dies.
// Keep only currently outstanding callers; do not retain completed snapshots.
function guarded<T>(conn: Connection, run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (conn.error) {
      reject(conn.error);
      return;
    }
    conn.pending.add(reject);
    try {
      run()
        .then(resolve, reject)
        .finally(() => conn.pending.delete(reject));
    } catch (err) {
      conn.pending.delete(reject);
      reject(err);
    }
  });
}

function connect(): Connection {
  if (current) return current;
  const worker = new NativeWorker();
  const api = wrap<Api>(worker);
  const conn: Connection = {
    api,
    ready: Promise.resolve(),
    pending: new Set(),
    close(error) {
      if (conn.error) return;
      conn.error = error;
      if (current === conn) current = undefined;
      worker.terminate();
      for (const reject of conn.pending) reject(error);
      conn.pending.clear();
    },
  };
  current = conn;
  const fail = () => conn.close(new Error('Project file worker failed. Please try again.'));
  worker.addEventListener('error', fail);
  worker.addEventListener('messageerror', fail);
  const timer = setTimeout(
    () => conn.close(new Error('Project file worker did not start. Please try again.')),
    10_000,
  );
  conn.ready = guarded(conn, () => api.ready())
    .then(
      () => {},
      (err) => {
        fail();
        throw err;
      },
    )
    .finally(() => clearTimeout(timer));
  return conn;
}

async function call<T>(run: (api: Remote<Api>) => Promise<T>) {
  const conn = connect();
  await conn.ready;
  return guarded(conn, () => run(conn.api));
}

export function terminateProjectFileWorker(): void {
  current?.close(new Error('Project file worker stopped.'));
}

export async function readProjectFile(file: File) {
  const data = await file.arrayBuffer();
  return call((api) => api.decodeProjectFile(transfer(data, [data])));
}

export async function writeProjectFile(
  snapshot: ProjectSnapshot,
  exportedAt: number,
): Promise<ArrayBuffer> {
  const contents = { project: snapshot.project, examples: snapshot.examples };
  validateProjectFileMetadata(contents.examples);
  try {
    return await call((api) => api.encodeProjectFile(contents, exportedAt));
  } catch (err) {
    if (err instanceof Error && err.name === 'DataCloneError')
      validateProjectSnapshot(contents, exportedAt);
    throw err;
  }
}
