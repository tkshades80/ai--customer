export type HunterGrade = 'A' | 'B' | 'C';

export interface WorkflowInput {
  hunter_grades?: HunterGrade[];
  auto_first_touch?: boolean;
  auto_follow_up?: boolean;
  query_mode?: 'auto';
  product_scope?: 'all' | 'specific';
  environment_preference?: 'all' | 'indoor' | 'outdoor';
  products?: ProductSelection[];
  customer_types?: string[];
  customer_type?: string;
  customer_profile?: string;
  country: string;
  market_countries?: string[];
  region: string;
  product: string;
  acquisition_channel: 'web' | 'tavily_web';
  research_budget?: number;
  search_query: string;
}
export interface ProductSelection {
  id?: string;
  value: string;
  label: string;
  direction: 'finished' | 'materials' | 'samples';
  group: string;
  selectAll?: boolean;
  aliases: string[];
}
export interface AcquisitionDiscoverySource {
  kind: 'web' | 'maps';
  source_url?: string;
  provider?: string;
  reference?: string;
  mentioned_company?: string;
  job_id: string;
  discovered_at: string;
}
export type AcquisitionRewriteReason = 'market_fit' | 'duplicates' | 'productive' | 'low_yield';

export interface SearchMetric {
  outcome?: {
    settled: boolean;
    sourcesFiltered: number | null;
    duplicates: number | null;
    confirmedInserted: number | null;
    businessMismatch: number | null;
    missingEvidence: number | null;
    collectionSucceeded: number | null;
    collectionFailed: number | null;
    collectionTimeout: number | null;
    collectionForbidden: number | null;
    providerFailed: number | null;
    usage: {
      searchCredits: number | null;
      extractCalls: number | null;
      extractCredits: number | null;
      modelCalls: number | null;
      modelInputTokens: number | null;
      modelOutputTokens: number | null;
    };
  };
  paid_requests?: AcquisitionPaidRequest[];
  id: string;
  query: string;
  country: string;
  language?: string;
  product?: string;
  iteration?: { round: number; reason: AcquisitionRewriteReason };
  batch?: number;
  status: string;
  error?: string;
  discovered: number;
  filtered?: number;
  filterReasons?: Record<string, number>;
  filteredSources?: { domain: string; reason: string }[];
  duplicates: number;
  queued: number;
  researched: number;
  inserted: number;
  updated: number;
  rejected: number;
  review: number;
  failed: number;
  ratings: Record<string, number>;
  source_kind?: 'web' | 'directory' | 'social_post' | 'social_profile';
  directory_id?: string;
  family?: string;
  dispatchEvidence?: { metered: string[]; attempts: string[] };
  usage?: {
    returned_records?: number;
    charged_records?: number;
    cache_hits?: number;
    run_reserved_records?: number;
    credits?: number | null;
  } | null;
}
export interface DiscoveryQuery {
  country: string;
  query: string;
  language?: string;
  product?: string;
  source_kind?: 'web' | 'directory' | 'social_post' | 'social_profile';
  directory_id?: string;
  family?: string;
}
export interface IntegrationStatus {
  contactLookupConfigured?: boolean;
  configured: boolean;
  provider?: 'native';
  nativeReady?: boolean;
  missing?: string[];
  transport: 'direct';
  note: string;
  webProvider?: string;
  modelProvider?: string;
}
export interface WebsiteCollectionAttempt {
  snapshot_id: string;
  requested_url: string;
  final_url?: string | null;
  acquired_at: string;
  method: string;
  status: string;
  reason: string;
  failure_reason?: string;
  http_status?: number;
  reused?: boolean;
  resource_wait?: { reason: string; wait_ms: number; end?: string };
  archive?: { provider: string; collection: string; captured_at: string; record_id?: string };
}
export interface AcquisitionReviewDecision {
  source_url: string;
  company_name: string;
  identity_quote: string;
  operating_quote: string;
  product: string;
  admission_fact: string;
  reason: string;
}
export interface AcquisitionPaidRequest {
  duration_ms?: number;
  error_category?: string;
  http_status?: number;
  upstream_request_id?: string;
  id: string;
  kind: string;
  provider: string;
  status: 'pending' | 'completed' | 'failed' | 'unknown';
  started_at: string;
  usage?: { credits: number };
}
export interface AcquisitionCurrentProgress {
  id: string;
  stage: string;
  collection_attempts: WebsiteCollectionAttempt[];
  requests: AcquisitionPaidRequest[];
  research_usage?: ResearchUsage;
  web_usage?: { web_extract_calls: number; web_extract_credits?: number };
}
export interface AcquisitionJob {
  searchQueryGenerations?: {
    country: string;
    round: number;
    reason?: AcquisitionRewriteReason;
    queryCount: number;
    requests?: AcquisitionPaidRequest[];
    usage?: ResearchUsage;
    pending?: boolean;
    generating?: boolean;
  }[];
  reason?: string;
  pendingPayment?: boolean;
  pendingCandidates?: {
    source_url: string;
    operation_id: string;
    progress?: AcquisitionCurrentProgress;
  }[];
  manualPaused?: boolean;
  sourcePause?: { outreachPlanId?: string; reason: string };
  sourceControlRevision?: number;
  sourceDeletedAt?: string;
  summary?: boolean;
  updatedAt?: string;
  scheduleId?: string;
  autoFirstTouchPaused?: boolean;
  autoFirstTouchCancelled?: boolean;
  input: WorkflowInput & { target_count: number };
  id: string;
  status: 'running' | 'stopping' | 'paused' | 'completed' | 'partial';
  target: number;
  countPolicy?: string;
  admissionVersion?: string;
  identityVersion?: string;
  executionVersion?: string;
  batch?: { number: number; previousBoundary?: string };
  coverage?: { countries: string[]; languages: string[] };
  remainingTarget?: number;
  insertedPerHour?: number | null;
  collectionWait?: { reason: string; url: string };
  currentProgress?: AcquisitionCurrentProgress;
  inserted: number;
  manualInserted?: number;
  confirmedInserted?: number;
  updated: number;
  skipped: number;
  rejected: number;
  failed: number;
  pending: number;
  searches: number;
  carriedCandidates?: number;
  researched: number;
  review?: number;
  researchUsage?: ResearchUsage;
  countryResults?: {
    country: string;
    status: 'queued' | 'running' | 'completed' | 'failed' | 'unavailable' | 'stopped';
    count: number;
    error?: string;
  }[];
  searchStats?: SearchMetric[];
  queryPlan?: DiscoveryQuery[];
  message: string;
  createdAt: string;
  completedAt?: string;
  rows: {
    domain?: string;
    source_url?: string;
    source_kind?: 'web' | 'directory' | 'social_post' | 'social_profile' | 'maps';
    directory_id?: string;
    social_post?: { url: string; account_url?: string; text?: string };
    social_profile_url?: string;
    discovery_sources?: AcquisitionDiscoverySource[];
    unverified_map_sources?: AcquisitionDiscoverySource[];
    review_kind?: 'collection_failed' | 'missing_evidence';
    result: string;
    name?: string;
    reason?: string;
    record_id?: string;
    executionId?: string;
    search_id?: string;
    search_query?: string;
    collection_attempts?: WebsiteCollectionAttempt[];
    paid_requests?: AcquisitionPaidRequest[];
    web_usage?: { web_extract_calls: number; web_extract_credits?: number };
    contactLookup?: {
      provider?: string;
      status: 'queued' | 'skipped' | 'failed' | 'found' | 'no_result';
      message?: string;
      jobId?: string;
    };
    assessment?: { grade?: string | null; score: number; status: string } | null;
    handoff?: {
      ready: boolean;
      reasons: string[];
      contact_verified?: boolean;
      contacts?: {
        kind: string;
        value: string;
        source_url: string;
        quote: string;
        form_id?: string;
      }[];
    };
    review_resolution?: {
      verification_url?: string | null;
      key?: string;
      source_url: string;
      status:
        | 'pending'
        | 'uncertain'
        | 'inserted'
        | 'updated'
        | 'duplicate'
        | 'review'
        | 'failed'
        | 'rejected'
        | 'dismissed';
      operation_id?: string;
      record_id?: string | null;
      reason?: string;
      updated_at: string;
      actor?: string;
      submitted_at?: string;
      decided_at?: string;
      decision?: AcquisitionReviewDecision;
    };
  }[];
}
export interface ResearchUsage {
  model_calls: number;
  repeat_model_calls?: number;
  cache_hits: number;
  input_chars: number;
  input_tokens?: number;
  input_cached_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  omitted_pages?: number;
  truncated_pages?: number;
}

