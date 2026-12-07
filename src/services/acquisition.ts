import type {
  AcquisitionJob,
  IntegrationStatus,
  WorkflowInput,
  AcquisitionSchedule,
  ScheduleTiming,
  ConnectionSettings,
  WebSearchConnectionInput,
  ProductSelection,
  DiscoveryQuery,
  WebsiteCollectionAttempt,
  AcquisitionReviewDecision,
} from '../domain/types';
import type { Config } from '../domain/acquisition-sources';

export type ExecutionRecordGroup = 'running' | 'paused' | 'history';
export type ExecutionRecord = Pick<
  AcquisitionJob,
  'id' | 'status' | 'inserted' | 'target' | 'createdAt'
> & {
  summary: true;
  updatedAt: string | null;
  manualPaused: boolean | null;
  sourceControlRevision: number | null;
  sourceDeletedAt: string | null;
  input: Pick<
    WorkflowInput,
    | 'country'
    | 'market_countries'
    | 'region'
    | 'product'
    | 'products'
    | 'product_scope'
    | 'environment_preference'
  >;
};
export type ExecutionRecordPages = Partial<Record<ExecutionRecordGroup, number>>;
export type ExecutionRecordsPage = {
  groups: Record<ExecutionRecordGroup, { items: ExecutionRecord[]; total: number; page: number }>;
  pageSize: number;
  selectedFound: boolean;
};
export type ActiveAcquisitionJob = { id: string; country: string };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/v1/acquisition${path}`, {
    ...init,
    signal: init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(125000)])
      : AbortSignal.timeout(125000),
  });
  const body = await response.json().catch(() => {
    throw new Error('服务未返回有效 JSON，请重试');
  });
  if (!response.ok)
    throw Object.assign(new Error(body?.error || `请求失败 (${response.status})`), {
      status: response.status,
    });
  return body as T;
}
async function list<T>(name: 'jobs' | 'schedules'): Promise<T> {
  const body = await request<Record<string, unknown>>(`/${name}?summary=1`);
  if (!Array.isArray(body?.[name])) throw new Error('服务返回的列表格式不正确，请重试');
  return body as T;
}
export type PlatformDomainRule = {
  domain: string;
  scope: 'all' | 'website';
  subdomains: boolean;
  active: boolean;
};
type PlatformFilterSelection = {
  revision: number;
  disabledPostPlatforms: string[];
  domainRules: PlatformDomainRule[];
};
type PlatformVerdict = { allowed: boolean; title: string; reason: string };
export type PlatformFilterPreview = { discovery: PlatformVerdict; website: PlatformVerdict };
export type PlatformFilterSettings = PlatformFilterSelection & {
  postPlatforms: { id: string; label: string; domains: string[]; companyProfiles: boolean }[];
  websiteLabels: string[];
  websiteDomains: string[];
  websitePatterns: string[];
};

export const acquisitionApi = {
  platformFilters: (signal?: AbortSignal) =>
    request<PlatformFilterSettings>('/platform-filters', { signal }),
  savePlatformFilters: ({
    revision,
    domainRules,
    disabledPostPlatforms,
  }: PlatformFilterSelection) =>
    request<PlatformFilterSettings>('/platform-filters', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision, domainRules, disabledPostPlatforms }),
    }),
  testPlatformLink: (
    url: string,
    { domainRules, disabledPostPlatforms }: PlatformFilterSelection,
    signal: AbortSignal,
  ) =>
    request<PlatformFilterPreview>('/platform-filters/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domainRules, disabledPostPlatforms, url }),
      signal,
    }),
  products: () => request<{ products: ProductSelection[] }>('/products'),
  saveProduct: (product: ProductSelection) =>
    request<ProductSelection>('/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(product),
    }),
  searchPreview: (input: WorkflowInput, signal?: AbortSignal) =>
    request<{ queries: DiscoveryQuery[]; totalQueries?: number }>('/search-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal,
    }),
  schedules: () => list<{ schedules: AcquisitionSchedule[] }>('schedules'),
  setAutomaticFirstTouch: (
    kind: 'schedules' | 'jobs',
    id: string,
    enabled: boolean,
    sourceControlRevision?: number,
  ) =>
    request<AcquisitionSchedule | AcquisitionJob>(
      `/${kind}/${encodeURIComponent(id)}/auto-first-touch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, sourceControlRevision }),
      },
    ),
  cancelAutomaticFirstTouch: (id: string) =>
    request<AcquisitionJob>(`/jobs/${encodeURIComponent(id)}/auto-first-touch/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmed: true }),
    }),
  createSchedule: (
    name: string,
    input: WorkflowInput,
    target_count: number,
    timing: ScheduleTiming,
    key: string,
    confirmed_auto_first_touch: boolean,
  ) =>
    request<AcquisitionSchedule>('/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({
        name,
        input: { ...input, target_count, confirmed_auto_first_touch },
        timing,
      }),
    }),
  updateSchedule: (
    id: string,
    name: string,
    input: WorkflowInput,
    target_count: number,
    timing: ScheduleTiming,
    sourceControlRevision?: number,
    confirmed_auto_first_touch?: boolean,
  ) =>
    request<AcquisitionSchedule>(`/schedules/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        input: { ...input, target_count, confirmed_auto_first_touch },
        timing,
        sourceControlRevision,
      }),
    }),
  controlSchedule: (
    id: string,
    action: 'pause' | 'resume' | 'close' | 'delete',
    sourceControlRevision?: number,
  ) =>
    request<AcquisitionSchedule>(`/schedules/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceControlRevision }),
    }),
  activeJobs: async () => {
    const data = await request<{ jobs: ActiveAcquisitionJob[] }>('/jobs?view=active');
    if (!Array.isArray(data?.jobs)) throw new Error('服务返回的列表格式不正确，请重试');
    return data;
  },
  executionRecords: async (
    pages: ExecutionRecordPages,
    job: string,
    signal: AbortSignal,
    range?: { from: string; to: string },
  ) => {
    const params = new URLSearchParams({ view: 'records' });
    for (const [group, page] of Object.entries(pages)) params.set(group, String(page));
    if (job) params.set('job', job);
    if (range?.from || range?.to) {
      params.set('from', range.from);
      params.set('to', range.to);
    }
    const data = await request<ExecutionRecordsPage>(`/jobs?${params}`, { signal });
    if (
      !Number.isSafeInteger(data?.pageSize) ||
      data.pageSize < 1 ||
      typeof data.selectedFound !== 'boolean' ||
      !(['running', 'paused', 'history'] as const).every((group) => {
        const page = data.groups?.[group];
        return (
          Array.isArray(page?.items) &&
          Number.isSafeInteger(page.total) &&
          page.total >= 0 &&
          Number.isSafeInteger(page.page) &&
          page.page >= 1 &&
          page.items.every(
            (item) =>
              typeof item?.id === 'string' &&
              item.input &&
              typeof item.input === 'object' &&
              (!item.input.products || Array.isArray(item.input.products)),
          )
        );
      })
    )
      throw new Error('服务返回的列表格式不正确，请重试');
    return data;
  },
  job: (id: string, signal?: AbortSignal) =>
    request<AcquisitionJob>(`/jobs/${encodeURIComponent(id)}?view=workspace`, { signal }),
  reviewEvidence: (jobId: string, index: number) =>
    request<{
      resolution: AcquisitionJob['rows'][number]['review_resolution'] | null;
      evidence: {
        company_name: string | null;
        identity_status: string;
        product_match: string;
        products: string[];
        checked_urls: string[];
        collection_attempts?: WebsiteCollectionAttempt[];
        facts: { field: string; value: string; quote: string; source_url: string }[];
      } | null;
    }>(`/jobs/${encodeURIComponent(jobId)}/reviews/${index}`),
  reviewCandidate: (
    jobId: string,
    index: number,
    sourceUrl: string,
    key: string,
    actor?: string,
    decision?: AcquisitionReviewDecision,
    browser_page?: { url: string; text: string },
  ) =>
    request<{ resolution: NonNullable<AcquisitionJob['rows'][number]['review_resolution']> }>(
      `/jobs/${encodeURIComponent(jobId)}/reviews/${index}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ source_url: sourceUrl, actor, decision, browser_page }),
      },
    ),
  browserFailure: (jobId: string, index: number, failure: string) =>
    request<{ resolution: NonNullable<AcquisitionJob['rows'][number]['review_resolution']> }>(
      `/jobs/${encodeURIComponent(jobId)}/reviews/${index}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ failure }),
      },
    ),
  dismissCandidate: (jobId: string, index: number) =>
    request<{ resolution: NonNullable<AcquisitionJob['rows'][number]['review_resolution']> }>(
      `/jobs/${encodeURIComponent(jobId)}/reviews/${index}`,
      { method: 'DELETE' },
    ),
  createJob: (
    input: WorkflowInput,
    target_count: number,
    requestId: string,
    confirmed_auto_first_touch: boolean,
  ) =>
    request<AcquisitionJob>('/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': requestId },
      body: JSON.stringify({ ...input, target_count, confirmed_auto_first_touch }),
    }),
  controlJob: (
    id: string,
    action: 'stop' | 'resume' | 'pause' | 'delete',
    sourceControlRevision?: number,
  ) =>
    request<AcquisitionJob>(`/jobs/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceControlRevision }),
    }),
  status: () => request<IntegrationStatus>('/status'),
};

