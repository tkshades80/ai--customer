import {
  MailTrackingSettings,
  mailTrackingAdmin,
  mailTrackingSettingsPath,
} from './mail-tracking-settings.mjs';
import { operationsOverview } from './operations-overview.mjs';
import { isMailReturnCallback } from './mail-return-flow.mjs';
import { replyOriginals } from './material-faq.mjs';
import { WhatsAppInbox, whatsappConfigured } from './whatsapp-inbox.mjs';
import { handleWhatsApp, socialRoot } from './whatsapp-http.mjs';
import { scopedPhotoDocs } from './workbook-photos.mjs';
import { recordFollowUpTask } from './outreach-follow-ups.mjs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { gzip, brotliCompress, constants as zlib } from 'node:zlib';
import { promisify } from 'node:util';
import {
  campaignFollowUpsId,
  outreachPreloads,
  pagePreloader,
  pageRenderer,
} from './initial-page.mjs';
import { isDevelopmentCustomer, websiteAdmissionVersion } from './customer-eligibility.mjs';
import { BrandingCache } from './branding-cache.mjs';
import { validateHunterGrades } from './acquisition-hunter.mjs';
import { ContactResearch } from './contact-research.mjs';
import {
  activeContactConnectionId,
  contactConnectionStatus,
  resolveContactConnection,
} from './contact-connections.mjs';
import {
  ContactDirectory,
  contactFileBytes,
  hasNamedProcurementEmail,
} from './contact-directory.mjs';
import { CustomerExports } from './customer-exports.mjs';
import { reviewWebsiteContacts } from './contact-website-review.mjs';
import { countryTarget, validateTarget } from './search-target.mjs';
import {
  BatchJobs,
  validateCount,
  validateResearchBudget,
  validateAutoFirstTouch,
} from './batch-jobs.mjs';
import { acquisitionOutreachSources } from './acquisition-outreach.mjs';
import { normalizeAcquisitionResourceLimits } from './acquisition-budget.mjs';
import {
  AcquisitionReviews,
  acquisitionReviewSubmission,
  reviewBrowserPage,
} from './acquisition-reviews.mjs';
import { createAcquisitionProvider } from './acquisition-provider.mjs';
import { ApiConnections, contactConnectionFields } from './api-connections.mjs';
import { createCustomsGateway } from './customs-gateway.mjs';
import { AcquisitionSchedules } from './acquisition-schedules.mjs';
import { ProductCatalog } from './product-catalog.mjs';
import { workbookPage } from './product-workbooks.mjs';
import { ProductKnowledge } from './product-knowledge.mjs';
import { answerMailQuestion } from './mail-knowledge.mjs';
import { MAX_PRODUCT_DOCUMENT_BYTES } from './product-documents.mjs';
import { ProductKnowledgeFeishu } from './product-knowledge-feishu.mjs';
import { CustomerBusinessApi } from './customer-business-api.mjs';
import { TradeDocuments } from './trade-documents.mjs';
import { handleTradeDocuments, tradeDocumentRoot } from './trade-documents-http.mjs';
import { followupDesk, setFollowupPriority } from './followup-desk.mjs';
import { listFollowupTasks, readFollowupTask } from './followup-task-view.mjs';
import { readCustomerTimeline, timelineOriginal } from './customer-timeline.mjs';
import { searchPlan, unifiedSearchPlan } from './search-plan.mjs';
import {
  WORLDWIDE_COUNTRY,
  worldwideAcquisitionCountryNames,
} from '../src/domain/country-catalog.ts';
import {
  describePlatformFilters,
  readPlatformFilters,
  savePlatformFilters,
  validatePlatformSelection,
} from './acquisition-platforms.mjs';
import { previewPlatformLink } from './native-acquisition.mjs';
import { buildSearchQuery } from '../src/domain/search-query.mjs';
import { OutreachMailboxes } from './outreach-mailboxes.mjs';
import { OutreachService } from './outreach-service.mjs';
import { handleOutreach } from './outreach-api.mjs';
import { mailDraftModel } from './mail-draft-model.mjs';
import { handleMaterials } from './materials-api.mjs';
import { recordOutreachInBusiness } from './outreach-business.mjs';
import { recordMailConversation } from './mail-conversation-business.mjs';
import { validateContactEdit } from './lead-contacts.mjs';
import { LeadLibrary } from './lead-library.mjs';
import { LeadPerformance } from './lead-performance.mjs';
import { OverviewService, positiveReplyPageNumber } from './overview.mjs';
import { overviewRange } from '../src/domain/overview-rules.mjs';
import { websiteScope } from './website-metadata.mjs';
import { domainKey } from './website-identity.mjs';
import { acquisitionJobs, syncOperationalFeishu } from './operational-feishu.mjs';
import { syncAssessmentFeishu } from './assessment-feishu.mjs';

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const maxJsonBytes = 32768;
const compress = promisify(gzip);
const brotli = promisify(brotliCompress);
function validateResourceBudget(value) {
  try {
    return normalizeAcquisitionResourceLimits(value);
  } catch (error) {
    throw new ApiError(400, error.message);
  }
}
export function validateInput(input, { requireOutreachConfirmation = false } = {}) {
  const target = validateTarget(input);
  if (input.hunter_grades !== undefined)
    target.hunter_grades = validateHunterGrades(input.hunter_grades);
  if (input.auto_first_touch !== undefined)
    target.auto_first_touch = validateAutoFirstTouch(input.auto_first_touch);
  if (
    requireOutreachConfirmation &&
    target.auto_first_touch &&
    input.confirmed_auto_first_touch !== true
  )
    throw new ApiError(400, '请在提交窗口明确确认自动发信');
  if (input.auto_follow_up !== undefined)
    target.auto_follow_up =
      validateAutoFirstTouch(input.auto_follow_up) && target.auto_first_touch === true;
  if (input.research_budget !== undefined)
    target.research_budget = validateResearchBudget(input.research_budget);
  const limits = validateResourceBudget(input.resource_budget);
  if (limits) target.resource_budget = limits;
  // The saved seed participates in request idempotency; dispatch has its own scoped plan.
  if (target.query_mode === 'auto') return { ...target, search_query: buildSearchQuery(target) };
  if (
    typeof input.search_query !== 'string' ||
    !input.search_query.trim() ||
    input.search_query.length > 500
  )
    throw new ApiError(400, '参数 search_query 不能为空且不能超过 500 字符');
  return { ...target, search_query: input.search_query.trim() };
}
async function readJson(request, maximum = maxJsonBytes) {
  if (!request.headers['content-type']?.startsWith('application/json'))
    throw new ApiError(415, '请使用 application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum)
      throw new ApiError(
        413,
        maximum === maxJsonBytes ? '请求体不能超过 32 KB' : '请求内容或附件过大',
      );
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new ApiError(400, 'JSON 格式不正确');
  }
}

