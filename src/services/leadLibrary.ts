import type { AssessmentSummary } from './customerAssessment';
import type { ManualConfirmation } from './leadSupplements';

export interface TradeRecord {
  id: string;
  date: string;
  description: string;
  company: string;
  role: string;
  source?: string;
  sourceUrl?: string;
  // Set by the data source only when the original goods support this supply opportunity.
  direction?: string;
  product?: string;
}

export interface TradeRecords {
  status: 'not_configured' | 'not_queried' | 'no_match' | 'failed' | 'matched' | 'review';
  checkedAt?: string;
  scope?: string;
  error?: string;
  records?: TradeRecord[];
}

export interface Prospect {
  id: string;
  name: string;
  acquisitionSources?: {
    source_url: string;
    target_market?: { country: string; status: string };
    facts?: { field: string; quote: string; source_url: string }[];
  }[];
  companyIdentity?: {
    legal_name: string | null;
    website_name: string | null;
    aliases: string[];
    status: string;
    notes?: string[];
    evidence: { field: string; value: string; quote: string; source_url: string }[];
  } | null;
  registration?: { jurisdiction: string; number: string; source_url: string; legal_name?: string };
  domain: string;
  market: string;
  customerCountry?: string;
  type: string;
  product: string;
  match: string;
  score: number | null;
  grade: string;
  ratingReason?: string;
  assessment?: AssessmentSummary | null;
  confirmations?: ManualConfirmation[];
  manualPurchaseNeed?: string;
  status: string;
  region: string;
  city: string;
  address?: string;
  serviceAreas?: string;
  mainProductPreference?: string;
  demandProducts?: string;
  supplyOpportunity?: string;
  pendingQuestions?: string;
  industryProfile?: string;
  audience?: string;
  socialPostUrls?: string[];
  social?: { platform: string; url: string; quote: string; source_url: string }[];
  locationEvidence?: {
    name?: string;
    country?: string;
    street?: string;
    city?: string;
    region?: string;
    quote: string;
    source_url: string;
  }[];
  contact: string;
  email: string;
  phone: string;
  website: string;
  // 档案身份（无独立官网）：身份载体与主页链接。后端未写入时保持 undefined，界面按原样显示。
  identitySource?: 'website' | 'profile';
  profileUrl?: string;
  source: string;
  evidence: string;
  facts: { field: string; value: string; quote: string; source_url?: string }[];
  contactEvidence: {
    kind: string;
    value: string;
    quote: string;
    source_url: string;
    responsibilities?: import('../domain/contact-responsibilities.mjs').ContactResponsibility[];
  }[];
  contactResponsibilitiesLoaded?: boolean;
  tradeRecords?: TradeRecords;
  emailChecks?: { value: string; url?: string; status: 'company' | 'mismatch' | 'link_only' }[];
  websiteProductEvidence?: {
    summary: string;
    sourceUrl: string;
    quotes: string[];
    images: { url: string; caption: string; sourceUrl: string }[];
    products?: { name: string; services: string[]; imageUrl?: string }[];
  }[];
  createdAt?: number | null;
  updatedAt: string | number | null;
  fields: Record<string, string>;
}

export type LeadSummary = Pick<
  Prospect,
  | 'id'
  | 'name'
  | 'domain'
  | 'market'
  | 'customerCountry'
  | 'type'
  | 'product'
  | 'score'
  | 'grade'
  | 'status'
  | 'city'
  | 'contact'
  | 'email'
  | 'phone'
  | 'website'
  | 'source'
  | 'createdAt'
  | 'updatedAt'
> & {
  version: string;
  companyIdentity?: Omit<NonNullable<Prospect['companyIdentity']>, 'evidence' | 'notes'> | null;
  matchLevel?: string;
  regionLabel: string;
  ratingSummary: string;
  contactSummary: { label: string; detail: string };
};

export interface LeadMetadata {
  syncedAt: string | null;
  total: number;
  source: 'sqlite';
  scope: string;
  sync: {
    refreshing: boolean;
    revision: number | string;
    pendingWrites?: number;
    writeError?: string;
  };
}
export interface LeadList extends LeadMetadata {
  dossiers?: Pick<LeadDetail, 'lead' | 'version'>[];
  leads: LeadSummary[];
  page?: number;
  filteredTotal?: number;
  facets?: {
    grades: Record<string, number>;
    markets: string[];
    regions?: string[];
    regionKeywords?: Record<string, string>;
    statuses: string[];
  };
}
export interface LeadDetail extends LeadMetadata {
  lead: Prospect;
  version: string;
}

