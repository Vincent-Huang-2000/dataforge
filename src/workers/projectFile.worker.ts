/** Self-contained native codec. Its Vite inline bundle must never fetch a module on first use. */
import { expose, transfer } from 'comlink';
import { decodeProjectFile, encodeProjectFile, type ProjectSnapshot } from '@/engine/projectFile';

export const projectFileWorkerApi = {
  ready: () => true,
  decodeProjectFile,
  encodeProjectFile(snapshot: ProjectSnapshot, exportedAt: number) {
    const data = encodeProjectFile(snapshot, exportedAt);
    return transfer(data, [data]);
  },
};

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
  expose(projectFileWorkerApi);
}