function requireIdempotencyKey(request) {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[\w-]{8,100}$/.test(key))
    throw new ApiError(400, '邮件发送需要有效的 Idempotency-Key');
  return key;
}
export function createApp({
  env = process.env,
  fetchImpl = fetch,
  dist = resolve('dist'),
  nativeImpl,
  outreachServiceFactory,
  brandingOptions,
  localMailInspection,
  readContactWebsite,
  contactGatewayRequest,
  whatsappOptions,
} = {}) {
  const publicOrigin = env.PUBLIC_ORIGIN;
  if (publicOrigin) {
    const parsed = URL.parse(publicOrigin);
    if (parsed?.protocol !== 'https:' || parsed.origin !== publicOrigin)
      throw new Error('PUBLIC_ORIGIN 只接受不带路径的 HTTPS 来源');
  }
  let shuttingDown = false;
  const isMaintaining = () =>
    shuttingDown ||
    Boolean(env.RELEASE_MAINTENANCE_PATH && existsSync(env.RELEASE_MAINTENANCE_PATH));
  let apiRequests = 0;
  const connections = new ApiConnections({ env, path: env.CONNECTIONS_PATH });
  const customs = createCustomsGateway({ connections, env, fetchImpl });
  const mailTracking = new MailTrackingSettings(connections);
  let provider = createAcquisitionProvider({
    isMaintaining,
    env: connections.environment(),
    fetchImpl,
    nativeImpl,
    customerLibrary: () => library(),
  });
  const brandingCache = new BrandingCache({ path: env.BRANDING_CACHE_PATH, ...brandingOptions });
  let leadLibrary;
  let customerExports;
  let contactResearch;
  let leadPerformance = new LeadPerformance();
  const library = () => {
    if (!leadLibrary) {
      const current = connections.environment();
      leadLibrary = new LeadLibrary({
        isSyncing: () => provider.syncing,
        path: env.LEAD_LIBRARY_DB_PATH || env.BATCH_DB_PATH || ':memory:',
        acquisitionHistory: {
          path: env.ACQUISITION_DB_PATH || env.BATCH_DB_PATH,
          scope: `${String(current.FEISHU_APP_TOKEN)}/${String(current.FEISHU_TABLE_ID)}`,
        },
        scope: createHash('sha256')
          .update(
            JSON.stringify([
              'native',
              current.FEISHU_APP_ID || '',
              current.FEISHU_APP_TOKEN || '',
              current.FEISHU_TABLE_ID || '',
              '',
            ]),
          )
          .digest('hex'),
      });
    }
    return leadLibrary;
  };
  let documentStore;
  const tradeDocuments = () => {
    const source = library();
    if (documentStore?.library !== source) documentStore = new TradeDocuments(source);
    return documentStore;
  };
  const loadLeads = () => library().all();
  const verifiedLeads = async () => (await loadLeads()).leads;
  let directTask;
  const activeReviews = new Set();
  const acquisitionScope = () =>
    createHash('sha256')
      .update(
        JSON.stringify([
          connections.environment().FEISHU_APP_TOKEN || '',
          connections.environment().FEISHU_TABLE_ID || '',
        ]),
      )
      .digest('hex');
  let batch;
  const jobs = () =>
    (batch ??= new BatchJobs({
      path: env.BATCH_DB_PATH || ':memory:',
      provider: provider.info.provider,
      scope: acquisitionScope(),
      directoryFor: (...args) => provider.directoryFor(...args),
      discover: (...args) => provider.discover(...args),
      generateSearchQueries: (...args) => provider.generateSearchQueries(...args),
      research: (...args) => provider.research(...args),
      status: (id) => provider.status(id),
      discoveryReady: (id) => provider.discoveryReady(id),
      operationProgress: (id) => provider.operationProgress(id),
      identityVersion: provider.identityVersion,
      acquisitionWorkflowFor: provider.acquisitionWorkflowFor,
      assertAutomaticIdentityIntegrity: () => provider.assertAutomaticIdentityIntegrity(),
      readLeads: verifiedLeads,
      readLead: (id) => library().localDetail(id).lead,
      readAcquisitionCaptures: () => provider.acquisitionCaptures(),
      recordTargetCountry: (id, country) => library().recordTargetCountry(id, country),
      isMaintaining,
      onOutreachChange: () => wakeAutomaticOutreach(),
      contactConnectionId: () => activeContactConnectionId(connections.environment()),
    }));
  let acquisitionReviews;
  const reviews = () =>
    (acquisitionReviews ??= new AcquisitionReviews(jobs().db, acquisitionScope()));
  const reviewJob = (job, summary = false) => {
    const snapshot = jobs().view(job, { summary });
    const manualInserted = reviews().manualCount(job.id);
    const totals = { manualInserted, confirmedInserted: (snapshot.inserted || 0) + manualInserted };
    if (summary) return { ...snapshot, ...totals };
    const resolutions = reviews().forJob(job.id);
    const contactLookupStates = job.input?.hunter_grades?.length
      ? acquisitionContactLookupStates(job.id)
      : null;
    const progressId =
      job.current?.operation_id ||
      (job.pendingSearch && job.searchStats.at(-1)?.discoveryRequestId);
    return {
      ...snapshot,
      ...totals,

      ...(job.batch && progressId && job.scope === acquisitionScope()
        ? { currentProgress: provider.operationProgress(progressId) }
        : {}),
      rows: snapshot.rows.map((row, index) => ({
        ...row,
        ...(resolutions.has(index) ? { review_resolution: resolutions.get(index) } : {}),
        ...(contactLookupStates && contactLookupStates.has(row.record_id)
          ? { contactLookup: contactLookupStates.get(row.record_id) }
          : contactLookupStates && row.result === 'duplicate'
            ? { contactLookup: { status: 'skipped', message: '本轮未新增此客户' } }
            : {}),
      })),
    };
  };
  const reviewPlan = (plan, summary = false) => {
    const snapshot = plans().view(plan, { summary });
    return snapshot.lastJob && !summary
      ? { ...snapshot, lastJob: reviewJob(jobs().get(snapshot.lastJob.id)) }
      : snapshot;
  };
  let schedules;
  let products;
  const catalog = () =>
    (products ??= new ProductCatalog(env.PRODUCT_DB_PATH || env.BATCH_DB_PATH || ':memory:'));
  let productKnowledge;
  const materialUploads = new Map();
  const materialJobs = new Map();
  const knowledge = () =>
    (productKnowledge ??= new ProductKnowledge(
      env.PRODUCT_KNOWLEDGE_DB_PATH || env.PRODUCT_DB_PATH || env.BATCH_DB_PATH || ':memory:',
    ));
  const productMirror = () =>
    new ProductKnowledgeFeishu({ env: connections.environment(), fetchImpl });
  const business = new CustomerBusinessApi({
    isMaintaining,
    getEnv: () => connections.environment(),
    fetchImpl,
    knowledge,
    loadCustomers: () => library().snapshot(true).leads,
    customerRecord: (id) => provider.customerRecord?.(id),
    customerRemoteId: (id) => (provider.customerRemoteId ? provider.customerRemoteId(id) : id),
    syncCustomers: () => provider.syncCustomers?.(),
    saveCustomerFields: (id, fields) => provider.saveCustomerFields(id, fields),
  });
  let outbound;
  const getDraftModel = () =>
    localMailInspection
      ? localMailInspection.draftModel
      : mailDraftModel(connections.environment(), fetchImpl);
  let whatsapp;
  const whatsappInbox = () =>
    (whatsapp ??= new WhatsAppInbox({
      env,
      fetchImpl,
      knowledge,
      getDraftModel,
      isMaintaining,
      ...whatsappOptions,
    }));
  const openOutreach = () =>
    (outbound ??= outreachServiceFactory
      ? outreachServiceFactory({ env })
      : new OutreachService({
          isMaintaining,
          fetchImpl,
          path: env.OUTREACH_DB_PATH || ':memory:',
          mailboxes: new OutreachMailboxes({ env }),
          previewLeads: (...args) => library().previewLeads(...args),
          loadLeads: async (ids) => {
            const leads =
              ids === undefined ? (await loadLeads()).leads : await library().detailsForIds(ids);
            if (!leads.length) return leads;
            const store = business.state().store;
            if (ids === undefined)
              return leads.map(store.development()).filter(isDevelopmentCustomer);
            return leads
              .map((lead) => store.development(lead.id)(lead))
              .filter(isDevelopmentCustomer);
          },
          products: () => knowledge().list(),
          materialKnowledge: knowledge,
          answerQuestion: (...args) => answerMailQuestion(knowledge(), ...args),
          attachReplyOriginals: (sources, existing) =>
            replyOriginals(knowledge(), sources, existing),
          matchDraftPhotos: (basis) => {
            const { box, mail, question, sources } = basis,
              query = mail.subject + ' ' + question;
            const k = knowledge(),
              photos = k.documents.photos,
              docs = scopedPhotoDocs(k, box, Date.now(), query);
            const groups = photos.options(
              docs,
              query,
              sources.map((s) => s.item),
              { supplier: !basis.separateSupplierPhotos },
            );
            return photos.automaticMatch(groups, query);
          },
          guardPhotos: (box, draft, now) =>
            knowledge().documents.photos.guard(scopedPhotoDocs(knowledge(), box, now), draft),
          getDraftModel,
          getEnv: () => connections.environment(),
          getScope: acquisitionScope,
          acquisitionSources: () => acquisitionOutreachSources(jobs(), plans()),
          pauseAcquisitionSource: (id, context) => plans().pauseSourceForOutreach(id, context),
          acquisitionDeletionImpact: (id) => {
            const job = jobs().get(id);
            const schedule = job.scheduleId ? plans().get(job.scheduleId) : null;
            return {
              jobId: id,
              roundId: id,
              scheduleId: job.scheduleId,
              scheduleName: schedule?.name,
              currentJobId: schedule?.lastJobId || id,
            };
          },
          businessState: () => business.state().store.outreachContactFacts(),
          customerMailState: (id) => {
            const store = business.state().store;
            return {
              context: store.context(id),
              conversations: store.all('conversations', id),
              demands: store.all('demands', id),
            };
          },
          setMailOwnership: async (detail, ownership, owner) => {
            const store = business.state().store;
            const mapped = await recordMailConversation({ store, ...detail });
            if (!mapped.conversationId) throw new ApiError(409, '请先关联客户再更改接待归属');
            const conversation = store.get('conversations', mapped.conversationId);
            await store.saveConversation(
              { ...conversation, ownership, owner },
              { expectedVersion: conversation.version },
            );
          },
          customers: () => library().mailContacts(),
          recordFollowUp: (action, first) =>
            recordFollowUpTask(business.state().store, action, first),
          recordAccepted: (delivery) =>
            recordOutreachInBusiness({ store: business.state().store, delivery }),
          recordCommunication: (detail) =>
            recordMailConversation({ store: business.state().store, ...detail }),
        }));
  let operationalTimer;
  let operationalSync;
  const outreach = () => {
    const service = openOutreach();
    if (service.mailReturnFlow) service.mailReturnFlow.settings = mailTracking;
    return service;
  };

  const syncOperations = () => {
    if (isMaintaining() || operationalSync) return;
    const current = connections.environment();
    if (!current.FEISHU_APP_ID || !current.FEISHU_APP_SECRET || !current.FEISHU_APP_TOKEN) return;
    const service = outreach();
    operationalSync = Promise.all([
      (async () =>
        syncOperationalFeishu({
          isMaintaining,
          env: current,
          jobs: await acquisitionJobs(jobs().db, acquisitionScope(), isMaintaining),
          mailboxes: service.mailboxes.list(),
          deliveries: service.deliveryActivity('accepted'),
        }))().catch((error) => {
        if (!error.maintenance) console.error('T7/T8/T10 飞书同步失败：' + error.message);
      }),
      (async () => {
        await provider.syncCustomers?.();
        return syncAssessmentFeishu({
          isMaintaining,
          env: current,
          assessments: provider.currentAssessments(),
          customers: library().snapshot(true).leads,
          customerRemoteId: (id) => provider.customerRemoteId(id),
          apply: true,
        });
      })().catch((error) => {
        if (!error.maintenance) console.error('T12 飞书同步失败：' + error.message);
      }),
    ]).finally(() => {
      operationalSync = null;
    });
  };
  const wakeAutomaticOutreach = () => {
    if (isMaintaining()) return;
    const service = outreach();
    service.syncAcquisition();
    service.start();
    void service.tick();
  };
  const plans = () =>
    (schedules ??= new AcquisitionSchedules({
      isMaintaining,
      path: env.SCHEDULE_DB_PATH || ':memory:',
      jobs,
      ready: () => provider.info.configured,
      available: () => !directTask,
      checkInput: (input) => validateInput(input),
      scope: acquisitionScope,
      onOutreachChange: () => {
        if (outbound || jobs().outreachJobs().length) wakeAutomaticOutreach();
      },
    }));
  const overviewCustomers = (snapshot) => ({
    ...snapshot,
    leads: snapshot.leads.map(business.state().store.development()),
  });
  const overview = new OverviewService({
    customers: async () => overviewCustomers(await library().list()),
    customerSnapshot: () => overviewCustomers(library().snapshot()),
    business: (page) => ({
      ...business.state().store.overview(),
      ...outreach().conversations.positiveReplyPage(page),
    }),
    acquisition: () => jobs().overview(plans().list()),
    products: () => knowledge().list(),
    scope: () =>
      createHash('sha256')
        .update(JSON.stringify([acquisitionScope(), 'native', '']))
        .digest('hex'),
  });
  const json = (response, status, body, serialized = JSON.stringify(body)) => {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(serialized);
  };
  const pageJson = async (response, status, body, serialized = JSON.stringify(body)) => {
    if (
      serialized.length >= 1024 &&
      (response.req.headers['accept-encoding'] || '').split(',').some((v) => v.trim() === 'br')
    ) {
      const bytes = await brotli(serialized, { params: { [zlib.BROTLI_PARAM_QUALITY]: 4 } });
      response.setHeader('Vary', 'Accept-Encoding');
      response.setHeader('Content-Encoding', 'br');
      return json(response, status, body, bytes);
    }
    return json(response, status, body, serialized);
  };
  const leadJson = async (response, operation, read) => {
    const started = performance.now();
    // Keep measurements scoped to the connection that started this request.
    const metrics = leadPerformance;
    try {
      const body = await read();
      if (body.lead) {
        const decorate = business.state().store.development(body.lead.id);
        const { version, ...lead } = decorate({ ...body.lead, version: body.version });
        body.lead = lead;
        body.version = version;
      } else if (body.leads && !body.facets) {
        const decorate = business.state().store.development();
        body.leads = body.leads.map(decorate);
        body.leads = body.leads.filter(isDevelopmentCustomer);
        body.total = body.leads.length;
      }
      const serialized = JSON.stringify(body);
      const durationMs = performance.now() - started;
      metrics.record(operation, { durationMs, bytes: Buffer.byteLength(serialized) });
      response.setHeader('Server-Timing', `${operation};dur=${durationMs.toFixed(2)}`);
      return operation === 'detail' || operation === 'list'
        ? await pageJson(response, 200, body, serialized)
        : json(response, 200, body, serialized);
    } catch (error) {
      const durationMs = performance.now() - started;
      metrics.record(operation, { durationMs, error: true });
      response.setHeader('Server-Timing', `${operation};dur=${durationMs.toFixed(2)}`);
      throw error;
    }
  };
  const renderPage = pageRenderer(dist);
  const preloadPage = pagePreloader(dist);
  const localDossier = (id) => {
    const data = library().localDetail(id);
    const lead = provider.decorateLeads({ leads: [data.lead] }, { withResponsibilities: true })
      .leads[0];
    const sources = provider.acquisitionSources(id);
    const registration = provider.registrationFor(lead, sources);
    return {
      ...data,
      lead: {
        ...lead,
        contactResponsibilitiesLoaded: true,
        ...(sources.length ? { acquisitionSources: sources } : {}),
        ...(registration ? { registration } : {}),
      },
    };
  };
  const server = createServer(async (request, response) => {
    let admitted = false;
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (isMailReturnCallback(url.pathname)) {
        await mailTracking.ready;
        if (isMaintaining()) {
          response.writeHead(503, { 'Cache-Control': 'no-store', 'Retry-After': '30' }).end();
          return;
        }
        return outreach().mailReturnFlow.callback(url, request.method, response);
      }
      if (url.pathname.startsWith('/api/')) {
        const origin = request.headers.origin;
        const allowed = new Set([
          'http://127.0.0.1:5174',
          'http://localhost:5174',
          `http://127.0.0.1:${env.VITE_PORT || 5174}`,
          `http://localhost:${env.VITE_PORT || 5174}`,
          `http://127.0.0.1:${env.PORT || 4311}`,
          `http://localhost:${env.PORT || 4311}`,
        ]);
        if (publicOrigin) allowed.add(publicOrigin);
        if (origin && !allowed.has(origin)) throw new ApiError(403, '该来源无权调用本地接口');
        if (request.headers['sec-fetch-site'] === 'cross-site')
          throw new ApiError(403, '不允许跨站调用');
        if (url.pathname === '/api/health' && request.method === 'GET')
          return json(response, 200, { ok: true });
        if (url.pathname === '/api/v1/ops/maintenance' && request.method === 'GET') {
          const pending = {
            requests: apiRequests,
            acquisition: Number(
              Boolean(
                batch?.busy ||
                  batch?.recovering ||
                  batch?.hasRunningJobs() ||
                  provider.snapshotCleanupPending(),
              ),
            ),
            direct:
              Number(Boolean(directTask)) +
              activeReviews.size +
              Number(Boolean(contactResearch?.running)),
            outreach: Number(Boolean(outbound?.running)) + (outbound?.preparing?.size || 0),
            replies: outbound?.replies?.pending.size || 0,
            whatsapp: Number(Boolean(whatsapp?.work || whatsapp?.mediaWork)),
            mail: outbound?.conversations?.pending.size || 0,
            business: business.active + (business.syncing || 0),
            customers: Number(Boolean(provider.syncing)),
            documents: productKnowledge?.documents.running.size || 0,
            branding: brandingCache.pending.size,
            mirrors: Number(Boolean(operationalSync)),
          };
          return json(response, 200, {
            version: 1,
            enabled: isMaintaining(),
            quiet: Object.values(pending).every((value) => value === 0),
            pending,
          });
        }
        if (isMaintaining()) {
          response.setHeader('Retry-After', '30');
          throw new ApiError(503, '系统正在发布维护，请稍后重试');
        }
        apiRequests++;
        admitted = true;
        if (localMailInspection && !['GET', 'HEAD'].includes(request.method)) {
          if (request.method === 'POST' && url.pathname === '/api/v1/outreach/conversations/sync') {
            const input = await readJson(request);
            if (input?.mailboxId !== undefined && typeof input.mailboxId !== 'string')
              throw new ApiError(400, '请选择有效邮箱');
            const accounts = outreach().conversations.selected(input?.mailboxId || 'all');
            const result = await localMailInspection.sync(accounts);
            return json(response, 200, {
              imported: result.reduce((n, item) => n + item.imported, 0),
              mailboxes: outreach()
                .mailboxes.list()
                .map((box) => outreach().conversations.syncState(box)),
            });
          }
          const localEdit =
            (request.method === 'POST' &&
              [
                '/api/v1/outreach/sequence-policy/preview',
                '/api/v1/outreach/sequence-policy/assist',
              ].includes(url.pathname)) ||
            (request.method === 'PUT' && url.pathname === '/api/v1/outreach/sequence-policy') ||
            (request.method === 'PATCH' &&
              /^\/api\/v1\/outreach\/mailboxes\/[\w-]+\/(?:note|writing|reply-settings)$/.test(
                url.pathname,
              )) ||
            (request.method === 'PATCH' &&
              /^\/api\/v1\/outreach\/conversations\/[\w-]+\/workflow$/.test(url.pathname)) ||
            (request.method === 'POST' &&
              /^\/api\/v1\/outreach\/conversations\/[\w-]+\/(?:notes|generate-draft)$/.test(
                url.pathname,
              )) ||
            (['PUT', 'DELETE'].includes(request.method) &&
              /^\/api\/v1\/outreach\/conversations\/[\w-]+\/draft$/.test(url.pathname)) ||
            /^\/api\/v1\/(?:materials(?:\/|$)|outreach\/(?:mailbox-tags(?:\/|$)|conversations\/[\w-]+\/read$|mailboxes\/[\w-]+\/preview$))/.test(
              url.pathname,
            );
          if (!localEdit) throw new ApiError(403, '本地验收工作区已关闭此业务操作。');
        }
        if (url.pathname.startsWith(socialRoot)) {
          return await handleWhatsApp({
            env,
            request,
            response,
            url,
            getInbox: whatsappInbox,
            json,
            readJson,
          });
        }
        if (url.pathname === '/api/v1/overview') {
          if (request.method !== 'GET') throw new ApiError(405, '总览仅支持读取');
          if (url.searchParams.get('view') === 'positive-replies') {
            const page = positiveReplyPageNumber(url.searchParams.get('positivePage') ?? 1);
            const expected = url.searchParams.get('scope');
            if (expected !== null && expected !== overview.scope())
              throw new ApiError(409, '客户表已切换，请刷新总览');
            return await pageJson(response, 200, outreach().conversations.positiveReplyPage(page));
          }
          if (url.searchParams.get('summary') === 'reminders') {
            const store = business.state().store;
            const due = store.db
              .prepare(
                `SELECT count(*) AS count FROM customer_business_entities WHERE scope=? AND kind='tasks' AND json_extract(data,'$.origin')='automatic-followup' AND json_extract(data,'$.status')='pending' AND julianday(json_extract(data,'$.dueAt')) < julianday(?)`,
              )
              .get(store.scope, overviewRange().todayEnd);
            const draft = knowledge()
              .db.prepare(
                "SELECT count(*) AS count FROM product_knowledge WHERE json_extract(data,'$.status')='draft'",
              )
              .get();
            const positiveReplies = outreach().conversations.positiveReplyCount();
            return json(response, 200, { count: due.count + draft.count + positiveReplies });
          }
          const summary = await overview.read({
            period: url.searchParams.get('period') || '7d',
            asOf: url.searchParams.get('asOf') || undefined,
            positivePage: url.searchParams.get('positivePage') ?? 1,
          });
          const operations = operationsOverview(summary, {
            getOutreach: outreach,
            getDocuments: tradeDocuments,
            getJobs: jobs,
            env,
            request,
          });
          return await pageJson(response, 200, { ...summary, operations });
        }
        if (url.pathname.startsWith('/api/v1/outreach/')) {
          let canViewVerification = false;
          if (
            url.pathname.startsWith('/api/v1/outreach/mail-return') ||
            url.pathname === '/api/v1/outreach/followup-recovery'
          ) {
            if (url.pathname.startsWith('/api/v1/outreach/mail-return')) await mailTracking.ready;
            try {
              mailTrackingAdmin(env, request);
              canViewVerification = true;
            } catch {}
          }
          const reply =
            request.method === 'GET' &&
            /^\/api\/v1\/outreach\/(?:state|reply-history|mail-return(?:\/(?:status|detail))?|(?:conversations|sequences)(?:\/[\w-]+)?|(?:campaigns|deliveries)\/[\w-]+)$/.test(
              url.pathname,
            )
              ? pageJson
              : json;
          return await reply(
            response,
            200,
            await handleOutreach({
              request,
              url,
              service: outreach(),
              draftModel: getDraftModel(),
              localMailInspection: !!localMailInspection,
              canViewVerification,
              readJson: (input) =>
                readJson(
                  input,
                  /^\/api\/v1\/outreach\/conversations\/[\w-]+\/(?:draft|reply)$/.test(url.pathname)
                    ? 16 * 1024 * 1024
                    : /^\/api\/v1\/outreach\/mailboxes(?:\/[\w-]+)?$/.test(url.pathname)
                      ? 512 * 1024
                      : maxJsonBytes,
                ),
              idempotencyKey: requireIdempotencyKey,
            }),
          );
        }
        if (url.pathname === '/api/v1/business/followup-desk' && request.method === 'GET')
          return json(response, 200, followupDesk(outreach(), library(), url.searchParams));
        const deskAction = /^\/api\/v1\/business\/followup-desk\/priority\/([\w-]{1,160})$/.exec(
          url.pathname,
        );
        if (deskAction && request.method === 'PUT') {
          const input = await readJson(request);
          return json(response, 200, setFollowupPriority(library(), deskAction[1], input.marked));
        }
        const followup = /^\/api\/v1\/business\/followups(?:\/([\w-]+))?$/.exec(url.pathname);
        if (followup && request.method === 'GET')
          return followup[1]
            ? json(response, 200, readFollowupTask(outreach(), followup[1]))
            : await pageJson(response, 200, listFollowupTasks(outreach(), url.searchParams));
        const timeline = url.pathname.match(
          /^\/api\/v1\/business\/timeline\/([\w-]{1,100})(?:\/(message|delivery|followup)\/([\w-]+))?$/,
        );
        if (timeline && request.method === 'GET') {
          const store = business.state().store;
          const result = timeline[2]
            ? timelineOriginal(store, outreach(), timeline[1], timeline[2], timeline[3])
            : readCustomerTimeline(
                store,
                outreach(),
                timeline[1],
                url.searchParams.get('page') || 1,
              );
          return json(response, 200, result);
        }
        if (url.pathname === '/api/v1/business' || url.pathname.startsWith('/api/v1/business/')) {
          const result = await business.handle(request, url, readJson);
          return json(response, result.status, result.body);
        }
        if (
          [
            mailTrackingSettingsPath,
            mailTrackingSettingsPath + '/test',
            mailTrackingSettingsPath + '/recipients',
          ].includes(url.pathname)
        ) {
          const actor = mailTrackingAdmin(env, request);
          await mailTracking.ready;
          const service = outreach();
          const flow = service.mailReturnFlow;
          if (url.pathname.endsWith('/recipients') && request.method === 'PUT')
            return json(response, 200, flow.verification.saveRecipients(await readJson(request)));
          if (url.pathname.endsWith('/test') && request.method === 'POST')
            return json(
              response,
              200,
              await flow.verification.send(actor, await readJson(request, 4096)),
            );
          if (
            url.pathname === mailTrackingSettingsPath &&
            ['GET', 'PUT'].includes(request.method)
          ) {
            if (request.method === 'PUT')
              await mailTracking.update(
                await readJson(request, 4096),
                service.getEnv(),
                service.now(),
              );
            return json(response, 200, {
              ...mailTracking.view(service.getEnv(), service.now()),
              ...flow.verification.options(),
              verification: flow.verification.latest(),
            });
          }
          throw new ApiError(405, '不支持此邮件回流设置操作');
        }
        if (url.pathname === '/api/v1/connections/contact-lookup') {
          if (request.method === 'GET')
            return json(response, 200, connections.contactConnections());
          if (request.method === 'POST')
            return json(response, 200, connections.contactConnections(await readJson(request)));
          throw new ApiError(405, '不支持此联系人连接操作');
        }
        if (
          url.pathname === '/api/v1/connections/contact-lookup/check' &&
          request.method === 'POST'
        ) {
          const id = url.searchParams.get('id') ?? undefined;
          const { env, adapter } = resolveContactConnection(connections.environment(), id);
          return json(response, 200, {
            provider: adapter.label,
            ...(await adapter.check(env, fetchImpl, contactGatewayRequest)),
          });
        }
        if (url.pathname === '/api/v1/connections/customs') {
          if (request.method === 'GET') return json(response, 200, customs.view());
          if (request.method === 'PUT')
            return json(response, 200, customs.save(await readJson(request, 8192)));
          throw new ApiError(405, '不支持的海关连接操作');
        }
        if (url.pathname === '/api/v1/connections/customs/test' && request.method === 'POST')
          return json(response, 200, await customs.test(await readJson(request, 8192)));
        if (url.pathname === '/api/v1/connections') {
          if (request.method === 'GET') return json(response, 200, connections.view());
          if (request.method === 'PUT') {
            const body = await readJson(request);
            const keys = [
              ...Object.keys(body?.values || {}),
              ...(Array.isArray(body?.clear) ? body.clear : []),
            ];
            // Material parsing keeps one key for the entire request, including remote file cleanup.
            // Product-document settings retain their existing in-flight extraction guard.
            const independent =
              body?.webSearchConnections === undefined &&
              keys.length > 0 &&
              keys.every(
                (key) =>
                  key === 'MATERIAL_DEEPSEEK_API_KEY' ||
                  contactConnectionFields.has(key) ||
                  (!productKnowledge?.documents.running.size &&
                    /^DOCUMENT_MODEL_(BASE_URL|API_KEY|MODEL)$/.test(key)),
              );
            if (independent) return json(response, 200, connections.update(body));
            const review = activeReviews.values().next().value;
            const document = productKnowledge?.documents.running.keys().next().value;
            const blocker =
              directTask ||
              (contactResearch?.running && '联系人查询正在执行') ||
              (review && `获客企业核实（${review}）正在执行`) ||
              (business.active && '客户业务写入正在执行') ||
              (business.syncing && '客户业务同步正在执行') ||
              (provider.syncing && '客户档案同步正在执行') ||
              (operationalSync && '飞书运营数据同步正在执行') ||
              (document && `产品资料提取（${document}）正在执行`) ||
              jobs().connectionBlocker({ includePaused: keys.some((key) => /^FEISHU_/.test(key)) });
            if (blocker) throw new ApiError(409, `${blocker}，请处理该项工作后再保存 API 连接`);
            const result = connections.update(body);
            leadLibrary?.close();
            leadLibrary = undefined;
            customerExports = undefined;
            contactResearch = undefined;
            leadPerformance = new LeadPerformance();
            overview.reset();
            business.reset();
            // Swap adapters before yielding so new requests never see a closed manager.
            const closingBatch = batch?.close();
            const closingProvider = provider.close();
            batch = undefined;
            acquisitionReviews = undefined;
            provider = createAcquisitionProvider({
              isMaintaining,
              env: connections.environment(),
              fetchImpl,
              nativeImpl,
              customerLibrary: () => library(),
            });
            brandingCache.entries.clear();
            await Promise.all([closingBatch, closingProvider]);
            return json(response, 200, result);
          }
          throw new ApiError(405, '不支持的配置操作');
        }
        if (url.pathname === '/api/v1/materials' || url.pathname.startsWith('/api/v1/materials/'))
          return await handleMaterials({
            uploads: materialUploads,
            jobs: materialJobs,
            request,
            response,
            url,
            knowledge: knowledge(),
            getEnv: () => connections.environment(),
            fetchImpl,
            readJson,
            json,
            onChange: () => outbound?.refreshProductMaterials?.(),
            sites: () => outreach().mailboxes.list(),
          });
        if (url.pathname === '/api/v1/products/knowledge') {
          if (request.method === 'GET')
            return json(response, 200, {
              products: knowledge().list(),
              source: 'local',
              feishu: productMirror().connectionStatus(),
            });
          if (request.method === 'POST' || request.method === 'PUT') {
            const body = await readJson(request);
            if (!body || typeof body !== 'object' || Array.isArray(body))
              throw new ApiError(400, '产品资料格式不正确');
            const { expectedVersion, ...value } = body;
            if (request.method === 'POST' && value.id)
              throw new ApiError(400, '新增产品资料不能指定已有编号');
            if (request.method === 'PUT' && !value.id)
              throw new ApiError(400, '修改产品资料需要产品编号');
            const key = request.method === 'POST' ? request.headers['idempotency-key'] : undefined;
            if (
              request.method === 'POST' &&
              (typeof key !== 'string' || !/^[\w-]{8,100}$/.test(key))
            )
              throw new ApiError(400, '新增产品资料需要有效的 Idempotency-Key');
            const product = knowledge().save(value, { expectedVersion, idempotencyKey: key });
            outbound?.refreshProductMaterials?.();
            const feishu = { status: 'pending' };
            return json(response, request.method === 'POST' ? 201 : 200, { product, feishu });
          }
          throw new ApiError(405, '不支持的产品资料操作');
        }
        const workbookRows = url.pathname.match(
          /^\/api\/v1\/products\/knowledge\/(pk_[a-f0-9]{32})\/documents\/(pd_[a-f0-9]{64})\/rows$/,
        );
        if (workbookRows && request.method === 'GET')
          return json(
            response,
            200,
            workbookPage(
              knowledge().db,
              workbookRows[1],
              workbookRows[2],
              Object.fromEntries(url.searchParams),
            ),
          );
        const productDocuments = url.pathname.match(
          /^\/api\/v1\/products\/knowledge\/(pk_[a-f0-9]{32})\/documents(?:\/(pd_[a-f0-9]{64})\/(file|extract))?$/,
        );
        if (productDocuments) {
          const [, productId, documentId, action] = productDocuments;
          const product = knowledge().get(productId);
          if (!product) throw new ApiError(404, '产品资料不存在');
          const documents = knowledge().documents;
          if (!documentId && request.method === 'GET')
            return json(response, 200, { documents: documents.list(productId) });
          if (action === 'file' && request.method === 'GET') {
            const file = documents.get(productId, documentId);
            response.writeHead(200, {
              'Content-Type': file.contentType,
              'Content-Length': file.size,
              'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'no-store',
              'Content-Security-Policy': "sandbox; default-src 'none'",
            });
            return response.end(file.bytes);
          }
          if (product.status === 'archived')
            throw new ApiError(409, '已归档产品不能上传或提取文件');
          if (!documentId && request.method === 'POST')
            return json(response, 201, {
              document: documents.upload(
                productId,
                await readJson(request, Math.ceil(MAX_PRODUCT_DOCUMENT_BYTES / 3) * 4 + 2048),
              ),
            });
          if (action === 'extract' && request.method === 'POST')
            return json(response, 200, {
              document: await documents.extract(productId, documentId, {
                env: connections.environment(),
                fetchImpl,
              }),
            });
          throw new ApiError(405, '不支持的产品文件操作');
        }
        const productSync = url.pathname.match(
          /^\/api\/v1\/products\/knowledge\/(pk_[a-f0-9]{32})\/sync$/,
        );
        if (productSync && request.method === 'POST') {
          const product = knowledge().get(productSync[1]);
          if (!product) throw new ApiError(404, '产品资料不存在，请刷新资料库');
          return json(response, 200, { product, feishu: await productMirror().sync(product) });
        }
        const prefix = '/api/v1/acquisition';
        if (url.pathname === `${prefix}/customs/shipments` && request.method === 'POST')
          return json(response, 200, await customs.query(await readJson(request, 8192)));
        if (url.pathname === `${prefix}/platform-filters/test` && request.method === 'POST') {
          const input = await readJson(request, 32 * 1024);
          return json(
            response,
            200,
            previewPlatformLink(input?.url, validatePlatformSelection(input)),
          );
        }
        if (url.pathname === `${prefix}/platform-filters`) {
          if (request.method === 'GET')
            return json(response, 200, describePlatformFilters(readPlatformFilters(jobs().db)));
          if (request.method === 'PUT')
            return json(
              response,
              200,
              describePlatformFilters(savePlatformFilters(jobs().db, await readJson(request))),
            );
          throw new ApiError(405, '不支持的平台设置操作');
        }
        if (url.pathname === `${prefix}/products`) {
          if (request.method === 'GET') return json(response, 200, { products: catalog().list() });
          if (request.method === 'POST')
            return json(response, 201, catalog().save(await readJson(request)));
          throw new ApiError(405, '不支持的产品目录操作');
        }
        if (url.pathname === `${prefix}/search-preview` && request.method === 'POST') {
          const input = validateInput({ ...(await readJson(request)), query_mode: 'auto' });
          const filters = provider.identityVersion ? readPlatformFilters(jobs().db) : undefined;
          const plan = (target) =>
            provider.identityVersion
              ? unifiedSearchPlan(target, filters, { adaptive: true })
              : searchPlan(target);
          if (input.market_countries.length <= 1) {
            const queries = plan(input);
            return json(
              response,
              200,
              input.country === WORLDWIDE_COUNTRY
                ? {
                    queries: queries.slice(0, worldwideAcquisitionCountryNames.length),
                    totalQueries: queries.length,
                  }
                : { queries },
            );
          }
          const first = [],
            extra = [];
          const extraLimit = Math.max(0, 100 - input.market_countries.length);
          let totalQueries = 0;
          for (const country of input.market_countries) {
            const queries = plan(countryTarget(input, country));
            if (queries[0]) first.push(queries[0]);
            totalQueries += queries.length;
            if (extra.length < extraLimit)
              extra.push(...queries.slice(1, 1 + extraLimit - extra.length));
          }
          return json(response, 200, { queries: first.concat(extra), totalQueries });
        }
        if (
          url.pathname === `${prefix}/schedules` ||
          url.pathname.startsWith(`${prefix}/schedules/`)
        ) {
          const suffix = url.pathname
            .slice(`${prefix}/schedules`.length)
            .split('/')
            .filter(Boolean);
          const manager = plans();
          if (!suffix.length && request.method === 'GET')
            return json(response, 200, {
              schedules: manager
                .list()
                .map((plan) => reviewPlan(plan, url.searchParams.get('summary') === '1')),
            });
          if (!suffix.length && request.method === 'POST') {
            const body = await readJson(request);
            if (!body || typeof body !== 'object' || Array.isArray(body))
              throw new ApiError(400, '请提交有效的定时计划');
            if (!provider.info.configured) throw new ApiError(503, '请先填写 API 连接配置');
            const plan = manager.create(
              {
                name: body.name,
                timing: body.timing,
                input: {
                  ...validateInput(body.input, { requireOutreachConfirmation: true }),
                  target_count: validateCount(body.input?.target_count),
                },
              },
              request.headers['idempotency-key'],
            );
            return json(response, 201, reviewPlan(plan));
          }
          if (suffix.length === 1 && request.method === 'PUT') {
            const body = await readJson(request);
            if (!body || typeof body !== 'object' || Array.isArray(body))
              throw new ApiError(400, '请提交有效的定时计划');
            return json(
              response,
              200,
              reviewPlan(
                manager.update(suffix[0], {
                  name: body.name,
                  timing: body.timing,
                  sourceControlRevision: body.sourceControlRevision,
                  input: {
                    ...validateInput(body.input, { requireOutreachConfirmation: true }),
                    target_count: validateCount(body.input?.target_count),
                  },
                }),
              ),
            );
          }
          if (
            suffix.length === 2 &&
            suffix[1] === 'auto-first-touch' &&
            request.method === 'POST'
          ) {
            const body = await readJson(request);
            return json(
              response,
              200,
              reviewPlan(manager.controlOutreach(suffix[0], body.enabled, body)),
            );
          }
          if (suffix.length === 2 && request.method === 'POST')
            return json(
              response,
              200,
              reviewPlan(
                manager.control(
                  suffix[0],
                  suffix[1],
                  request.headers['content-type']?.includes('application/json')
                    ? await readJson(request)
                    : {},
                ),
              ),
            );
          throw new ApiError(404, '定时计划接口不存在');
        }
        if (url.pathname === tradeDocumentRoot || url.pathname.startsWith(tradeDocumentRoot + '/'))
          return await handleTradeDocuments({
            env,
            request,
            response,
            url,
            getDocuments: tradeDocuments,
            getEnv: () => connections.environment(),
            fetchImpl,
            knowledge,
            readJson,
            json,
          });
        if (url.pathname === '/api/v1/leads/real/metrics' && request.method === 'GET')
          return json(response, 200, {
            scope: library().scope,
            sync: library().mirrorStatus(),
            performance: leadPerformance.snapshot(),
          });
        if (url.pathname === '/api/v1/leads/real/list' && request.method === 'GET') {
          if (url.searchParams.has('page'))
            return await leadJson(response, 'list', () =>
              library().page(url.searchParams, business.state().store.development(), {
                prepareDossiers:
                  url.searchParams.get('include') === 'dossiers'
                    ? (leads) => provider.decorateLeads({ leads }).leads
                    : undefined,
              }),
            );
          return await leadJson(response, 'list', () => library().list());
        }
        if (url.pathname === '/api/v1/leads/real/refresh' && request.method === 'POST')
          return await leadJson(response, 'refresh', async () => {
            await provider.syncCustomers?.();
            return url.searchParams.has('page')
              ? library().page(url.searchParams, business.state().store.development())
              : library().snapshot();
          });
        if (
          url.pathname === '/api/v1/leads/real' &&
          request.method === 'GET' &&
          !url.searchParams.has('page')
        )
          return await leadJson(response, 'export', async () =>
            provider.decorateLeads(await loadLeads()),
          );
        const exportRoute = url.pathname.match(
          /^\/api\/v1\/leads\/exports(?:\/([a-f0-9-]{36})(?:\/(retry|download)(?:\/(\d+))?)?)?$/,
        );
        if (exportRoute) {
          const [, id, action, part] = exportRoute;
          const number = part === undefined ? undefined : Number(part);
          if (number !== undefined && (!Number.isSafeInteger(number) || number < 1))
            throw new ApiError(400, '导出批次无效');
          if (!id && request.method === 'POST') {
            const input = await readJson(request, 4 * 1024 * 1024);
            return json(response, 202, exports().submit(input));
          }
          const manager = exports();
          if (!id && request.method === 'GET')
            return json(response, 200, manager.list(url.searchParams.get('offset')));
          if (id && !action && request.method === 'GET')
            return json(response, 200, manager.detail(id, url.searchParams.get('after')));
          if (action === 'retry' && request.method === 'POST')
            return json(response, 202, manager.retry(id, number));
          if (action === 'download' && request.method === 'GET')
            return await manager.download(response, id, number);
          throw new ApiError(405, '不支持的导出操作');
        }
        const lookupRoute = url.pathname.match(
          /^\/api\/v1\/leads\/contact-lookup(?:\/([a-f0-9-]{36})(?:\/(retry|preview|confirm))?)?$/,
        );
        if (lookupRoute) {
          const [, id, action] = lookupRoute;
          const manager = contactLookup();
          if (!id && request.method === 'GET')
            return json(response, 200, {
              ...contactConnectionStatus(connections.environment()),
              jobs: manager.list(url.searchParams.get('customer')),
            });
          if (!id && request.method === 'POST') {
            const input = await readJson(request);
            return json(response, 202, manager.submit(input?.ids, input?.scope));
          }
          if (id && !action && request.method === 'GET') {
            manager.wake();
            return json(response, 200, manager.get(id));
          }
          if (action === 'retry' && request.method === 'POST')
            return json(response, 202, manager.retry(id));
          if (action === 'preview' && request.method === 'GET')
            return json(response, 200, manager.preview(id));
          if (action === 'confirm' && request.method === 'POST')
            return json(response, 200, manager.confirm(id, (await readJson(request))?.token));
          throw new ApiError(405, '不支持此 联系人查询操作');
        }
        const directoryBatchRoute = url.pathname.match(
          /^\/api\/v1\/leads\/contact-directory\/(preview|confirm|pending)$/,
        );
        if (directoryBatchRoute) {
          const action = directoryBatchRoute[1];
          const directory = new ContactDirectory(library());
          if (action === 'pending' && request.method === 'GET')
            return json(response, 200, directory.pending(url.searchParams.get('offset')));
          if (request.method !== 'POST' || action === 'pending')
            throw new ApiError(405, '不支持的联系人流转操作');
          const input = await readJson(request, contactFileBytes + 4096);
          if (action === 'preview') return json(response, 200, directory.preview(input?.file));
          return json(response, 200, directory.confirm(input?.file, input?.token));
        }
        const directoryRoute = url.pathname.match(
          /^\/api\/v1\/leads\/real\/([\w-]{1,100})\/contact-directory(\/review)?$/,
        );
        if (directoryRoute) {
          const [, id, review] = directoryRoute;
          const directory = new ContactDirectory(
            library(),
            (lead) =>
              provider.decorateLeads({ leads: [lead] }, { withResponsibilities: true }).leads[0]
                .contactEvidence,
          );
          const lead = directory.lead(id);
          if (!review && request.method === 'GET') return json(response, 200, directory.view(lead));
          if (!review && request.method === 'PUT')
            return json(response, 200, directory.saveOwner(id, await readJson(request)));
          if (review && request.method === 'POST') {
            const { revision, owners } = directory.read(lead);
            const original = provider.decorateLeads({ leads: [lead] }).leads[0];
            const sources = provider.savedContactEvidence(lead);
            const registered = owners.flatMap((owner) =>
              owner.channels.map((channel) => ({
                kind: channel.type,
                value: channel.value,
              })),
            );
            const result = await reviewWebsiteContacts(
              { ...original, contactEvidence: [...original.contactEvidence, ...registered] },
              sources,
              readContactWebsite,
            );
            return json(response, 200, directory.saveReview(lead, result, revision));
          }
          throw new ApiError(405, '不支持的联系方式操作');
        }
        const leadRoute = url.pathname.match(/^\/api\/v1\/leads\/real\/([\w-]{1,100})$/);
        if (leadRoute && request.method === 'DELETE')
          return json(response, 200, library().remove(leadRoute[1]));
        if (leadRoute && request.method === 'GET')
          return await leadJson(response, 'detail', async () => {
            if (url.searchParams.has('local')) return localDossier(leadRoute[1]);
            const data = await library().detail(leadRoute[1]);
            const lead = provider.decorateLeads(
              { leads: [data.lead] },
              { withResponsibilities: true },
            ).leads[0];
            const sources = provider.acquisitionSources(lead.id);
            const registration = provider.registrationFor(lead, sources);
            return {
              ...data,
              lead: {
                ...lead,
                contactResponsibilitiesLoaded: true,
                ...(sources.length ? { acquisitionSources: sources } : {}),
                ...(registration ? { registration } : {}),
              },
            };
          });
        const supplementRoute = url.pathname.match(
          /^\/api\/v1\/leads\/real\/([\w-]{1,100})\/supplements$/,
        );
        if (supplementRoute) {
          if (request.method === 'GET' && provider.pendingSupplement)
            return json(response, 200, await provider.pendingSupplement(supplementRoute[1]));
          if (request.method !== 'POST') throw new ApiError(405, '不支持的补充资料操作');
          if (!provider.supplementRecord) throw new ApiError(503, '补充资料需要后端直连引擎');
          const key = request.headers['idempotency-key'];
          if (typeof key !== 'string' || !/^[\w-]{8,100}$/.test(key))
            throw new ApiError(400, '保存资料需要有效Idempotency-Key');
          const input = await readJson(request);
          if (directTask || activeReviews.size || jobs().active())
            throw new ApiError(409, '请先完成当前获客任务，再补充资料');
          directTask = `客户资料补充（${supplementRoute[1]}）正在执行`;
          try {
            const result = await provider.supplementRecord(
              supplementRoute[1],
              input,
              key,
              business.state().store,
            );
            library().upsert(result.lead);
            return json(response, 200, result);
          } finally {
            directTask = undefined;
          }
        }
        const contactRoute = url.pathname.match(
          /^\/api\/v1\/leads\/real\/([\w-]{1,100})\/contacts$/,
        );
        if (contactRoute && request.method === 'PATCH') {
          const input = validateContactEdit(await readJson(request));
          if (!provider.updateContacts) throw new ApiError(503, '修改联系方式需要后端直连引擎');
          if (directTask || activeReviews.size || jobs().active())
            throw new ApiError(409, '请先完成当前获客任务，再修改联系方式');
          directTask = `客户联系方式修改（${contactRoute[1]}）正在执行`;
          try {
            const result = await provider.updateContacts(contactRoute[1], input);
            library().upsert(result.lead);
            return json(response, 200, result);
          } finally {
            directTask = undefined;
          }
        }
        if (url.pathname === '/api/v1/assessments/rules' && request.method === 'GET') {
          if (!provider.assessmentInfo) throw new ApiError(503, '自动评级目前需要后端直连引擎');
          return json(response, 200, provider.assessmentInfo());
        }
        const assessmentRoute = url.pathname.match(
          /^\/api\/v1\/leads\/real\/([\w-]+)\/assessments(?:\/(ev_[a-f0-9]{36})\/retry)?$/,
        );
        if (assessmentRoute) {
          if (!provider.assessRecord) throw new ApiError(503, '自动评级目前需要后端直连引擎');
          const [, recordId, evaluationId] = assessmentRoute;
          await library().detail(recordId);
          if (request.method === 'GET' && !evaluationId)
            return json(response, 200, provider.assessmentHistory(recordId));
          if (request.method === 'POST' && evaluationId)
            throw new ApiError(410, '评估历史同步已停用，请刷新查看最新评估');
          if (request.method === 'POST' && !evaluationId) {
            if (!provider.info.configured) throw new ApiError(503, '请先配置企业研究所需API');
            const body = await readJson(request);
            if (
              !body ||
              typeof body !== 'object' ||
              Array.isArray(body) ||
              Object.keys(body).some((key) => !['product', 'country'].includes(key))
            )
              throw new ApiError(400, '评级只接收产品与国家，不接受客户端分数或证据');
            for (const value of Object.values(body))
              if (typeof value !== 'string' || value.length > 500)
                throw new ApiError(400, '产品和国家必须为500字以内文本');
            const key = request.headers['idempotency-key'];
            if (typeof key !== 'string' || !/^[\w-]{8,100}$/.test(key))
              throw new ApiError(400, '研究评级需要有效Idempotency-Key');
            if (directTask || activeReviews.size || jobs().active())
              throw new ApiError(409, '请先完成当前获客任务或核对其写入结果');
            directTask = `客户研究评级（${recordId}）正在执行`;
            try {
              const output = await provider.assessRecord(recordId, body, 'rating-' + key);
              return json(response, 200, output);
            } finally {
              directTask = undefined;
            }
          }
          throw new ApiError(405, '不支持的评估操作');
        }
        const brandAsset = url.pathname.match(/^\/api\/v1\/branding\/assets\/([a-f0-9]{64})$/);
        if (brandAsset && ['GET', 'HEAD'].includes(request.method)) {
          const asset = await brandingCache.asset(brandAsset[1]);
          if (!asset) throw new ApiError(404, '品牌图片不存在');
          response.setHeader('Content-Type', asset.contentType);
          response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          response.setHeader('ETag', asset.etag);
          response.setHeader('X-Content-Type-Options', 'nosniff');
          response.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
          );
          if (request.headers['if-none-match'] === asset.etag) {
            response.writeHead(304);
            return response.end();
          }
          response.setHeader('Content-Length', asset.body.length);
          response.writeHead(200);
          return response.end(request.method === 'HEAD' ? undefined : asset.body);
        }
        const branding = url.pathname.match(/^\/api\/v1\/leads\/real\/([\w-]+)\/branding$/);
        if (branding && request.method === 'GET') {
          const { lead } = url.searchParams.has('local')
            ? library().localDetail(branding[1])
            : await library().detail(branding[1]);
          return json(response, 200, await brandingCache.get(lead));
        }
        if (url.pathname === `${prefix}/status` && request.method === 'GET')
          return json(response, 200, {
            ...provider.info,
            contactLookupConfigured: contactConnectionStatus(connections.environment()).configured,
          });
        if (
          url.pathname === `${prefix}/jobs` &&
          request.method === 'GET' &&
          url.searchParams.get('view') === 'records'
        )
          return await pageJson(response, 200, jobs().executionRecords(url.searchParams));
        if (
          url.pathname === `${prefix}/jobs` &&
          request.method === 'GET' &&
          url.searchParams.get('view') === 'active'
        )
          return json(response, 200, { jobs: jobs().activeJobTargets() });
        if (url.pathname === `${prefix}/replay` && request.method === 'POST') {
          if (!provider.info.configured)
            throw new ApiError(503, '获客执行引擎尚未配置，请检查接入状态');
          if (isMaintaining()) throw new ApiError(503, '系统正在发布维护，请稍后重试');
          const body = await readJson(request);
          return json(
            response,
            200,
            await jobs().replayReviews({
              jobId: body.job_id,
              country: body.country,
              lane: body.lane,
              limit: body.limit,
            }),
          );
        }
        if (url.pathname === `${prefix}/jobs` || url.pathname.startsWith(`${prefix}/jobs/`)) {
          const suffix = url.pathname.slice(`${prefix}/jobs`.length).split('/').filter(Boolean);
          plans().recoverAuthorizations();
          const manager = jobs();
          if (!suffix.length && request.method === 'GET')
            return json(response, 200, {
              jobs: manager
                .list()
                .map((job) => reviewJob(job, url.searchParams.get('summary') === '1')),
            });
          if (!suffix.length && request.method === 'POST') {
            const body = await readJson(request);
            if (!provider.info.configured)
              throw new ApiError(503, '获客执行引擎尚未配置，请检查接入状态');
            if (directTask) throw new ApiError(409, '单次任务正在执行');
            const input = {
              ...validateInput(body, { requireOutreachConfirmation: true }),
              target_count: validateCount(body.target_count),
            };
            const job = jobs().create(input, request.headers['idempotency-key']);
            return json(response, 202, reviewJob(job));
          }
          if (suffix.length === 1 && request.method === 'GET') {
            const detail = reviewJob(manager.get(suffix[0]));
            if (url.searchParams.get('view') === 'workspace')
              detail.rows = detail.rows.map((row) => {
                if (!row.assessment) return row;
                const { grade, score, status } = row.assessment;
                return { ...row, assessment: { grade, score, status } };
              });
            return await pageJson(response, 200, detail);
          }
          if (
            suffix.length === 2 &&
            suffix[1] === 'auto-first-touch' &&
            request.method === 'POST'
          ) {
            const body = await readJson(request);
            return json(
              response,
              200,
              reviewJob(
                jobs().controlOutreach(suffix[0], body.enabled, {
                  sourceControlRevision: body.sourceControlRevision,
                }),
              ),
            );
          }
          if (
            suffix.length === 3 &&
            suffix[1] === 'auto-first-touch' &&
            suffix[2] === 'cancel' &&
            request.method === 'POST'
          ) {
            const body = await readJson(request);
            return json(response, 200, reviewJob(jobs().cancelOutreach(suffix[0], body.confirmed)));
          }
          if (suffix.length === 3 && suffix[1] === 'reviews') {
            const job = manager.get(suffix[0]);
            if (job.scope !== manager.scope) throw new ApiError(409, '执行记录所属客户库已变化');
            const index = Number(suffix[2]);
            if (!Number.isSafeInteger(index) || index < 0 || String(index) !== suffix[2])
              throw new ApiError(400, '待核实行号无效');
            const row = job.rows[index];
            const geographicRecheck =
              row?.result === 'rejected' && row.reason === '官网所在国家与目标市场不符';
            const originalSource =
              row?.source_url ||
              (geographicRecheck && provider.originalCandidateUrl(row.operation_id)) ||
              null;
            if (!row || (row.result !== 'review' && !geographicRecheck))
              throw new ApiError(404, '待核实企业不存在');
            if (request.method === 'GET') {
              const resolution = reviews().get(job.id, index);
              return json(response, 200, {
                resolution,
                original_source_url: originalSource,
                attempts: reviews().attempts(job.id, index),
                evidence:
                  provider.reviewEvidence?.(resolution?.operation_id || row.operation_id) || null,
              });
            }
            const verificationRow = {
              ...row,
              source_url: originalSource,
              verification_url: reviews().get(job.id, index)?.verification_url,
            };
            if (request.method === 'PATCH') {
              const { failure } = await readJson(request);
              return json(response, 200, {
                resolution: reviews().browserFailure(job.id, index, verificationRow, failure),
              });
            }
            if (request.method === 'DELETE')
              return json(response, 200, {
                resolution: reviews().dismiss(job.id, index, row.source_url),
              });
            if (request.method !== 'POST') throw new ApiError(405, '不支持的核实操作');
            const body = await readJson(request, 256 * 1024);
            const verifiedPage = reviewBrowserPage(body, verificationRow);
            if (geographicRecheck && (!originalSource || body.source_url !== originalSource))
              throw new ApiError(400, '历史排除复查仅限原官网');
            if (!provider.info.configured)
              throw new ApiError(503, '待核实企业需要已配置的直连获客引擎');
            const source = websiteScope(body?.source_url);
            if (!source) throw new ApiError(400, '请填写公网 HTTPS 企业官网');
            const key = request.headers['idempotency-key'];
            if (typeof key !== 'string' || !/^[\w-]{8,80}$/.test(key))
              throw new ApiError(400, '核实操作需要有效 Idempotency-Key');
            const submission = acquisitionReviewSubmission(body, source);
            if (verifiedPage)
              submission.page_hash = createHash('sha256')
                .update(JSON.stringify(verifiedPage))
                .digest('hex');
            if (job.scope !== acquisitionScope())
              throw new ApiError(409, '执行记录所属客户库已变化');
            if (isMaintaining()) throw new ApiError(503, '系统正在发布维护，请稍后重试');
            const reviewId = `${job.id}:${index}`;
            if (activeReviews.has(reviewId))
              throw new ApiError(409, '该企业仍在核实，请稍后查看结果');
            if (directTask) throw new ApiError(409, '单次任务正在执行，请稍后再核实');
            const prior = reviews().attempt(job.id, index, key);
            const attempt = reviews().begin(
              job.id,
              index,
              key,
              source.url,
              submission,
              originalSource,
            );
            const review = provider.identityVersion && {
              ...(attempt.decision ? { decision: attempt.decision } : {}),
              actor: attempt.actor,
              submitted_at: attempt.submitted_at,
              job_id: job.id,
              row_index: index,
              original_source_url: attempt.original_source_url,
            };
            if (prior && !['pending', 'uncertain'].includes(attempt.status))
              return json(response, 200, { resolution: attempt });
            activeReviews.add(reviewId);
            try {
              if (prior) {
                const result = await provider.status(
                  attempt.operation_id,
                  review ? { review, sourceUrl: attempt.source_url } : undefined,
                );
                if (result?.settled)
                  return json(response, 200, {
                    resolution: reviews().settle(job.id, index, result.output),
                  });
                if (result?.missing === true)
                  return json(response, 200, {
                    resolution: reviews().settle(job.id, index, {
                      outcome: 'failed',
                      reason: '上次核实操作未建立，请重新提交',
                    }),
                  });
                if (!result?.resumeSafe) throw new ApiError(409, '核实结果尚待确认，未重复执行');
                if (isMaintaining()) throw new ApiError(503, '系统正在发布维护，请稍后重试');
              }
              try {
                const output = await provider.research(
                  countryTarget(
                    job.input,
                    row.target_country ||
                      job.searchStats?.find((item) => item.id === row.search_id)?.country ||
                      job.input.country,
                  ),
                  {
                    ...row,
                    source_url: attempt.source_url,
                    source_title: '',
                    operation_id: attempt.operation_id,
                  },
                  {
                    bypassExclusion: true,
                    ...(verifiedPage ? { verifiedPage } : {}),
                    admissionVersion: websiteAdmissionVersion,
                    ...(job.executionVersion
                      ? { executionVersion: job.executionVersion, isMaintaining }
                      : {}),
                    ...(review ? { identityVersion: provider.identityVersion, review } : {}),
                    ...(job.workflowVersion
                      ? {
                          workflowVersion: job.workflowVersion,
                          platformFilters: job.platformFilters,
                        }
                      : {}),
                  },
                );
                return json(response, 200, { resolution: reviews().settle(job.id, index, output) });
              } catch {
                reviews().uncertain(job.id, index);
                throw new ApiError(409, '核实结果待确认，请使用同一操作编号重试，避免重复入库');
              }
            } finally {
              activeReviews.delete(reviewId);
            }
          }
          if (suffix.length === 2 && request.method === 'POST') {
            if (suffix[1] === 'pause')
              return json(response, 200, reviewJob(manager.pause(suffix[0])));
            if (suffix[1] === 'delete') {
              const source = manager.get(suffix[0]);
              if (source.scheduleId) plans().control(source.scheduleId, 'delete');
              return json(response, 200, reviewJob(manager.delete(suffix[0])));
            }
            if (suffix[1] === 'stop')
              return json(response, 200, reviewJob(manager.stop(suffix[0])));
            if (suffix[1] === 'resume') {
              const body = request.headers['content-type']?.includes('application/json')
                ? await readJson(request)
                : {};
              if (!provider.info.configured) throw new ApiError(503, '获客执行引擎尚未配置');
              return json(
                response,
                200,
                reviewJob(
                  await jobs().resume(suffix[0], {
                    sourceControlRevision: body.sourceControlRevision,
                    resourceLimits: validateResourceBudget(body.resource_budget),
                  }),
                ),
              );
            }
          }
          throw new ApiError(404, '任务接口不存在');
        }
        throw new ApiError(404, '接口不存在');
      }
      if (request.method !== 'GET' && request.method !== 'HEAD')
        throw new ApiError(405, '不支持的请求方法');
      const pathname = decodeURIComponent(url.pathname);
      let target = resolve(dist, `.${pathname}`);
      if (target !== dist && !target.startsWith(dist + sep)) throw new ApiError(403, '无效路径');
      if (target.toLowerCase().startsWith(resolve(dist, 'server-render').toLowerCase() + sep))
        throw new ApiError(404, '文件不存在');
      try {
        if ((await stat(target)).isDirectory()) target = resolve(target, 'index.html');
      } catch {
        target = resolve(dist, 'index.html');
      }
      let content;
      try {
        content = await readFile(target);
      } catch {
        throw new ApiError(404, '请先运行 npm run build，或使用 npm run dev');
      }
      const followUpsId = pathname === '/inbox' ? campaignFollowUpsId(url.searchParams) : undefined;
      const initialRoute =
        pathname === '/leads' ||
        (pathname === '/inbox' &&
          !followUpsId &&
          ['campaigns', 'mailboxes'].includes(url.searchParams.get('tab') || 'mailboxes'));
      if (initialRoute || pathname === '/inbox')
        response.setHeader('Cache-Control', 'private, no-store');
      const directDocument =
        request.method === 'GET' &&
        request.headers['sec-fetch-dest'] === 'document' &&
        ['none', 'same-origin'].includes(request.headers['sec-fetch-site']) &&
        !request.headers.origin &&
        !isMaintaining();
      let rendered = false;
      if (
        initialRoute &&
        directDocument &&
        existsSync(resolve(dist, 'server-render', 'entry-server.js'))
      ) {
        apiRequests++;
        admitted = true;
        try {
          const initial = {};
          if (pathname === '/leads') {
            const filter = new URLSearchParams({
              page: '1',
              q: url.searchParams.get('q') || '',
              market: '',
              grade: '',
              product: '',
              status: '',
            });
            const decorate = business.state().store.development();
            initial.list = { key: filter.toString(), data: library().page(filter, decorate) };
            const id = url.searchParams.get('lead');
            if (id && /^[\w-]{1,100}$/.test(id)) {
              const detail = localDossier(id);
              const { version, ...lead } = decorate({ ...detail.lead, version: detail.version });
              initial.detail = { ...detail, version, lead };
            }
          } else {
            const tab = url.searchParams.get('tab') || 'mailboxes';
            const viewKey =
              tab === 'mailboxes'
                ? 'view=mailboxes'
                : 'view=current&status=all&q=&page=1&pageSize=20';
            initial.outreach = {
              ...(await outreach().state(new URLSearchParams(viewKey))),
              viewKey,
            };
          }
          content = Buffer.from(
            await renderPage(url.pathname + url.search, initial, request.headers.cookie),
          );
          rendered = true;
        } catch (error) {
          if (error.status !== 404) console.warn('服务端首屏不可用：', error.name);
        }
      }
      if (target === resolve(dist, 'index.html')) {
        const links =
          (await preloadPage(pathname)) +
          (pathname === '/inbox' && directDocument
            ? outreachPreloads(url.searchParams, followUpsId)
            : '');
        if (links) content = Buffer.from(content.toString().replace('</head>', links + '</head>'));
      }
      const encodedAsset =
        target.startsWith(resolve(dist, 'assets') + sep) &&
        /\.(js|css)$/.test(target) &&
        (request.headers['accept-encoding'] || '')
          .split(',')
          .some((value) => value.trim() === 'br') &&
        existsSync(target + '.br');
      const compressedPage =
        rendered &&
        (request.headers['accept-encoding'] || '')
          .split(',')
          .some((value) => value.trim() === 'br');
      const compressed =
        !encodedAsset &&
        !compressedPage &&
        ['.html', '.js', '.css', '.svg'].includes(extname(target)) &&
        (request.headers['accept-encoding'] || '').split(',').some((value) => {
          const [encoding, ...parameters] = value.trim().toLowerCase().split(';');
          return (
            encoding === 'gzip' &&
            parameters.every((parameter) => {
              const [name, quality] = parameter.trim().split('=');
              return name === 'q' && Number(quality) > 0 && Number(quality) <= 1;
            })
          );
        });
      if (encodedAsset) content = await readFile(target + '.br');
      else if (compressedPage)
        content = await brotli(content, { params: { [zlib.BROTLI_PARAM_QUALITY]: 4 } });
      else if (compressed) content = await compress(content);
      response.writeHead(200, {
        'Content-Type': types[extname(target)] || 'application/octet-stream',
        'Content-Length': content.length,
        Vary: 'Accept-Encoding',
        ...(/^\/assets\/[\w.-]+-[\w-]{8,}\.(css|js)$/.test(pathname) && extname(target) !== '.html'
          ? { 'Cache-Control': 'private, max-age=31536000, immutable' }
          : {}),
        ...(encodedAsset || compressedPage
          ? { 'Content-Encoding': 'br' }
          : compressed
            ? { 'Content-Encoding': 'gzip' }
            : {}),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
      });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
      json(response, error.status || 500, {
        error: error.status ? error.message : '服务处理失败，请查看本地日志',
      });
    } finally {
      if (admitted) apiRequests--;
    }
  });
  let backgroundStarted = false;
  let maintenanceTimer;
  let cleanupWork;
  let shutdownWork;
  const exports = () =>
    (customerExports ??= new CustomerExports(
      library(),
      () => business.state().store.development(),
      isMaintaining,
    ));
  const contactLookup = () =>
    (contactResearch ??= new ContactResearch(library(), {
      getEnv: () => connections.environment(),
      fetchImpl,
      gatewayRequest: contactGatewayRequest,
      isMaintaining,
      reviewWebsite: (lead, names) =>
        reviewWebsiteContacts(lead, provider.savedContactEvidence(lead), readContactWebsite, names),
    }));
  const acquisitionContactLookupStates = (id) => {
    const entries = jobs().hunterDispatch.forJob(id);
    const results = entries.some((item) => item.state === 'queued')
      ? contactLookup().summaries(
          entries.filter((item) => item.state === 'queued').map((item) => item.hunter_id),
        )
      : new Map();
    return new Map(
      entries.map((item) => [
        item.record_id,
        item.state === 'queued'
          ? { status: 'queued', ...results.get(item.hunter_id), jobId: item.hunter_id }
          : { status: item.state === 'pending' ? 'queued' : item.state, message: item.message },
      ]),
    );
  };
  const dispatchAcquisitionContactLookup = () => {
    batch?.hunterDispatch.dispatch((item) => {
      const manager = contactLookup();
      if (manager.exists(item.hunter_id)) return;
      const lead = manager.directory.lead(item.record_id);
      if (
        domainKey(lead.website) !== item.domain ||
        manager.directory.read(lead).former_website !== undefined
      )
        return '客户官网缺失或已变更，请先核实';
      const decorated = provider.decorateLeads({ leads: [lead] }, { withResponsibilities: true })
        .leads[0];
      if (hasNamedProcurementEmail(decorated, manager.directory.view(lead).owners))
        return '已有可通过商务邮箱联系的采购负责人';
      manager.submit(
        [lead.id],
        library().scope,
        item.hunter_id,
        item.connection_id === '' ? null : (item.connection_id ?? undefined),
      );
    });
  };
  const startBackground = () => {
    if (backgroundStarted || isMaintaining()) return;
    backgroundStarted = true;
    exports().wake();
    plans().start();
    if (env.CUSTOMER_BUSINESS_DB_PATH || env.BATCH_DB_PATH) business.start();
    if (env.OUTREACH_DB_PATH || jobs().outreachJobs().length) outreach().start();
    if (whatsappConfigured(env)) whatsappInbox().start();
  };
  server.on('listening', () => {
    if (localMailInspection) return;
    startBackground();
    maintenanceTimer = setInterval(() => {
      if (isMaintaining()) batch?.abortCollectors();
      else {
        startBackground();
        exports().wake();
        try {
          dispatchAcquisitionContactLookup();
          contactLookup().wake();
        } catch (error) {
          console.error('联系人后台补查暂未启动：' + (error.code || 'unknown'));
        }
        void provider.maintainPageSnapshots()?.catch((error) => {
          console.error('官网快照清理失败：' + error.message);
        });
      }
    }, 1000);
    maintenanceTimer.unref();
    operationalTimer = setInterval(syncOperations, 60000);
    operationalTimer.unref();
  });
  server.on('close', () => {
    shuttingDown = true;
    for (const upload of materialUploads.values()) upload.dispose();
    materialUploads.clear();
    clearInterval(maintenanceTimer);
    clearInterval(operationalTimer);
    void brandingCache.close();
    if (outbound) void outbound.close();
    const cleanup = async () => {
      const customerSync = provider.closeArchive?.();
      if (customerSync) await Promise.allSettled([customerSync]);
      leadLibrary?.close();
      products?.close();
      productKnowledge?.close();
      await provider.close();
    };
    const pending = [
      batch?.close(),
      business.close(),
      whatsapp?.close(),
      contactResearch?.running,
    ].filter(Boolean);
    cleanupWork = Promise.allSettled(pending).then(cleanup);
    void cleanupWork.catch((error) => console.error(error.message));
    schedules?.close();
  });
  server.shutdown = () => {
    if (shutdownWork) return shutdownWork;
    shuttingDown = true;
    batch?.abortCollectors();
    shutdownWork = new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    ).then(() => cleanupWork);
    return shutdownWork;
  };
  return server;
}