async function connectionsRequest<T>(init?: RequestInit, path = '', timeout = 15000): Promise<T> {
  const response = await fetch('/api/v1/connections' + path, {
    ...init,
    signal: AbortSignal.timeout(timeout),
  });
  const body = await response.json().catch(() => ({ error: '服务未返回有效 JSON' }));
  if (!response.ok) throw new Error(body.error || '连接设置读取失败');
  return body;
}
export const connectionsApi = {
  get: () => connectionsRequest<ConnectionSettings>(),
  save: (
    values: Record<string, string>,
    clear: string[],
    webSearchConnections?: WebSearchConnectionInput[],
  ) =>
    connectionsRequest<ConnectionSettings>({
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values, clear, webSearchConnections }),
    }),
};

export type CustomsConnection = {
  provider: string;
  status: 'saved' | 'connected' | 'failed';
  revision: string;
};
export type CustomsSettings = {
  providers: { id: string; label: string; available: boolean }[];
  connection: CustomsConnection | null;
};
export type ShipmentPage = {
  records: {
    id: string;
    billNumber: string;
    date: string;
    description: string;
    hsCode: string;
    buyer: string;
    exporter: string;
    market: string;
  }[];
  hasMore: boolean;
};
export const customsApi = {
  get: () => connectionsRequest<CustomsSettings>(undefined, '/customs'),
  save: (provider: string, apiKey: string, revision: string | null) =>
    connectionsRequest<CustomsSettings>(
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, apiKey, revision }),
      },
      '/customs',
    ),
  test: (revision: string) =>
    connectionsRequest<CustomsSettings>(
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision }),
      },
      '/customs/test',
      35000,
    ),
  shipments: (query: Config['query'], country: string, revision: string, page: number) =>
    request<ShipmentPage>('/customs/shipments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...query, country, revision, page }),
    }),
};
