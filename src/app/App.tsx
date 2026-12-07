import { createPortal } from 'react-dom';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
  Bell,
  Building2,
  MessagesSquare,
  Check,
  ChevronDown,
  LayoutDashboard,
  MessageSquare,
  FolderOpen,
  Files,
  Menu,
  Settings2,
  UsersRound,
  X,
  Zap,
} from 'lucide-react';
import { useWorkspace } from './WorkspaceProvider';
import { overviewApi } from '../services/overview';
import type { OverviewData } from '../services/overview';
import { OverviewReminders } from '../components/OverviewReminders';
import type { InitialPage } from './initialPage';
import { leadLibrary as defaultLibrary, type LeadLibraryClient } from '../services/leadLibrary';
import { outreachApi, type OutreachState } from '../outreachApi';
import { mailFollowupsPath } from '../domain/outreach-page-paths.mjs';
import { AccountMenu, type WorkspaceAccount } from './AccountMenu';
const routeLoaders = {
  '/': () => import('../pages/Dashboard').then(({ Dashboard }) => ({ default: Dashboard })),
  '/automation': () =>
    import('../pages/Automation').then(({ Automation }) => ({ default: Automation })),
  '/leads': () =>
    import('../pages/LeadLibrary').then(({ LeadLibrary }) => ({ default: LeadLibrary })),
  '/inbox': () =>
    import('../pages/OutreachCommunication').then(({ OutreachCommunication }) => ({
      default: OutreachCommunication,
    })),
  '/social': () => import('../pages/SocialCommunicationPrototype'),
  '/documents': () =>
    import('../pages/TradeDocuments').then(({ TradeDocuments }) => ({ default: TradeDocuments })),
  '/materials': () =>
    import('../pages/ProductKnowledge').then(({ ProductKnowledgePage }) => ({
      default: ProductKnowledgePage,
    })),
  '/settings': () =>
    import('../pages/ApiConnections').then(({ ApiConnections }) => ({ default: ApiConnections })),
};
type PageComponents = {
  [Path in keyof typeof routeLoaders]?: Awaited<ReturnType<(typeof routeLoaders)[Path]>>['default'];
};

export async function loadPageComponent(path: string): Promise<PageComponents | undefined> {
  if (!Object.hasOwn(routeLoaders, path)) return;
  const { default: Page } = await routeLoaders[path as keyof typeof routeLoaders]();
  return { [path]: Page };
}

const LazyDashboard = lazy(routeLoaders['/']);
const LazyAutomation = lazy(routeLoaders['/automation']);
const LazyLeadLibrary = lazy(routeLoaders['/leads']);
const LazyCommunication = lazy(routeLoaders['/inbox']);
const LazySocialCommunication = lazy(routeLoaders['/social']);
const LazyTradeDocuments = lazy(routeLoaders['/documents']);
const LazyMaterials = lazy(routeLoaders['/materials']);
const LazyApiConnections = lazy(routeLoaders['/settings']);

const nav = [
  { path: '/', name: '运营总览', icon: LayoutDashboard },
  { path: '/automation', name: '获客任务', icon: Zap },
  { path: '/leads', name: '客户库', icon: UsersRound },
  { path: '/inbox', name: '邮件中心', icon: MessageSquare },
  { path: '/social', name: '社媒沟通', icon: MessagesSquare },
  { path: '/documents', name: '单据平台', icon: Files },
  { path: '/materials', name: '素材库', icon: FolderOpen },
  { path: '/settings', name: 'API 连接', icon: Settings2 },
];
function LegacyFollowups() {
  const { search, hash } = useLocation();
  return <Navigate to={mailFollowupsPath(new URLSearchParams(search)) + hash} replace />;
}

