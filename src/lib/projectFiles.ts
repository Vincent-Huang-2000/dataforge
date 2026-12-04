/** Download a native single-project file from the saved IndexedDB state. */
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { PROJECT_FILE_EXTENSION } from '@/engine/projectFile';
import { getProjectSnapshot } from '@/lib/db';
import { writeProjectFile } from '@/lib/workerClient';

// Windows device names are reserved even when followed by a file extension.
const RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;

export function projectFileName(name: string): string {
  const stem = name.replace(/[\p{Cc}<>:"/\\|?*]/gu, '-').replace(/[.\s]+$/u, '');
  const safeStem = !stem || RESERVED_DEVICE_NAME.test(stem) ? 'project' : stem;
  return `${safeStem}${PROJECT_FILE_EXTENSION}`;
}

export async function downloadProjectFile(projectId: string): Promise<void> {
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

export function useProjectFileDownload() {
  const [isSaving, setIsSaving] = useState(false);
  const inFlight = useRef(false);

  async function saveProjectFile(projectId: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setIsSaving(true);
    const toastId = toast.loading('Saving project file…');
    try {
      await downloadProjectFile(projectId);
      toast.success('Project file download started', { id: toastId });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save project file', {
        id: toastId,
      });
    } finally {
      inFlight.current = false;
      setIsSaving(false);
    }
  }

  return { isSaving, saveProjectFile };
}
