import type { channelTypes, contactPurposes, contactRoles } from '../domain/contact-directory.mjs';

export type ChannelType = keyof typeof channelTypes;
export type ContactPurpose = keyof typeof contactPurposes;
export type ContactRole = keyof typeof contactRoles;
export type Channel = {
  type: ChannelType;
  value: string;
  purpose: ContactPurpose;
  note: string;
  source_url: string;
  quote: string;
  key?: string;
  exclusion?: string;
  confirmed?: boolean;
};
export type ContactOwner = {
  id?: string;
  kind: 'person' | 'department';
  name: string;
  title: string;
  department: string;
  role: ContactRole;
  source_url: string;
  quote: string;
  channels: Channel[];
};
export type Directory = {
  revision: number;
  owners: ContactOwner[];
  company_whatsapp?: { value: string; source_url: string; quote: string }[];
  former_website?: string;
  review: {
    reviewed_at: string;
    emailLinksChecked?: boolean;
    pages: { url: string; live: boolean }[];
    entries: (Channel & { owner?: ContactOwner; live?: boolean; duty?: string })[];
  } | null;
};
export type ContactChange = {
  row: number;
  status:
    | 'new_owner'
    | 'new_channel'
    | 'supplement'
    | 'duplicate'
    | 'conflict'
    | 'unmatched'
    | 'invalid'
    | 'no_result'
    | 'insufficient_evidence';
  customer_id: string;
  company_name: string;
  name: string;
  title: string;
  role: ContactRole;
  type?: ChannelType;
  value?: string;
  purpose?: ContactPurpose;
  reason?: string;
  quote?: string;
  channel_quote?: string;
  note?: string;
  channel_note?: string;
  source_url?: string;
  channel_source_url?: string;
};
export type ContactPreview = {
  token: string;
  entries: ContactChange[];
  mergeable: number;
  confirmed_at?: string;
};
export type PendingBatch = { token: string; created_at: string; entries: ContactChange[] };

async function request<T>(path: string, method = 'GET', input?: unknown): Promise<T> {
  const response = await fetch('/api/v1/leads/' + path, {
    method,
    ...(input === undefined
      ? {}
      : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '操作未完成，请稍后重试');
  return data;
}

const directoryPath = (id: string) => 'real/' + encodeURIComponent(id) + '/contact-directory';

export const contactDirectory = {
  get: (id: string) => request<Directory>(directoryPath(id)),
  review: (id: string) => request<Directory>(directoryPath(id) + '/review', 'POST'),
  save: (id: string, revision: number, owner: ContactOwner) =>
    request<Directory>(directoryPath(id), 'PUT', { revision, owner, confirmed: true }),
  preview: (file: unknown) =>
    request<ContactPreview>('contact-directory/preview', 'POST', { file }),
  confirm: (file: unknown, token: string) =>
    request<ContactPreview>('contact-directory/confirm', 'POST', { file, token }),
  pending: (offset = 0) => request<PendingBatch[]>('contact-directory/pending?offset=' + offset),
};

export type ContactLookupJob = {
  providerName: string;
  connectionName?: string;
  id: string;
  created_at: string;
  items: {
    id: string;
    name: string;
    status: 'queued' | 'found' | 'no_result' | 'skipped' | 'failed';
    message?: string;
    people?: {
      name: string;
      title: string;
      email: string;
      purchasing: boolean;
      verification: string;
      inferred: boolean;
      phone?: string;
      linkedin?: string;
      sources: string[];
    }[];
    whatsapp?: { url: string; source_url: string; owner: string; company: boolean }[];
  }[];
  confirmed?: ContactPreview;
};
export type ContactLookupHistory = {
  configured: boolean;
  jobs: {
    id: string;
    created_at: string;
    companies: string[];
    provider: string;
    connectionName?: string;
    total: number;
    completed: number;
    confirmed: boolean;
  }[];
};
export type ContactConnectionSettings = {
  activeId: string | null;
  providers: { value: string; label: string }[];
  connections: {
    id: string;
    name: string;
    provider: string;
    baseUrl?: string;
    maskedKey: string;
    disabled: boolean;
  }[];
};

type ContactConnectionCommand =
  | { action: 'add'; provider: string; name: string; apiKey: string; baseUrl: string }
  | { action: 'activate' | 'disable'; id: string };

async function contactConnectionRequest(command?: ContactConnectionCommand) {
  const response = await fetch(
    '/api/v1/connections/contact-lookup',
    command && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    },
  );
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '联系人查询连接操作失败');
  return data as ContactConnectionSettings;
}

export const contactLookup = {
  connections: () => contactConnectionRequest(),
  saveConnection: (command: ContactConnectionCommand) => contactConnectionRequest(command),
  async check(id: string) {
    const query = new URLSearchParams({ id });
    const response = await fetch('/api/v1/connections/contact-lookup/check?' + query, {
      method: 'POST',
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '联系人服务连接测试失败');
    return data as {
      provider: string;
      plan: string;
      credits: number | null;
      searches: number | null;
    };
  },
  history: (id?: string) =>
    request<ContactLookupHistory>(
      'contact-lookup' + (id ? '?customer=' + encodeURIComponent(id) : ''),
    ),
  submit: (ids: string[], scope?: string) =>
    request<ContactLookupJob>('contact-lookup', 'POST', { ids, scope }),
  detail: (id: string) => request<ContactLookupJob>('contact-lookup/' + id),
  retry: (id: string) => request<ContactLookupJob>('contact-lookup/' + id + '/retry', 'POST'),
  preview: (id: string) => request<ContactPreview>('contact-lookup/' + id + '/preview'),
  confirm: (id: string, token: string) =>
    request<ContactPreview>('contact-lookup/' + id + '/confirm', 'POST', { token }),
};
