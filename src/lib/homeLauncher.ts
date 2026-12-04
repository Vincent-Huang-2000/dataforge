import type { ProjectSnapshot } from '@/engine/projectFileSchema';
import type { Project } from '@/engine/types';
import type { LocalProjectFileSummary, ProjectFileSummary } from '@/lib/mutations';
import { encodeRouteId } from '@/lib/projectRoute';

type FileRead = { kind: 'reading'; file: File };

export type NativeFileAction =
  | FileRead
  | {
      kind: 'conflict';
      file: ProjectSnapshot;
      local: LocalProjectFileSummary;
      incoming: ProjectFileSummary;
      busy: boolean;
    };

export type HomeAction =
  | NativeFileAction
  | { kind: 'dataset'; file: File }
  | { kind: 'new' | 'demo' | 'importing' }
  | null;

export function projectPaletteItem(project: Pick<Project, 'id' | 'name'>) {
  return { value: `project-${encodeRouteId(project.id)}`, keywords: [project.name] };
}

/** Only an uncommitted read can yield to a new draft. Other actions keep their ownership. */
export function newProjectAction(current: HomeAction, hasOpenDialog: boolean): HomeAction {
  if (current && current.kind !== 'reading') return current;
  return hasOpenDialog ? null : { kind: 'new' };
}

/** A new selection can use the very same File, so compare the read operation by identity. */
export function importAfterRead(current: HomeAction, read: FileRead): { kind: 'importing' } | null {
  return current === read ? { kind: 'importing' } : null;
}
