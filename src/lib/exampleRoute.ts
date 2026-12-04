import { decodeRouteId, encodeRouteId } from '@/lib/projectRoute';

/** Inspector query shared by grid selection, previous/next, close and refresh. */
export function exampleIdFromSearch(params: URLSearchParams): string | null {
  const legacy = params.get('ex');
  if (legacy !== null) return legacy;
  const encoded = params.get('ex16');
  return encoded === null ? null : decodeRouteId(encoded);
}

export function withExampleId(params: URLSearchParams, id: string | null): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete('ex16');
  if (id === null) {
    next.delete('ex');
  } else if (/[\uD800-\uDFFF]/u.test(id)) {
    // In Unicode mode this matches lone surrogates only. URLSearchParams replaces them.
    next.delete('ex');
    next.set('ex16', encodeRouteId(id));
  } else {
    next.set('ex', id);
  }
  return next;
}
