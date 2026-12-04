/** Download a native single-project file from the saved IndexedDB state. */
import { toast } from 'sonner';
import { create } from 'zustand';
import { PROJECT_FILE_EXTENSION } from '@/engine/projectFileSchema';
import type { Project } from '@/engine/types';
import { getProjectSnapshot } from '@/lib/db';
import { writeProjectFile } from '@/lib/workerClient';

// Windows device names are reserved even when followed by a file extension.
const RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;

/** A live query can retain the previous route's project until the next read settles. */
export function projectForExportRoute(routeId: string | undefined, project: Project | undefined) {
  return project?.id === routeId ? project : undefined;
}

export function projectFileName(name: string): string {
  const stem = name.replace(/[\p{Cc}<>:"/\\|?*]/gu, '-').replace(/[.\s]+$/u, '');
  const safeStem = !stem || RESERVED_DEVICE_NAME.test(stem) ? 'project' : stem;
  return `${safeStem}${PROJECT_FILE_EXTENSION}`;
}

async function downloadSnapshot(projectId: string): Promise<void> {
  const snapshot = await getProjectSnapshot(projectId);
  const data = await writeProjectFile(snapshot, Date.now());
  const blob = new Blob([data], { type: 'application/octet-stream' });
  const anchor = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    anchor.href = url;
    anchor.download = projectFileName(snapshot.project.name);
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    // Let the browser start consuming the download before releasing its bytes.
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

// A download outlives the card or Export page that started it.
const usePendingDownloads = create<ReadonlyMap<string, Promise<void>>>(() => new Map());

export function useIsSavingProjectFile(projectId: string | undefined): boolean {
  return usePendingDownloads((pending) => projectId !== undefined && pending.has(projectId));
}

export function downloadProjectFile(projectId: string): Promise<void> {
  const pending = usePendingDownloads.getState();
  const existing = pending.get(projectId);
  if (existing) return existing;

  const download = downloadSnapshot(projectId).finally(() => {
    const remaining = new Map(usePendingDownloads.getState());
    remaining.delete(projectId);
    usePendingDownloads.setState(remaining, true);
  });
  usePendingDownloads.setState(new Map(pending).set(projectId, download), true);
  toast.promise(download, {
    loading: 'Saving project file…',
    success: 'Project file download started',
    error: (err: unknown) => (err instanceof Error ? err.message : 'Could not save project file'),
  });
  return download;
}
