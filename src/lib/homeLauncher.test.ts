import { describe, expect, it } from 'vitest';
import {
  importAfterRead,
  newProjectAction,
  type HomeAction,
  type NativeFileAction,
} from '@/lib/homeLauncher';

const file = new File([], 'pending.dfproject');
const reading: NativeFileAction = { kind: 'reading', file };
const summary = { id: 'A', name: 'Support', modifiedAt: 10, exampleCount: 0 };
const conflict: NativeFileAction = {
  kind: 'conflict',
  busy: false,
  local: { ...summary, changeToken: null },
  incoming: summary,
  file: {
    format: 'dataforge-project',
    version: 1,
    exportedAt: 20,
    project: {
      id: 'A',
      name: 'Support',
      description: '',
      datasetType: 'sft',
      targetModelId: null,
      createdAt: 10,
      updatedAt: 10,
    },
    examples: [],
  },
};

describe('New project on Home', () => {
  it('releases a pending read and gives the new form exclusive ownership', () => {
    const draft = newProjectAction(reading, false);
    expect(draft).toEqual({ kind: 'new' });
    expect(newProjectAction(draft, true)).toBe(draft);
    expect(newProjectAction(null, false)).toEqual({ kind: 'new' });
  });

  it('keeps an existing file dialog or started write in control', () => {
    const active: HomeAction[] = [
      { kind: 'importing' },
      { kind: 'demo' },
      { kind: 'dataset', file },
      conflict,
      { ...conflict, busy: true },
    ];
    for (const action of active) expect(newProjectAction(action, false)).toBe(action);
  });

  it('does not open a form or let a pending read take over another live dialog', () => {
    expect(newProjectAction(null, true)).toBeNull();
    expect(newProjectAction(reading, true)).toBeNull();
  });

  it('a late decode cannot claim a write after a draft, cancellation or reselecting the same file', () => {
    const draft = newProjectAction(reading, false);
    expect(importAfterRead(draft, reading)).toBeNull();
    expect(importAfterRead(null, reading)).toBeNull();
    expect(importAfterRead({ kind: 'reading', file }, reading)).toBeNull();
    expect(importAfterRead(reading, reading)).toEqual({ kind: 'importing' });
  });
});