export interface WebSearchConnectionInput {
  id?: string;
  provider: 'tavily' | 'deepseek' | 'http';
  baseUrl: string;
  apiKey?: string;
}

export interface ConnectionSettings {
  contactLookup?: {
    provider: string;
    configured: boolean;
    providers: { value: string; label: string; fields: string[] }[];
  };
  provider: string;
  ready: boolean;
  webSearchConnections: (Omit<WebSearchConnectionInput, 'apiKey'> & {
    id: string;
    maskedValue: string;
  })[];
  webSearchConnectionLimit: number;
  fields: {
    key: string;
    label: string;
    secret: boolean;
    configured: boolean;
    value: string;
    maskedValue?: string;
    effectiveValue?: string;
    required?: boolean;
    description?: string;
  }[];
}

export interface ScheduleTiming {
  repeat: 'once' | 'weekly';
  weekdays?: number[];
  startDate: string;
  times: string[];
  timezone: string;
  waitForPrevious?: boolean;
}

export interface AcquisitionSchedule {
  sourcePause?: { outreachPlanId?: string; reason: string };
  sourceControlRevision?: number;
  sourceDeletedAt?: string;
  id: string;
  name: string;
  input: WorkflowInput & { target_count: number };
  timing: ScheduleTiming;
  status: 'enabled' | 'paused' | 'closed' | 'completed';
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastScheduledAt?: string | null;
  lastJobId: string | null;
  lastJob: AcquisitionJob | null;
  lastError: string;
  createdAt: string;
  runs: number;
}
