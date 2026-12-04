import 'fake-indexeddb/auto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InspectorPanel } from '@/components/inspector/InspectorPanel';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { createExample, type Example } from '@/engine/types';
import { db } from '@/lib/db';
import { exampleIdFromSearch, withExampleId } from '@/lib/exampleRoute';

// React's server renderer has no live Dexie subscription. Run the actual query
// and deliver its last result explicitly, including the frame before a new read.
const live = vi.hoisted(() => ({
  query: undefined as (() => Promise<Example | null | undefined>) | undefined,
  value: undefined as Example | null | undefined,
}));
vi.mock('dexie-react-hooks', () => ({
  useLiveQuery: (query: typeof live.query) => {
    live.query = query;
    return live.value;
  },
}));

function render(projectId: string, search: URLSearchParams) {
  const props = { projectId, exampleId: exampleIdFromSearch(search)!, onClose: () => {} };
  return renderToStaticMarkup(
    createElement(TooltipProvider, { children: createElement(InspectorPanel, props) }),
  );
}

async function load(projectId: string, search: URLSearchParams) {
  render(projectId, search);
  live.value = await live.query!();
  return render(projectId, search);
}

afterEach(async () => {
  live.value = undefined;
  await db.delete({ disableAutoOpen: false });
});

describe('inspector selection', () => {
  it('selects the exact stored row after grid navigation, refresh, next and previous', async () => {
    const ids = ['row\ud800', 'row\ufffd', 'row~d800'];
    for (const [index, id] of ids.entries()) {
      await db.examples.add(
        createExample({ id, projectId: 'A', messages: [], tags: [`tag-${index}`] }),
      );
    }
    let params = new URLSearchParams('q=work');
    for (const index of [0, 1, 2, 1, 0]) {
      params = withExampleId(params, ids[index]);
      const url = new URL(`https://example.test/app.html#/p/A/data?${params}`);
      const saved = new URLSearchParams(url.hash.split('?')[1]);
      expect(await load('A', saved)).toContain(`tag-${index}`);
      expect(saved.get('q')).toBe('work');
      if (index !== 0) expect(saved.get('ex')).toBe(ids[index]);
    }
    expect(withExampleId(params, null).toString()).toBe('q=work');
    expect(withExampleId(new URLSearchParams(), 'usual-uuid').toString()).toBe('ex=usual-uuid');
  });

  it('never exposes edit actions for a foreign deep link or a previous project’s cached row', async () => {
    await db.examples.add(
      createExample({ id: 'foreign', projectId: 'B', messages: [], tags: ['B-private'] }),
    );
    const search = new URLSearchParams('ex=foreign');
    expect(await load('B', search)).toContain('aria-label="Flag example"');
    for (const html of [render('A', search), await load('A', search)]) {
      expect(html).not.toContain('B-private');
      expect(html).not.toContain('aria-label="Flag example"');
      expect(html).not.toContain('aria-label="Delete example"');
      expect(html).toContain('aria-label="Close inspector"');
    }
  });
});
