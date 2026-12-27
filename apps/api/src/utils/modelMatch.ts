/**
 * Allow-list matching. An entry is an exact model id, a prefix wildcard ("gpt-*") or "*".
 * Matching is case-sensitive, like model ids upstream.
 */
export function modelAllowed(allowed: readonly string[], model: string): boolean {
  return allowed.some((pattern) => {
    if (pattern === '*') return true;
    if (pattern.endsWith('*')) return model.startsWith(pattern.slice(0, -1));
    return pattern === model;
  });
}