function WorkspaceNavigation({ onNavigate }: { onNavigate: () => void }) {
  const [hint, setHint] = useState<{ name: string; left: number; top: number } | null>(null);
  function showLabel(link: HTMLAnchorElement, name: string) {
    if (!window.matchMedia('(min-width: 761px)').matches) return;
    const { right, top, height } = link.getBoundingClientRect();
    setHint({ name, left: right + 8, top: top + height / 2 });
  }
  useEffect(() => {
    if (!hint) return;
    const hide = () => setHint(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', hide);
    window.addEventListener('scroll', hide, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', hide);
      window.removeEventListener('scroll', hide, true);
    };
  }, [hint]);
  return (
    <>
      <nav aria-label="主导航">
        {nav.map(({ path, name, icon: Icon }) => (
          <NavLink
            key={path}
            aria-label={name}
            to={path}
            end={path === '/'}
            onPointerEnter={(event) => {
              if (event.pointerType !== 'touch') showLabel(event.currentTarget, name);
            }}
            onPointerLeave={() => setHint(null)}
            onFocus={(event) => {
              if (event.currentTarget.matches(':focus-visible'))
                showLabel(event.currentTarget, name);
            }}
            onBlur={() => setHint(null)}
            onClick={() => {
              setHint(null);
              onNavigate();
            }}
            className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
          >
            <Icon size={18} />
            <span>{name}</span>
          </NavLink>
        ))}
      </nav>
      {hint &&
        createPortal(
          <div
            key={hint.name}
            aria-hidden="true"
            className="workspace-nav-hint"
            style={{ left: hint.left, top: hint.top }}
          >
            {hint.name}
          </div>,
          document.body,
        )}
    </>
  );
}
export function App({
  library,
  initial,
  pageComponents,
  account,
}: {
  library?: LeadLibraryClient;
  initial?: InitialPage;
  pageComponents?: PageComponents;
  account?: WorkspaceAccount;
} = {}) {
  const Dashboard = pageComponents?.['/'] ?? LazyDashboard;
  const Automation = pageComponents?.['/automation'] ?? LazyAutomation;
  const LeadPage = pageComponents?.['/leads'] ?? LazyLeadLibrary;
  const CommunicationPage = pageComponents?.['/inbox'] ?? LazyCommunication;
  const SocialCommunication = pageComponents?.['/social'] ?? LazySocialCommunication;
  const TradeDocuments = pageComponents?.['/documents'] ?? LazyTradeDocuments;
  const Materials = pageComponents?.['/materials'] ?? LazyMaterials;
  const ApiConnections = pageComponents?.['/settings'] ?? LazyApiConnections;
  const { toast, notify } = useWorkspace();
  const location = useLocation();
  const taskBehindSettings =
    location.pathname === '/settings' && location.state?.sourceTask?.pathname === '/automation'
      ? location.state.sourceTask
      : undefined;
  const navigate = useNavigate();
  const [mobile, setMobile] = useState(false);
  const [notifications, setNotifications] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  function closeNavigation() {
    setMobile(false);
    setNotifications(false);
  }
  useEffect(() => {
    if (!mobile) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || notifications) return;
      setMobile(false);
      menuButton.current?.focus();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [mobile, notifications]);
  const notificationButton = useRef<HTMLButtonElement>(null);
  const notificationPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!notifications) return;
    notificationPanel.current?.focus();
    const dismiss = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !notificationButton.current?.contains(event.target) &&
        !notificationPanel.current?.contains(event.target)
      )
        setNotifications(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setNotifications(false);
        notificationButton.current?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [notifications]);
  const [reminders, setReminders] = useState<OverviewData | null>(null);
  const [reminderLoading, setReminderLoading] = useState(false);
  const [reminderError, setReminderError] = useState('');
  const [reminderRevision, setReminderRevision] = useState(0);
  const [reminderCount, setReminderCount] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setReminderLoading(true);
    setReminderError('');
    const read = notifications
      ? overviewApi.get('7d', controller.signal)
      : overviewApi.reminderCount(controller.signal);
    void read
      .then(
        (value) => {
          if (controller.signal.aborted) return;
          if (typeof value === 'number') setReminderCount(value);
          else {
            setReminders(value);
            setReminderCount((value.metrics.dueTasks || 0) + (value.products.draft || 0));
          }
        },
        () => {
          if (!controller.signal.aborted) setReminderError('提醒读取失败，请关闭后重试');
        },
      )
      .finally(() => {
        if (!controller.signal.aborted) setReminderLoading(false);
      });
    return () => controller.abort();
  }, [notifications, reminderRevision]);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== 'hidden') setReminderRevision((value) => value + 1);
    };
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  const boot = useRef(initial);
  const initialLocationKey = useRef(location.key);
  const initialPage = location.key === initialLocationKey.current ? boot.current : undefined;
  useEffect(() => {
    if (location.key !== initialLocationKey.current) boot.current = undefined;
  }, [location.key]);
  const outreachPages = useRef<Pick<InitialPage, 'outreach'>>({});
  const warmed = useRef(false);
  useEffect(() => {
    if (location.pathname === '/settings') {
      outreachPages.current = {};
      warmed.current = false;
    }
    if (warmed.current || !['/', '/leads', '/inbox'].includes(location.pathname)) return;
    const customerList = library ?? defaultLibrary;
    const pages = outreachPages.current;
    const inbox = location.pathname === '/inbox';
    const tab = new URLSearchParams(location.search).get('tab') || 'mailboxes';
    const warm = () => {
      if (warmed.current || document.hidden) return;
      warmed.current = true;
      if (location.pathname !== '/leads' && !customerList.cachedList())
        void customerList
          .list('page=1&q=&market=&grade=&product=&status=', false, true)
          .catch(() => {});
      const viewKey = 'view=current&status=all&q=&page=1&pageSize=20';
      if (!pages.outreach && !(inbox && tab === 'campaigns'))
        void outreachApi<OutreachState>('/state?' + viewKey)
          .then((data) => {
            pages.outreach ??= { ...data, viewKey };
          })
          .catch(() => {});
    };
    const timer = window.setTimeout(warm, inbox ? 1000 : 150);
    document.addEventListener('visibilitychange', warm);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', warm);
    };
  }, [library, location.pathname, location.search]);
  useEffect(() => {
    document.getElementById('root')?.setAttribute('data-interactive', 'true');
  }, []);
  return (
    <div className="app-shell workspace-shell">
      {mobile && (
        <button className="sidebar-shade" aria-label="关闭导航" onClick={closeNavigation} />
      )}
      <aside id="workspace-navigation" className={`sidebar ${mobile ? 'open' : ''}`}>
        <NavLink
          className="brand"
          to="/"
          aria-label="ShadeFlow 首页"
          title="ShadeFlow 首页"
          onClick={closeNavigation}
        >
          <span className="brand-mark">
            <span />
            <span />
            <span />
            <span />
          </span>
          <span>
            ShadeFlow
            <small>外贸窗饰获客工作台</small>
          </span>
        </NavLink>
        <button
          className="workspace-switch"
          onClick={() => {
            closeNavigation();
            navigate('/settings');
          }}
        >
          <span className="workspace-logo">
            <Building2 size={20} />
          </span>
          <span>
            <strong>窗饰出海项目</strong>
            <small>获客与客户运营工作区</small>
          </span>
          <ChevronDown size={14} />
        </button>
        <WorkspaceNavigation onNavigate={closeNavigation} />
        <div className="sidebar-bottom">
          <button
            ref={notificationButton}
            type="button"
            className="workspace-account-trigger notification-button"
            aria-label="通知"
            title="通知"
            aria-expanded={notifications}
            aria-controls={notifications ? 'notification-panel' : undefined}
            onClick={() => setNotifications(!notifications)}
          >
            <span className="team-avatar" aria-hidden="true">
              <Bell size={17} />
              {reminderCount > 0 && <i />}
            </span>
            <span className="workspace-account-label">通知</span>
          </button>
          <AccountMenu account={account} />
        </div>
      </aside>
      {notifications && (
        <div
          ref={notificationPanel}
          id="notification-panel"
          className="workspace-notification-popup"
          role="region"
          aria-label="待处理提醒"
          tabIndex={-1}
        >
          <OverviewReminders
            data={reminders}
            loading={reminderLoading}
            error={reminderError}
            onOpen={(to) => {
              closeNavigation();
              navigate(to);
            }}
          />
        </div>
      )}
      <div className="main-shell">
        <button
          ref={menuButton}
          type="button"
          className="icon-button mobile-menu workspace-menu-button"
          aria-label="展开导航"
          aria-expanded={mobile}
          aria-controls="workspace-navigation"
          onClick={() => (mobile ? closeNavigation() : setMobile(true))}
        >
          <Menu size={20} />
        </button>
        <main>
          <Suspense fallback={<p role="status">正在读取页面…</p>}>
            <Routes location={taskBehindSettings || location}>
              <Route path="/" element={<Dashboard />} />
              <Route
                path="/leads"
                element={
                  <LeadPage
                    library={library}
                    initialKey={initialPage?.list?.key}
                    initialDetailId={initialPage?.detail?.lead.id}
                  />
                }
              />
              <Route path="/tasks" element={<LegacyFollowups />} />
              <Route path="/business" element={<LegacyFollowups />} />
              <Route path="/documents" element={<TradeDocuments />} />
              <Route path="/materials" element={<Materials />} />
              <Route path="/campaigns" element={<Navigate to="/inbox?tab=campaigns" replace />} />
              <Route
                path="/inbox"
                element={<CommunicationPage initial={initialPage} pages={outreachPages.current} />}
              />
              <Route path="/social" element={<SocialCommunication />} />
              <Route
                path="/automation"
                element={
                  <div
                    hidden={!!taskBehindSettings}
                    style={!taskBehindSettings ? { display: 'contents' } : undefined}
                  >
                    <Automation customsSettingsOpen={!!taskBehindSettings} />
                  </div>
                }
              />
              <Route path="/reports" element={<Navigate to="/" replace />} />
              <Route path="/settings" element={<ApiConnections />} />
              <Route
                path="*"
                element={
                  <div className="not-found">
                    <h1>这个页面还没有内容</h1>
                    <NavLink className="btn primary" to="/">
                      返回工作台
                    </NavLink>
                  </div>
                }
              />
            </Routes>
            {taskBehindSettings && <ApiConnections />}
          </Suspense>
        </main>
      </div>
      {toast && (
        <div className="toast" role="status">
          <Check size={17} />
          {toast}
          <button aria-label="关闭通知" className="icon-button" onClick={() => notify('')}>
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
