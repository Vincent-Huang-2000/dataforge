import { useParams } from 'react-router-dom';

// React Router decodes %2F in matched params, even when the ID contained the literal text
// "%2F". Use ~hhhh per UTF-16 code unit (including ~ itself); UUIDs stay unchanged.
export function projectPath(projectId: string, page: string): string {
  const segment = projectId.replace(/[^A-Za-z0-9_-]/g, (unit) =>
    `~${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `/p/${segment}/${page}`;
}

export function decodeProjectIdParam(segment: string | undefined): string | undefined {
  return segment?.replace(/~([0-9a-f]{4})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

export function useRouteProjectId(): string | undefined {
  return decodeProjectIdParam(useParams<'projectId'>().projectId);
}
