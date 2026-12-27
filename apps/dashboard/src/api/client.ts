import type {
  ApiKeyDto,
  ApiKeyWithSecret,
  AuthResponse,
  CreateApiKeyInput,
  LogsResponse,
  PricingDto,
  ProviderHealthDto,
  PutPricingInput,
  PutRouteInput,
  RouteDto,
  UpdateApiKeyInput,
  UsageResponse,
  UserDto,
} from '@gatewayx/shared';

/** An error answered by the API (OpenAI-style body) or a network failure (status 0). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null = null,
    readonly param: string | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface CacheStats {
  hitsExact: number;
  hitsSemantic: number;
  misses: number;
  stores: number;
  errors: number;
  embedCalls: number;
  hitRate: number | null;
}

export interface ClientOptions {
  getToken: () => string | null;
  /** Called when a request that carried a token is answered with 401 (expired or invalid session). */
  onUnauthorized: () => void;
  fetchImpl?: typeof fetch;
}

type Query = Record<string, string | number | boolean | undefined | null>;

export function buildQuery(q: Query = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export function createClient(opts: ClientOptions) {
  const doFetch = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  async function request<T>(method: string, path: string, body?: unknown, query?: Query): Promise<T> {
    const token = opts.getToken();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;

    let res: Response;
    try {
      res = await doFetch(`${path}${buildQuery(query)}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiError(0, 'Cannot reach the gateway. Check that the API is running.', 'network_error');
    }

    if (res.status === 204) return undefined as T;
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON body */
    }
    if (!res.ok) {
      const e = (data as { error?: { message?: string; code?: string | null; param?: string | null } } | null)?.error;
      if (res.status === 401 && token) opts.onUnauthorized();
      throw new ApiError(res.status, e?.message ?? `Request failed (HTTP ${res.status})`, e?.code ?? null, e?.param ?? null);
    }
    return data as T;
  }

  const get = <T>(p: string, q?: Query) => request<T>('GET', p, undefined, q);

  return {
    // --- auth
    login: (email: string, password: string) => request<AuthResponse>('POST', '/admin/auth/login', { email, password }),
    signup: (email: string, password: string) => request<AuthResponse>('POST', '/admin/auth/signup', { email, password }),
    me: () => get<UserDto>('/admin/auth/me'),
    // --- keys
    listKeys: async () => (await get<{ data: ApiKeyDto[] }>('/admin/keys')).data,
    createKey: (input: Partial<CreateApiKeyInput> & { name: string }) => request<ApiKeyWithSecret>('POST', '/admin/keys', input),
    updateKey: (id: string, patch: UpdateApiKeyInput) => request<ApiKeyDto>('PATCH', `/admin/keys/${id}`, patch),
    revokeKey: (id: string) => request<ApiKeyDto>('POST', `/admin/keys/${id}/revoke`, {}),
    rotateKey: (id: string, gracePeriodSeconds: number) => request<ApiKeyWithSecret>('POST', `/admin/keys/${id}/rotate`, { gracePeriodSeconds }),
    // --- usage and logs
    usage: (q: { from?: string; to?: string; groupBy: 'day' | 'model' | 'key'; keyId?: string }) => get<UsageResponse>('/admin/usage', q),
    logs: (q: { keyId?: string; model?: string; outcome?: string; cacheStatus?: string; from?: string; to?: string; limit?: number; cursor?: string }) =>
      get<LogsResponse>('/admin/logs', q),
    // --- pricing
    listPricing: async () => (await get<{ data: PricingDto[] }>('/admin/pricing')).data,
    putPricing: (input: PutPricingInput) => request<PricingDto>('PUT', '/admin/pricing', input),
    // --- admin: providers, routes, cache
    providers: async () => (await get<{ data: ProviderHealthDto[] }>('/admin/providers')).data,
    listRoutes: async () => (await get<{ data: RouteDto[] }>('/admin/routes')).data,
    putRoute: (alias: string, input: PutRouteInput) => request<RouteDto>('PUT', `/admin/routes/${encodeURIComponent(alias)}`, input),
    deleteRoute: (alias: string) => request<void>('DELETE', `/admin/routes/${encodeURIComponent(alias)}`),
    cacheStats: () => get<CacheStats>('/admin/cache/stats'),
    invalidateCache: (scope: 'mine' | 'all') => request<{ invalidated: string }>('POST', '/admin/cache/invalidate', { scope }),
  };
}

export type Api = ReturnType<typeof createClient>;