interface LibraryPollingOptions {
  initialLoaded?: boolean;
  read: () => Promise<unknown>;
  isRefreshing: () => boolean;
  visibility?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  setTimer?: (callback: () => void, delay: number) => number;
  clearTimer?: (timer: number) => void;
}

// Timers and visibility are explicit dependencies so the lifecycle can be
// exercised without rendering React or relying on browser timer throttling.
export function startLeadLibraryPolling({
  initialLoaded = false,
  read,
  isRefreshing,
  visibility = document,
  setTimer = (callback, delay) => window.setTimeout(callback, delay),
  clearTimer = (timer) => window.clearTimeout(timer),
}: LibraryPollingOptions) {
  let timer: number | undefined;
  let stopped = false;
  let running = false;
  let resumePending = false;
  const clear = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };
  const schedule = () => {
    clear();
    if (!stopped && visibility.visibilityState === 'visible')
      timer = setTimer(() => void tick(), isRefreshing() ? 1000 : 60000);
  };
  const tick = async () => {
    if (stopped || running || visibility.visibilityState !== 'visible') return;
    running = true;
    try {
      await read();
    } catch {
      // The page presents read failures; keep the polling lifecycle independent.
    } finally {
      running = false;
      if (resumePending && !stopped && visibility.visibilityState === 'visible') {
        resumePending = false;
        void tick();
      } else schedule();
    }
  };
  const onVisibility = () => {
    clear();
    resumePending = running && visibility.visibilityState === 'visible';
    if (visibility.visibilityState === 'visible') void tick();
  };
  visibility.addEventListener('visibilitychange', onVisibility);
  if (initialLoaded) schedule();
  else void tick();
  return () => {
    stopped = true;
    clear();
    visibility.removeEventListener('visibilitychange', onVisibility);
  };
}

// Shared across route changes. Requests belong to this cache, rather than to a
// mounted page, so StrictMode and quick navigation can share the same work.
export class LeadLibraryClient {
  private snapshot: LeadList | null = null;
  private snapshotKey = '';
  private requestedKey = '';
  private detailScope?: string;
  private listeners = new Set<() => void>();
  private details = new Map<string, Prospect>();
  private detailVersions = new Map<string, string | null>();
  private detailRequests = new Map<
    string,
    { version: string | null; mutation: number; promise: Promise<Prospect> }
  >();
  private listRequest: Promise<LeadList> | null = null;
  private refreshRequest: Promise<LeadList> | null = null;
  private sequence = 0;
  private acceptedSequence = 0;
  private mutations = new Map<string, number>();
  private mutationSequence = 0;
  private epoch = 0;

  constructor(
    private fetchImpl: typeof fetch = (...args) => fetch(...args),
    private isActive = () =>
      typeof document !== 'undefined' && document.visibilityState === 'visible',
  ) {}

