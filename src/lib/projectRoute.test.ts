import { createMemoryRouter, matchRoutes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { decodeProjectIdParam, projectPath } from '@/lib/projectRoute';

const routes = [{ path: '/' }, { path: '/p/:projectId', children: [{ path: 'data' }] }];
const uuid = 'c0a56344-71cd-41e3-acd7-f6778ede24af';

describe('project routes', () => {
  it.each(['April%2FQA', 'April/QA', uuid, '.', '..', '~002f', '?#', '资料📁\ud800'])(
    'keeps the exact project ID %j on navigation and matching the saved URL again',
    async (id) => {
      const router = createMemoryRouter(routes);
      try {
        await router.navigate(projectPath(id, 'data'));
        expect(decodeProjectIdParam(router.state.matches.at(-1)?.params.projectId)).toBe(id);

        const saved = new URL(`#${router.state.location.pathname}`, 'https://example.test/app.html');
        const refreshed = matchRoutes(routes, saved.hash.slice(1));
        expect(decodeProjectIdParam(refreshed?.at(-1)?.params.projectId)).toBe(id);
      } finally {
        router.dispose();
      }
    },
  );

  it('keeps existing UUID links unchanged', () => {
    expect(projectPath(uuid, 'import')).toBe('/p/c0a56344-71cd-41e3-acd7-f6778ede24af/import');
  });
});
