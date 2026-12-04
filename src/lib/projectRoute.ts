import { useMatch } from 'react-router-dom';

export const WORKBENCH_ROUTES = {
  legacy: '/p/:projectId',
  encoded: '/pf/:encodedProjectId',
} as const;

export function encodeRouteId(id: string): string {
  return id.replace(
    /[^A-Za-z0-9_-]/g,
    (unit) => `~${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function decodeRouteId(encoded: string): string {
  return encoded.replace(/~([0-9a-f]{4})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

export function projectPath(projectId: string, page: string): string {
  // Unreserved characters travel literally on the original route, except whole dot segments.
  if (/^[A-Za-z0-9._~-]+$/.test(projectId) && projectId !== '.' && projectId !== '..') {
    return `/p/${projectId}/${page}`;
  }
  // Percent escapes can alias in React Router. Use ~hhhh per UTF-16 code unit on /pf/ only.
  return `/pf/${encodeRouteId(projectId)}/${page}`;
}

export function projectIdFromParams(params?: { projectId?: string; encodedProjectId?: string }) {
  if (params?.projectId !== undefined) return params.projectId;
  return params?.encodedProjectId === undefined
    ? undefined
    : decodeRouteId(params.encodedProjectId);
}

/** Also works from the global command palette, outside the nested workbench routes. */
export function useRouteProjectId(): string | undefined {
  const legacy = useMatch(`${WORKBENCH_ROUTES.legacy}/*`);
  const encoded = useMatch(`${WORKBENCH_ROUTES.encoded}/*`);
  return projectIdFromParams(legacy?.params ?? encoded?.params);
}