  cachedList(key = this.snapshotKey) {
    return key === this.snapshotKey ? this.snapshot : null;
  }
  prime(key: string, list: LeadList, detail?: LeadDetail) {
    this.requestedKey = key;
    this.acceptList(list, ++this.sequence, key);
    if (detail && detail.scope === list.scope) {
      this.detailScope = list.scope;
      this.details.set(detail.lead.id, detail.lead);
      this.detailVersions.set(detail.lead.id, detail.version);
    }
  }
  cachedDetail(id: string | null) {
    return id ? this.freshDetail(id) || this.details.get(id) || null : null;
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  reset() {
    this.epoch++;
    this.acceptedSequence = ++this.sequence;
    this.mutationSequence = this.acceptedSequence;
    this.snapshot = null;
    this.detailScope = undefined;
    this.details.clear();
    this.detailVersions.clear();
    this.mutations.clear();
    this.detailRequests.clear();
    this.listRequest = null;
    this.refreshRequest = null;
    this.emit();
  }
  private emit() {
    this.listeners.forEach((listener) => listener());
  }
  private async request<T>(path: string, method = 'GET', active = false): Promise<T> {
    const response = await this.fetchImpl(path, {
      method,
      cache: 'no-store',
      ...(active ? { headers: { 'X-Lead-Library-Activity': 'active' } } : {}),
      signal: AbortSignal.timeout(45000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || '客户数据读取失败，请重试');
    if (!data || typeof data.scope !== 'string' || !data.sync)
      throw new Error('客户数据格式异常，请更新页面后重试');
    return data;
  }
  private versionFor(id: string, snapshot = this.snapshot) {
    const summary = snapshot?.leads.find((lead) => lead.id === id);
    if (!summary) return null;
    return summary.version || `revision:${snapshot!.sync.revision}`;
  }
  private freshDetail(id: string) {
    const version = this.versionFor(id);
    const value = this.details.get(id);
    if (value && this.detailVersions.get(id) === version) return value;
    return (
      this.snapshot?.dossiers?.find((item) => item.lead.id === id && item.version === version)
        ?.lead ?? null
    );
  }
  private acceptList(data: LeadList, sequence: number, key: string) {
    if (key !== this.requestedKey) return data;
    if (!Array.isArray(data.leads)) throw new Error('客户列表数据不完整，请重试');
    const sameScope = this.snapshot?.scope === data.scope;
    const revision = Number(data.sync.revision);
    const currentRevision = Number(this.snapshot?.sync.revision);
    const comparable = sameScope && Number.isFinite(revision) && Number.isFinite(currentRevision);
    if (
      sequence < this.mutationSequence ||
      (comparable && revision < currentRevision) ||
      (sequence < this.acceptedSequence && !(comparable && revision > currentRevision))
    ) {
      if (this.snapshot) return this.snapshot;
      throw new Error('客户连接已变更，请重新读取列表');
    }
    this.acceptedSequence = Math.max(sequence, this.acceptedSequence);
    if (!sameScope || this.snapshot?.sync.revision !== data.sync.revision) {
      // Keep a displayed dossier during same-table revalidation. Clearing it
      // would unmount edit forms and discard drafts on every background sync.
      if (!sameScope && this.detailScope !== data.scope) {
        if (this.snapshot) this.epoch++;
        this.details.clear();
        this.detailVersions.clear();
        this.mutations.clear();
      } else if (!data.page) {
        const ids = new Set(data.leads.map((lead) => lead.id));
        for (const id of this.details.keys()) {
          if (!ids.has(id)) {
            this.details.delete(id);
            this.detailVersions.delete(id);
          }
        }
      }
      for (const [id, request] of this.detailRequests) {
        if (!sameScope || request.version !== this.versionFor(id, data))
          this.detailRequests.delete(id);
      }
    }
    if (sameScope && !data.dossiers && this.snapshot?.dossiers) {
      data.dossiers = this.snapshot.dossiers.filter((item) =>
        data.leads.some((row) => row.id === item.lead.id && row.version === item.version),
      );
    }
    this.snapshot = data;
    this.snapshotKey = key;
    this.emit();
    return data;
  }
  list(
    key = this.requestedKey,
    active = this.isActive(),
    includeDossiers = false,
  ): Promise<LeadList> {
    if (this.listRequest && key === this.requestedKey) return this.listRequest;
    this.requestedKey = key;
    const sequence = ++this.sequence;
    const epoch = this.epoch;
    const request = this.request<LeadList>(
      '/api/v1/leads/real/list' +
        (key ? '?' + key + (includeDossiers ? '&include=dossiers' : '') : ''),
      'GET',
      active,
    ).then((data) => {
      if (epoch !== this.epoch) throw new Error('客户连接已变更，请重新读取列表');
      return this.acceptList(data, sequence, key);
    });
    this.listRequest = request;
    void request
      .finally(() => {
        if (this.listRequest === request) this.listRequest = null;
      })
      .catch(() => {});
    return request;
  }
  async revalidateList(): Promise<LeadList> {
    if (this.listRequest) await this.listRequest.catch(() => {});
    return this.list();
  }
  refresh(key = this.requestedKey): Promise<LeadList> {
    if (this.refreshRequest) return this.refreshRequest;
    const sequence = ++this.sequence;
    const epoch = this.epoch;
    const request = this.request<LeadList>(
      '/api/v1/leads/real/refresh' + (key ? '?' + key : ''),
      'POST',
    ).then((data) => {
      if (epoch !== this.epoch) throw new Error('客户连接已变更，请重新读取列表');
      return this.acceptList(data, sequence, key);
    });
    this.refreshRequest = request;
    void request
      .finally(() => {
        if (this.refreshRequest === request) this.refreshRequest = null;
      })
      .catch(() => {});
    return request;
  }
  detail(id: string, local = false, withResponsibilities = false): Promise<Prospect> {
    const complete = (lead: Prospect | null) =>
      lead && (!withResponsibilities || lead.contactResponsibilitiesLoaded) ? lead : undefined;
    const cached = complete(this.freshDetail(id));
    if (cached) {
      this.details.set(id, cached);
      this.detailVersions.set(id, this.versionFor(id));
      return Promise.resolve(cached);
    }
    const version = this.versionFor(id);
    const mutation = this.mutations.get(id) || 0;
    const existing = this.detailRequests.get(id);
    if (existing && existing.version === version && existing.mutation === mutation)
      return existing.promise;
    const epoch = this.epoch;
    const scope = this.snapshot?.scope;
    const request = this.request<LeadDetail>(
      '/api/v1/leads/real/' + encodeURIComponent(id) + (local ? '?local=1' : ''),
    ).then((data) => {
      if (!data.lead || data.lead.id !== id) throw new Error('未收到完整客户档案，请重试');
      if (epoch !== this.epoch || mutation !== (this.mutations.get(id) || 0)) {
        const current = complete(this.freshDetail(id));
        if (current) return current;
        throw new Error('客户资料已更新，请重新读取档案');
      }
      if (
        (scope && data.scope !== scope) ||
        (this.snapshot && data.scope !== this.snapshot.scope)
      ) {
        // If this request preceded the first list, the current list already
        // identifies the right scope. Never clear it for an older reply.
        if (scope === this.snapshot?.scope) {
          this.reset();
          void this.list().catch(() => {});
        }
        throw new Error('客户连接已变更，正在重新加载列表');
      }
      // A background sync may finish between the list and detail requests.
      // Revalidate the list instead of associating a new detail with old rows.
      const responseVersion = data.version || `revision:${data.sync.revision}`;
      if (
        this.snapshot &&
        (!this.snapshot.page || this.versionFor(id)) &&
        responseVersion !== this.versionFor(id)
      ) {
        const current = complete(this.freshDetail(id));
        if (current) return current;
        void this.list().catch(() => {});
        throw new Error('客户资料已更新，请重试打开档案');
      }
      this.detailScope = data.scope;
      this.details.set(id, data.lead);
      this.detailVersions.set(id, responseVersion);
      this.emit();
      return data.lead;
    });
    this.detailRequests.set(id, { version, mutation, promise: request });
    void request
      .finally(() => {
        if (this.detailRequests.get(id)?.promise === request) this.detailRequests.delete(id);
      })
      .catch(() => {});
    return request;
  }
  async remove(id: string) {
    await this.request('/api/v1/leads/real/' + encodeURIComponent(id), 'DELETE');
    this.reset();
  }
  async retryTradeRecords(id: string) {
    const epoch = this.epoch;
    const scope = this.detailScope;
    const result = await this.request<
      LeadMetadata & { leadId: string; tradeRecords: TradeRecords }
    >('/api/v1/leads/real/' + encodeURIComponent(id) + '/trade-records/retry', 'POST');
    if (
      result.leadId !== id ||
      !result.tradeRecords ||
      this.epoch !== epoch ||
      this.detailScope !== scope ||
      (scope && result.scope !== scope)
    )
      throw new Error('未收到此客户的查询结果，请重新打开档案后重试');
    this.updateDetail(id, { tradeRecords: result.tradeRecords });
  }
  updateDetail(id: string, saved: Partial<Prospect>) {
    this.mutations.set(id, (this.mutations.get(id) || 0) + 1);
    this.acceptedSequence = ++this.sequence;
    this.mutationSequence = this.acceptedSequence;
    this.listRequest = null;
    const current = this.cachedDetail(id);
    if (current) {
      this.details.set(id, { ...current, ...saved });
      this.detailVersions.set(id, this.versionFor(id));
    }
    this.detailRequests.delete(id);
    this.emit();
  }
}

export const leadLibrary = new LeadLibraryClient();
