import 'fake-indexeddb/auto';
import { defaultFilter } from 'cmdk';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectCard } from '@/components/home/ProjectCard';
import { createExample, type Project } from '@/engine/types';
import { db, getProjectCounts } from '@/lib/db';
import { projectPaletteItem } from '@/lib/homeLauncher';

const project: Project = {
  id: '__proto__',
  name: 'Support',
  description: '',
  targetModelId: null,
  datasetType: 'sft',
  createdAt: 10,
  updatedAt: 10,
};
afterEach(async () => {
  await db.delete({ disableAutoOpen: false });
});

describe('project launcher', () => {
  it('includes __proto__ in both the card count and the home total', async () => {
    await db.projects.add(project);
    await db.examples.add(createExample({ projectId: project.id, messages: [] }));
    const counts = await getProjectCounts();
    expect(counts[project.id]).toBe(1);
    expect(Object.values(counts)).toEqual([1]);
  });

  it('gives cmdk distinct trimmed selections and keeps project names searchable', () => {
    const first = projectPaletteItem({ id: 'A', name: 'Support' });
    const second = projectPaletteItem({ id: 'A ', name: 'Billing' });
    expect(first.value.trim()).not.toBe(second.value.trim());
    expect(defaultFilter(second.value, 'billing', second.keywords)).toBeGreaterThan(0);
  });

  it('disables the card menu while the launcher owns a pending file', () => {
    const trigger = (actionsDisabled: boolean) => {
      const props = { project, exampleCount: 1, actionsDisabled };
      const html = renderToStaticMarkup(
        createElement(MemoryRouter, {}, createElement(ProjectCard, props)),
      );
      return html.match(/<button\b[^>]*aria-label="Actions for project Support"[^>]*>/)?.[0];
    };
    expect(trigger(true)).toMatch(/\sdisabled=""/);
    expect(trigger(false)).not.toMatch(/\sdisabled=""/);
  });
});
