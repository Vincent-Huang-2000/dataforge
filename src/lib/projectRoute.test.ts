import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryRouter, matchRoutes, MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  projectIdFromParams,
  projectPath,
  useRouteProjectId,
  WORKBENCH_ROUTES,
} from '@/lib/projectRoute';

const children = [{ path: 'data' }, { path: 'quality' }];
const routes = [
  { path: '/' },
  ...Object.values(WORKBENCH_ROUTES).map((path) => ({ path, children })),
];
const uuid = 'c0a56344-71cd-41e3-acd7-f6778ede24af';

function projectIdOnRefresh(pathname: string) {
  const saved = new URL(`#${pathname}`, 'https://example.test/app.html');
  const refreshed = matchRoutes(routes, saved.hash.slice(1));
  return projectIdFromParams(refreshed?.at(-1)?.params);
}

function CurrentProjectId() {
  return useRouteProjectId() ?? null;
}

describe('project routes', () => {
  it.each(['April%2FQA', 'April/QA', uuid, '.', '..', '~002f', '~002f/QA', '?#', '资料📁\ud800'])(
    'keeps the exact project ID %j on navigation and matching the saved URL again',
    async (id) => {
      const router = createMemoryRouter(routes);
      try {
        await router.navigate(projectPath(id, 'data'));
        expect(projectIdFromParams(router.state.matches.at(-1)?.params)).toBe(id);

        expect(projectIdOnRefresh(router.state.location.pathname)).toBe(id);
      } finally {
        router.dispose();
      }
    },
  );

  it('keeps existing UUID links unchanged', () => {
    expect(projectPath(uuid, 'import')).toBe('/p/c0a56344-71cd-41e3-acd7-f6778ede24af/import');
  });

  it.each([
    ['/p/April~002fQA/data', 'April~002fQA'],
    ['/pf/April~002fQA/data', 'April/QA'],
  ])('opens bookmark %s as %s across internal navigation and refresh', async (bookmark, id) => {
    const router = createMemoryRouter(routes, { initialEntries: [bookmark] });
    const currentId = () => projectIdFromParams(router.state.matches.at(-1)?.params);
    try {
      expect(currentId()).toBe(id);
      // The palette is a router child, but outside <Routes>; it has no inherited params.
      const paletteContext = createElement(
        MemoryRouter,
        { initialEntries: [bookmark] },
        createElement(CurrentProjectId),
      );
      expect(renderToStaticMarkup(paletteContext)).toBe(id);
      await router.navigate('../quality');
      expect(router.state.location.pathname).toBe(bookmark.replace(/\/data$/, '/quality'));
      expect(currentId()).toBe(id);
      expect(projectIdOnRefresh(router.state.location.pathname)).toBe(id);

      await router.navigate(projectPath(id, 'data'));
      expect(router.state.location.pathname).toBe(bookmark);
      expect(currentId()).toBe(id);
      expect(projectIdOnRefresh(router.state.location.pathname)).toBe(id);
    } finally {
      router.dispose();
    }
  });
});
