import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './App.css';
import IngestionScreen from './screens/IngestionScreen.jsx';
import QueryWorkspaceScreen from './screens/QueryWorkspaceScreen.jsx';
import {
  clearAuthSession,
  getStoredAuthSession,
  getWorkspaceAiConfig,
  setAccessToken,
  setActiveWorkspaceId,
  setStoredWorkspace,
} from './services/apiClient.js';
import { getAiEngineSummary, normalizeAiConfigResponse } from './utils/aiEngine.js';
import { supabase } from './services/supabaseClient.js';

const SIGN_IN_PAGE = 'Sign in';
const DEFAULT_AUTHENTICATED_PAGE = 'Dashboard';

const PAGE_TO_PATH = {
  [SIGN_IN_PAGE]: '/login',
  Dashboard: '/dashboard',
  'Knowledge Ingestion': '/ingestion',
  'Query Workspace': '/query',
  'Trace Inspector': '/traces',
  Evaluations: '/evals',
  'Workspace Admin': '/admin',
  Settings: '/settings',
};

const PATH_TO_PAGE = {
  '/': DEFAULT_AUTHENTICATED_PAGE,
  '/login': SIGN_IN_PAGE,
  '/dashboard': 'Dashboard',
  '/ingestion': 'Knowledge Ingestion',
  '/query': 'Query Workspace',
  '/traces': 'Trace Inspector',
  '/evals': 'Evaluations',
  '/admin': 'Workspace Admin',
  '/settings': 'Settings',
};

function normalizePathname(pathname) {
  const cleaned = String(pathname || '/').trim().replace(/\/+$/, '');
  if (!cleaned) return '/';
  return cleaned.startsWith('/') ? cleaned.toLowerCase() : `/${cleaned.toLowerCase()}`;
}

function getPageFromPathname(pathname) {
  return PATH_TO_PAGE[normalizePathname(pathname)] || null;
}

function getPathForPage(page) {
  return PAGE_TO_PATH[page] || '/dashboard';
}

function isPasswordRecoveryUrl() {
  if (typeof window === 'undefined') return false;
  try {
    const hashRaw = window.location.hash ? window.location.hash.replace(/^#/, '') : '';
    const hashParams = new URLSearchParams(hashRaw);
    const queryParams = new URLSearchParams(window.location.search);
    return (
      hashParams.get('type') === 'recovery' ||
      queryParams.get('type') === 'recovery'
    );
  } catch {
    return false;
  }
}

function hasOAuthCallbackInUrl() {
  if (typeof window === 'undefined') return false;
  try {
    const hashRaw = window.location.hash ? window.location.hash.replace(/^#/, '') : '';
    const hashParams = new URLSearchParams(hashRaw);
    const queryParams = new URLSearchParams(window.location.search);
    return Boolean(
      hashParams.get('access_token') ||
        hashParams.get('refresh_token') ||
        hashParams.get('error') ||
        hashParams.get('error_description') ||
        queryParams.get('code') ||
        queryParams.get('error') ||
        queryParams.get('error_description'),
    );
  } catch {
    return false;
  }
}

function hasAuthErrorInUrl() {
  if (typeof window === 'undefined') return false;
  try {
    const hashRaw = window.location.hash ? window.location.hash.replace(/^#/, '') : '';
    const hashParams = new URLSearchParams(hashRaw);
    const queryParams = new URLSearchParams(window.location.search);
    return Boolean(
      hashParams.get('error') ||
        hashParams.get('error_description') ||
        queryParams.get('error') ||
        queryParams.get('error_description'),
    );
  } catch {
    return false;
  }
}

function getInitialAppState() {
  const storedSession = getStoredAuthSession();
  const recoveryUrl = isPasswordRecoveryUrl();

  if (recoveryUrl) {
    return {
      authSession: storedSession,
      activePage: SIGN_IN_PAGE,
      isPasswordRecovery: true,
    };
  }

  if (hasAuthErrorInUrl()) {
    return {
      authSession: null,
      activePage: SIGN_IN_PAGE,
      isPasswordRecovery: false,
    };
  }

  if (!storedSession) {
    return {
      authSession: null,
      activePage: SIGN_IN_PAGE,
      isPasswordRecovery: false,
    };
  }

  const pageFromPath =
    typeof window !== 'undefined' ? getPageFromPathname(window.location.pathname) : null;
  const initialPage =
    pageFromPath && pageFromPath !== SIGN_IN_PAGE ? pageFromPath : DEFAULT_AUTHENTICATED_PAGE;

  return {
    authSession: storedSession,
    activePage: initialPage,
    isPasswordRecovery: false,
  };
}

const EvaluationScreen = lazy(() => import('./screens/EvaluationScreen.jsx'));
const SettingsScreen = lazy(() => import('./screens/SettingsScreen.jsx'));
const TraceInspectorScreen = lazy(() => import('./screens/TraceInspectorScreen.jsx'));
const WorkspaceAdminScreen = lazy(() => import('./screens/WorkspaceAdminScreen.jsx'));
const AuthenticationScreen = lazy(() => import('./screens/AuthenticationScreen.jsx'));

const navigation = [
  { label: 'Dashboard', icon: 'grid' },
  { label: 'Knowledge Ingestion', icon: 'database', badge: '24' },
  { label: 'Query Workspace', icon: 'search' },
  { label: 'Trace Inspector', icon: 'nodes' },
  { label: 'Evaluations', icon: 'chart' },
  { label: 'Workspace Admin', icon: 'users' },
];

const queryActivity = [
  { title: 'What caused the Redis timeout in payments?', user: 'Riya K.', time: '2 min ago', trace: 'tr_7f92a', status: 'Verified', duration: '2.14s' },
  { title: 'Which RFC superseded the v1 rate limit?', user: 'Marcus L.', time: '18 min ago', trace: 'tr_2d610', status: 'Conflict found', duration: '3.08s' },
  { title: 'AuthService default port', user: 'Amara O.', time: '46 min ago', trace: 'tr_765b4', status: 'Verified', duration: '0.42s' },
  { title: 'How do we rotate staging credentials?', user: 'Riya K.', time: '1 hr ago', trace: 'tr_9a30c', status: 'In review', duration: '1.76s' },
];

const initialIngestionJobs = [
  { id: 'job-1', name: 'incident-redis-timeout.md', file: 'Markdown · 4 chunks', stage: 'Chunking', progress: 72, status: 'Processing' },
  { id: 'job-2', name: 'api-gateway-changelog.json', file: 'Webhook · 12 chunks', stage: 'Embedding', progress: 38, status: 'Processing' },
  { id: 'job-3', name: 'on-call-notes-dec-24.txt', file: 'Plain text · 8 chunks', stage: 'Validation', progress: 0, status: 'Failed' },
];

const initialDeadLetterJobs = [
  { id: 'dlq-1', name: 'sync-confluence-space', detail: 'Rate limit exceeded · 3 attempts', time: '12 min ago' },
  { id: 'dlq-2', name: 'rebuild-knowledge-index', detail: 'Worker timeout · 5 attempts', time: '38 min ago' },
];

const icons = {
  grid: <><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.5" /></>,
  database: <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5" /><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" /></>,
  search: <><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></>,
  nodes: <><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="7" r="2.5" /><circle cx="12" cy="18" r="2.5" /><path d="m8.3 7 7.2-.2M7.5 8.2l3.4 7.4m5.7-6.4-3.3 6.5" /></>,
  users: <><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="10" cy="7" r="4" /><path d="M20 21v-2a4 4 0 0 0-3-3.87m-1-11.13a4 4 0 0 1 0 7.75" /></>,
  chart: <><path d="M4 19V5m0 14h17" /><path d="m7 15 4-4 3 2 6-7" /><path d="M17 6h3v3" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.6a8 8 0 0 1-1.8 1l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.8-1l-1.7.6-1.4-2.4L7.1 15a8 8 0 0 1 0-2l-1.4-1.1 1.4-2.4 1.7.6a8 8 0 0 1 1.8-1l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.8 1l1.7-.6 1.4 2.4-1.4 1.1a8 8 0 0 1-.1 2Z" transform="translate(-1 -1)" /></>,
  bell: <><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  file: <><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Z" /><path d="M13 3v7h7M8 15h8m-8 3h6" /></>,
  spark: <><path d="m12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3Z" /><path d="m19 16 .8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z" /></>,
  arrow: <><path d="M5 12h14m-6-6 6 6-6 6" /></>,
  dots: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
};

function Icon({ name, size = 18, className = '' }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {icons[name]}
    </svg>
  );
}

function getInitials(name, fallback = 'VX') {
  const cleaned = String(name || '').trim();
  if (!cleaned) return fallback;
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

function UserAvatar({ user, initials, className = '' }) {
  const [failedUrl, setFailedUrl] = useState('');
  const rawUrl = user?.avatar_url || '';
  const avatarUrl = rawUrl && rawUrl !== failedUrl ? rawUrl : null;

  if (avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt={user?.full_name || user?.email || 'User avatar'}
        className={`${className} user-avatar-img`}
        referrerPolicy="no-referrer"
        onError={() => setFailedUrl(rawUrl)}
      />
    );
  }

  return <span className={className}>{initials}</span>;
}

function App() {
  const [initialAppState] = useState(getInitialAppState);
  const [activePage, setActivePage] = useState(initialAppState.activePage);
  const [authSession, setAuthSession] = useState(initialAppState.authSession);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState(initialAppState.isPasswordRecovery);
  const [search, setSearch] = useState('');
  const [activeTheme, setActiveTheme] = useState('Dark');
  const [showNotifications, setShowNotifications] = useState(false);
  const [showProfileMenu, setShowProfileMenu] = useState(false);
  const [ingestionJobs, setIngestionJobs] = useState(initialIngestionJobs);
  const [deadLetterJobs, setDeadLetterJobs] = useState(initialDeadLetterJobs);
  const [workspaceSettings, setWorkspaceSettings] = useState(null);
  const [aiConfigState, setAiConfigState] = useState({ workspaceId: '', config: null });
  const [selectedQuery, setSelectedQuery] = useState(null);
  const [retryMessage, setRetryMessage] = useState('');

  const authSessionRef = useRef(authSession);
  const isPasswordRecoveryRef = useRef(isPasswordRecovery);

  useEffect(() => {
    authSessionRef.current = authSession;
  }, [authSession]);

  useEffect(() => {
    isPasswordRecoveryRef.current = isPasswordRecovery;
  }, [isPasswordRecovery]);

  const navigateToPage = useCallback((nextPage, { replace = false } = {}) => {
    const targetPage = PAGE_TO_PATH[nextPage] ? nextPage : DEFAULT_AUTHENTICATED_PAGE;
    const targetPath = getPathForPage(targetPage);

    setActivePage(targetPage);

    if (typeof window !== 'undefined' && window.history) {
      const currentPath = normalizePathname(window.location.pathname);
      if (replace) {
        window.history.replaceState({ page: targetPage }, '', targetPath);
      } else if (currentPath !== targetPath) {
        window.history.pushState({ page: targetPage }, '', targetPath);
      } else if (window.history.state?.page !== targetPage) {
        window.history.replaceState({ page: targetPage }, '', targetPath);
      }
    }
  }, []);

  const currentUser = authSession?.user || null;
  const workspaces = Array.isArray(authSession?.workspaces) ? authSession.workspaces : [];
  const activeWorkspace = authSession?.workspace || workspaces[0] || null;
  const activeWorkspaceId = authSession?.activeWorkspaceId || activeWorkspace?.id || '';
  const activeWorkspaceSlug = activeWorkspace?.name || 'prod-core';
  const workspaceAiConfig =
    aiConfigState.workspaceId === activeWorkspaceId ? aiConfigState.config : null;
  const aiEngineSummary = useMemo(
    () => getAiEngineSummary(workspaceAiConfig),
    [workspaceAiConfig],
  );
  const workspaceName =
    workspaceSettings?.workspaceName ||
    activeWorkspace?.display_name ||
    activeWorkspace?.name ||
    'Platform team';
  const displayName =
    currentUser?.full_name ||
    (currentUser?.email ? currentUser.email.split('@')[0] : '') ||
    'Workspace User';
  const displaySubtitle =
    currentUser?.email ||
    (authSession?.mode === 'demo' ? 'Demo reviewer' : 'Workspace member');
  const userInitials = getInitials(displayName, 'VX');
  const greetingFirstName = displayName.split(/\s+/)[0] || 'there';

  const filteredQueries = useMemo(
    () => queryActivity.filter((item) => item.title.toLowerCase().includes(search.toLowerCase()) || item.user.toLowerCase().includes(search.toLowerCase())),
    [search],
  );

  // Sync initial URL and handle browser Back / Forward navigation.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.history) return undefined;

    if (!isPasswordRecoveryRef.current && !hasOAuthCallbackInUrl()) {
      if (authSessionRef.current) {
        const currentPath = normalizePathname(window.location.pathname);
        const pageFromPath = getPageFromPathname(currentPath);
        const targetPage =
          pageFromPath && pageFromPath !== SIGN_IN_PAGE
            ? pageFromPath
            : DEFAULT_AUTHENTICATED_PAGE;
        const targetPath = getPathForPage(targetPage);
        window.history.replaceState({ page: targetPage }, '', targetPath);
      } else if (normalizePathname(window.location.pathname) !== '/login') {
        window.history.replaceState({ page: SIGN_IN_PAGE }, '', '/login');
      }
    }

    const handlePopState = (event) => {
      const rawPath = window.location.pathname;
      const targetFromPath = getPageFromPathname(rawPath);
      const targetFromState = event.state?.page;
      const resolvedPage =
        targetFromPath || (PAGE_TO_PATH[targetFromState] ? targetFromState : null);

      if (isPasswordRecoveryRef.current) {
        setActivePage(SIGN_IN_PAGE);
        return;
      }

      if (authSessionRef.current) {
        if (!resolvedPage || resolvedPage === SIGN_IN_PAGE) {
          window.history.replaceState({ page: DEFAULT_AUTHENTICATED_PAGE }, '', '/dashboard');
          setActivePage(DEFAULT_AUTHENTICATED_PAGE);
          return;
        }
        if (normalizePathname(rawPath) === '/') {
          window.history.replaceState({ page: DEFAULT_AUTHENTICATED_PAGE }, '', '/dashboard');
        }
        setShowNotifications(false);
        setShowProfileMenu(false);
        setSelectedQuery(null);
        setActivePage(resolvedPage);
        return;
      }

      if (resolvedPage !== SIGN_IN_PAGE) {
        window.history.replaceState({ page: SIGN_IN_PAGE }, '', '/login');
      }
      setActivePage(SIGN_IN_PAGE);
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  // Keep Supabase session fresh and handle PASSWORD_RECOVERY / SIGNED_OUT events.
  useEffect(() => {
    if (!supabase) return undefined;

    let cancelled = false;

    if (authSession?.mode === 'supabase' && !isPasswordRecovery) {
      supabase.auth
        .getSession()
        .then(({ data, error }) => {
          if (cancelled || error || isPasswordRecoveryRef.current) return;
          if (!data?.session?.access_token) {
            clearAuthSession();
            authSessionRef.current = null;
            setAuthSession(null);
            setWorkspaceSettings(null);
            navigateToPage(SIGN_IN_PAGE, { replace: true });
          } else if (data.session.access_token !== authSessionRef.current?.accessToken) {
            setAccessToken(data.session.access_token);
            setAuthSession((current) =>
              current ? { ...current, accessToken: data.session.access_token } : current,
            );
          }
        })
        .catch(() => {
          // Keep stored session on transient offline errors.
        });
    }

    const listener = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') {
        isPasswordRecoveryRef.current = true;
        setIsPasswordRecovery(true);
        setShowProfileMenu(false);
        setShowNotifications(false);
        setActivePage(SIGN_IN_PAGE);
        return;
      }

      if (event === 'SIGNED_OUT') {
        if (authSessionRef.current?.mode === 'supabase') {
          clearAuthSession();
          authSessionRef.current = null;
          isPasswordRecoveryRef.current = false;
          setAuthSession(null);
          setWorkspaceSettings(null);
          setIsPasswordRecovery(false);
          navigateToPage(SIGN_IN_PAGE, { replace: true });
        }
      } else if (event === 'TOKEN_REFRESHED' && session?.access_token) {
        if (authSessionRef.current?.mode === 'supabase' && !isPasswordRecoveryRef.current) {
          setAccessToken(session.access_token);
          setAuthSession((current) =>
            current ? { ...current, accessToken: session.access_token } : current,
          );
        }
      }
    });

    return () => {
      cancelled = true;
      listener?.data?.subscription?.unsubscribe?.();
    };
  }, [authSession?.mode, isPasswordRecovery, navigateToPage]);

  const handleAuthenticated = (session) => {
    authSessionRef.current = session;
    isPasswordRecoveryRef.current = false;
    setAuthSession(session);
    setIsPasswordRecovery(false);
    setWorkspaceSettings(null);
    setShowProfileMenu(false);
    setShowNotifications(false);
    navigateToPage(DEFAULT_AUTHENTICATED_PAGE, { replace: true });
  };

  const handleExitRecovery = () => {
    isPasswordRecoveryRef.current = false;
    setIsPasswordRecovery(false);
    navigateToPage(SIGN_IN_PAGE, { replace: true });
  };

  const handleAiConfigChange = useCallback(
    (nextConfig) => {
      setAiConfigState({
        workspaceId: activeWorkspaceId,
        config: normalizeAiConfigResponse(nextConfig),
      });
    },
    [activeWorkspaceId],
  );

  // Automatically fetch persisted BYOK AI configuration on login, reload, and workspace switch.
  useEffect(() => {
    if (!authSession || !activeWorkspaceId) return undefined;
    const controller = new AbortController();
    let cancelled = false;

    getWorkspaceAiConfig({ signal: controller.signal })
      .then((data) => {
        if (cancelled) return;
        setAiConfigState({
          workspaceId: activeWorkspaceId,
          config: normalizeAiConfigResponse(data),
        });
      })
      .catch(() => {
        // Non-blocking: fall back to Platform Default display until Settings loads.
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [authSession, activeWorkspaceId]);

  const handleSignOut = async () => {
    setShowProfileMenu(false);
    setShowNotifications(false);
    if (supabase && authSession?.mode === 'supabase') {
      try {
        await supabase.auth.signOut();
      } catch {
        // Proceed with local sign-out even if remote revocation fails offline.
      }
    }
    clearAuthSession();
    authSessionRef.current = null;
    isPasswordRecoveryRef.current = false;
    setAuthSession(null);
    setIsPasswordRecovery(false);
    setWorkspaceSettings(null);
    setAiConfigState({ workspaceId: '', config: null });
    navigateToPage(SIGN_IN_PAGE, { replace: true });
  };

  const handleWorkspaceChange = (nextWorkspaceId) => {
    const nextWs = workspaces.find((ws) => ws.id === nextWorkspaceId || ws.name === nextWorkspaceId);
    if (!nextWs) return;
    setActiveWorkspaceId(nextWs.id);
    setStoredWorkspace(nextWs);
    setAuthSession((current) =>
      current ? { ...current, workspace: nextWs, activeWorkspaceId: nextWs.id } : current,
    );
  };

  const retryIngestionJob = (jobId) => {
    setIngestionJobs((jobs) => jobs.map((job) => (
      job.id === jobId ? { ...job, progress: 0, status: 'Queued', stage: 'Waiting' } : job
    )));
    setRetryMessage('Ingestion retry queued.');
  };

  const retryDeadLetterJob = (job) => {
    setDeadLetterJobs((jobs) => jobs.filter((item) => item.id !== job.id));
    setRetryMessage(`${job.name} retry queued.`);
  };

  if (isPasswordRecovery || !authSession || activePage === SIGN_IN_PAGE) {
    return (
      <Suspense fallback={<div className="auth-loading">Loading Veridex...</div>}>
        <AuthenticationScreen
          Icon={Icon}
          theme={activeTheme}
          initialMode={isPasswordRecovery ? 'recovery' : 'signin'}
          onAuthenticated={handleAuthenticated}
          onExitRecovery={handleExitRecovery}
        />
      </Suspense>
    );
  }

  return (
    <div className="app-shell" data-theme={activeTheme}>
      <aside className="sidebar">
        <a
          className="brand"
          href="/dashboard"
          onClick={(event) => {
            event.preventDefault();
            navigateToPage('Dashboard');
          }}
          aria-label="Veridex dashboard"
        >
          <span className="brand-mark"><Icon name="grid" size={19} /></span>
          <span>veridex<span className="brand-period">.</span></span>
        </a>

        <button className="workspace-switcher" type="button">
          <span className="workspace-avatar">{getInitials(workspaceName, 'P').slice(0, 1)}</span>
          <span className="workspace-copy"><strong>{workspaceName}</strong><small>{activeWorkspaceSlug}</small></span>
          <span className="chevron">⌄</span>
        </button>

        <p className="nav-label">Workspace</p>
        <nav className="primary-nav" aria-label="Main navigation">
          {navigation.map((item) => (
            <button
              className={`nav-item${activePage === item.label ? ' is-active' : ''}`}
              key={item.label}
              type="button"
              onClick={() => navigateToPage(item.label)}
              aria-current={activePage === item.label ? 'page' : undefined}
            >
              <Icon name={item.icon} />
              <span>{item.label}</span>
              {item.badge && <span className="nav-badge">{item.badge}</span>}
            </button>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <div className="knowledge-progress">
            <div className="progress-heading"><span>Knowledge base</span><strong>24%</strong></div>
            <div className="progress-track"><span /></div>
            <small>24 of 100 documents indexed</small>
          </div>
          <button className={`nav-item settings-link${activePage === 'Settings' ? ' is-active' : ''}`} type="button" onClick={() => navigateToPage('Settings')} aria-current={activePage === 'Settings' ? 'page' : undefined}>
            <Icon name="settings" /><span>Settings</span>
          </button>
          <div className="profile">
            <UserAvatar user={currentUser} initials={userInitials} className="profile-avatar" />
            <div className="profile-copy">
              <strong title={displayName}>{displayName}</strong>
              <small title={displaySubtitle}>{displaySubtitle}</small>
            </div>
          </div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumbs"><span>{workspaceName}</span><span className="crumb-divider">/</span><strong>{activePage}</strong></div>
          <div className="topbar-actions">
            <label className="global-search">
              <Icon name="search" size={17} />
              <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search anything..." aria-label="Search Veridex workspace" />
              <kbd>⌘ K</kbd>
            </label>
            <label className="project-select-wrap">
              <span className="sr-only">Current project</span>
              <select
                className="project-select"
                value={activeWorkspace?.id || activeWorkspaceSlug}
                onChange={(event) => handleWorkspaceChange(event.target.value)}
                aria-label="Current project"
              >
                {workspaces.length > 0 ? (
                  workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>{ws.name}</option>
                  ))
                ) : (
                  <option value={activeWorkspaceSlug}>{activeWorkspaceSlug}</option>
                )}
              </select>
            </label>
            <div className="system-status-chip"><i className="status-dot green" /> <span>Operational</span></div>
            <div className="notification-wrap">
              <button className="icon-button notification-button" type="button" aria-label="Notifications" aria-expanded={showNotifications} aria-controls="notification-popover" onClick={() => { setShowNotifications((visible) => !visible); setShowProfileMenu(false); }}>
                <Icon name="bell" size={19} /><span className="notification-dot" />
              </button>
              {showNotifications && (
                <div className="notification-popover" id="notification-popover" role="region" aria-label="Notifications">
                  <div className="popover-title"><strong>Notifications</strong><span>2 new</span></div>
                  <p><i className="status-dot green" /> Knowledge sync completed <small>4 min ago</small></p>
                  <p><i className="status-dot violet" /> Evaluation run is ready <small>18 min ago</small></p>
                </div>
              )}
            </div>
            <div className="topbar-profile-menu">
              <button className="user-avatar" type="button" aria-label="User profile" aria-expanded={showProfileMenu} onClick={() => { setShowProfileMenu((visible) => !visible); setShowNotifications(false); }}>
                <UserAvatar user={currentUser} initials={userInitials} className="user-avatar-inner" />
              </button>
              {showProfileMenu && (
                <div className="profile-menu-popover">
                  <div className="profile-menu-header">
                    <strong>{displayName}</strong>
                    <small>{displaySubtitle}</small>
                    {authSession?.mode === 'demo' && (
                      <span className="profile-menu-badge">Demo session</span>
                    )}
                  </div>
                  <button type="button" onClick={() => { navigateToPage('Settings'); setShowProfileMenu(false); }}>Workspace settings</button>
                  <button type="button" onClick={handleSignOut}>Sign out</button>
                </div>
              )}
            </div>
          </div>
        </header>

        <div className="page-content" key={activePage}>
          {activePage === 'Knowledge Ingestion' ? (
            <IngestionScreen Icon={Icon} search={search} />
          ) : activePage === 'Query Workspace' ? (
            <QueryWorkspaceScreen Icon={Icon} search={search} />
          ) : activePage === 'Evaluations' ? (
            <Suspense fallback={<div className="panel trace-loading">Loading evaluations...</div>}>
              <EvaluationScreen Icon={Icon} />
            </Suspense>
          ) : activePage === 'Trace Inspector' ? (
            <Suspense fallback={<div className="panel trace-loading">Loading trace inspector...</div>}>
              <TraceInspectorScreen Icon={Icon} />
            </Suspense>
          ) : activePage === 'Settings' ? (
            <Suspense fallback={<div className="panel trace-loading">Loading settings...</div>}>
              <SettingsScreen
                Icon={Icon}
                authSession={authSession}
                savedSettings={workspaceSettings}
                initialAiConfig={workspaceAiConfig}
                onAiConfigChange={handleAiConfigChange}
                onSave={setWorkspaceSettings}
                onThemeChange={(theme) => {
                  setActiveTheme(theme);
                  setWorkspaceSettings((current) => ({ ...current, theme }));
                }}
              />
            </Suspense>
          ) : activePage === 'Workspace Admin' ? (
            <Suspense fallback={<div className="panel trace-loading">Loading workspace admin...</div>}>
              <WorkspaceAdminScreen
                Icon={Icon}
                workspaceName={workspaceName}
                workspaceDescription={workspaceSettings?.workspaceDescription}
                onWorkspaceProfileSave={(profile) => setWorkspaceSettings((current) => ({ ...current, ...profile }))}
              />
            </Suspense>
          ) : (
            <>
          <section className="page-heading">
            <div>
              <div className="eyebrow"><span /> Workspace overview</div>
              <h1>Good morning, {greetingFirstName}</h1>
              <p>{workspaceName} <span className="heading-separator">·</span> {activeWorkspaceSlug} <span className="heading-separator">—</span> your Veridex system at a glance.</p>
            </div>
            <div className="quick-actions">
              <button className="quick-action secondary-action" type="button" onClick={() => navigateToPage('Query Workspace')}><Icon name="search" size={15} /> New Query</button>
              <button className="quick-action primary-action" type="button" onClick={() => navigateToPage('Knowledge Ingestion')}><Icon name="file" size={15} /> Upload Documents</button>
            </div>
          </section>
          {retryMessage && <div className="inline-feedback retry-feedback" role="status">{retryMessage}<button type="button" onClick={() => setRetryMessage('')} aria-label="Dismiss message">×</button></div>}

          <section className="metrics-grid" aria-label="Workspace metrics">
            <MetricCard icon="file" label="Total Documents" value="1,284" note="indexed in knowledge base" tone="violet" />
            <MetricCard icon="search" label="Total Queries" value="8,492" note="processed this month" tone="blue" />
            <MetricCard icon="clock" label="Active Jobs" value={ingestionJobs.filter((job) => job.status === 'Processing').length} note="running in ingestion" tone="cyan" />
            <MetricCard icon="bell" label="Failed Jobs" value={ingestionJobs.filter((job) => job.status === 'Failed').length + deadLetterJobs.length} note="require attention" tone="amber" />
            <MetricCard icon="database" label="Knowledge Sources" value="24" note="connected or uploaded" tone="green" />
            <MetricCard icon="chart" label="Cost Savings" value="$2,480" note="estimated this month" tone="violet" />
          </section>

          <section className="dashboard-grid">
            <div className="panel investigations-panel">
              <div className="panel-heading">
                <div><h2>Recent query activity</h2><p>Latest questions from across your workspace</p></div>
                <button className="text-link" type="button" onClick={() => navigateToPage('Query Workspace')}>All queries <Icon name="arrow" size={15} /></button>
              </div>
              <div className="table-scroll">
                <table>
                  <thead><tr><th>Query name</th><th>User</th><th>Timestamp</th><th>Status</th><th>Duration</th><th aria-label="Actions" /></tr></thead>
                  <tbody>
                    {filteredQueries.map((item) => (
                      <tr key={item.trace}>
                        <td><span className="query-title">{item.title}<small>{item.trace}</small></span></td>
                        <td>{item.user}</td>
                        <td>{item.time}</td>
                        <td><span className={`table-status ${item.status === 'Conflict found' ? 'warning' : item.status === 'In review' ? 'pending' : ''}`}><i className="status-dot" />{item.status}</span></td>
                        <td className="latency-cell">{item.duration}</td>
                        <td><button className="detail-button" type="button" onClick={() => setSelectedQuery(item)}>View</button></td>
                      </tr>
                    ))}
                    {filteredQueries.length === 0 && <tr><td className="empty-state" colSpan="6">No queries match “{search}”.</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="panel health-panel">
              <div className="panel-heading health-heading"><div><h2>System health</h2><p>Live service status</p></div><span className="health-pulse" /></div>
              <div className="health-summary"><div className="health-orbit"><span>⌁</span></div><div><strong>All systems operational</strong><small>Last checked just now</small></div></div>
              <HealthService
                icon="spark"
                name="LLM provider"
                detail={aiEngineSummary.isCustomActive ? aiEngineSummary.activeLabel : 'Platform Default · Gemini 2.5 Flash'}
                status="Operational"
              />
              <HealthService icon="nodes" name="API" detail="v1 · 42ms latency" status="Operational" />
              <HealthService icon="chart" name="Workers" detail="3 active workers" status="Operational" />
              <HealthService icon="database" name="Database" detail="PostgreSQL · Connected" status="Operational" />
            </div>
          </section>

          <section className="lower-grid">
            <div className="panel ingestion-panel">
              <div className="panel-heading">
                <div><h2>Ingestion job queue <span className="count-pill">{ingestionJobs.length}</span></h2><p>Current processing stage and progress</p></div>
                <button className="text-link" type="button" onClick={() => navigateToPage('Knowledge Ingestion')}>View all <Icon name="arrow" size={15} /></button>
              </div>
              <div className="job-list">{ingestionJobs.map((job) => <IngestionJob key={job.id} job={job} onRetry={retryIngestionJob} canRetry />)}</div>
            </div>

            <div className="panel dlq-panel">
              <div className="panel-heading"><div><h2>Dead Letter Queue <span className="count-pill alert-count">{deadLetterJobs.length}</span></h2><p>Failed background jobs needing attention</p></div><span className="dlq-indicator"><i className="status-dot warning-dot" /> Action needed</span></div>
              {deadLetterJobs.length ? (
                <div className="dlq-list">
                  {deadLetterJobs.map((job) => (
                    <div className="dlq-item" key={job.id}>
                      <span className="dlq-failure-icon">!</span>
                      <span className="dlq-copy"><strong>{job.name}</strong><small>{job.detail}</small><small>{job.time}</small></span>
                      <button className="retry-button" type="button" onClick={() => retryDeadLetterJob(job)}>Retry</button>
                    </div>
                  ))}
                </div>
              ) : <div className="dlq-empty"><span className="status-dot green" /> No failed background jobs</div>}
              <p className="retry-permission">Retries are available to workspace admins.</p>
            </div>
          </section>
          <footer className="page-footer"><span>Veridex · Knowledge &amp; Engineering Investigation Workbench</span><span><i className="status-dot green" /> All systems operational</span></footer>
            </>
          )}
        </div>
      </main>
      {selectedQuery && (
        <div className="modal-backdrop" onClick={() => setSelectedQuery(null)}>
          <section className="query-modal panel" role="dialog" aria-modal="true" aria-labelledby="query-detail-title" onClick={(event) => event.stopPropagation()}>
            <button className="modal-close" type="button" onClick={() => setSelectedQuery(null)} aria-label="Close query details">×</button>
            <div className="eyebrow"><span /> Query details</div>
            <h2 id="query-detail-title">{selectedQuery.title}</h2>
            <dl><div><dt>Submitted by</dt><dd>{selectedQuery.user}</dd></div><div><dt>Timestamp</dt><dd>{selectedQuery.time}</dd></div><div><dt>Status</dt><dd>{selectedQuery.status}</dd></div><div><dt>Processing duration</dt><dd>{selectedQuery.duration}</dd></div><div><dt>Trace ID</dt><dd>{selectedQuery.trace}</dd></div></dl>
          </section>
        </div>
      )}
    </div>
  );
}

function MetricCard({ icon, label, value, note, tone }) {
  return (
    <article className="panel metric-card">
      <div className="metric-top"><span className={`metric-icon ${tone}`}><Icon name={icon} size={17} /></span><span className="metric-label">{label}</span></div>
      <div className="metric-value-row"><strong>{value}</strong></div>
      <div className="metric-bottom"><span>{note}</span></div>
    </article>
  );
}

function HealthService({ icon, name, detail, status }) {
  return (
    <div className="health-service">
      <span className="service-icon blue-bg"><Icon name={icon} size={15} /></span>
      <span className="service-copy"><strong>{name}</strong><small>{detail}</small></span>
      <span className="service-state"><i className="status-dot green" />{status}</span>
    </div>
  );
}

function IngestionJob({ job, onRetry, canRetry }) {
  const isFailed = job.status === 'Failed';
  return (
    <div className={`job-row${isFailed ? ' job-failed' : ''}`}>
      <span className="queue-file-icon"><Icon name="file" size={16} /></span>
      <span className="job-copy"><strong>{job.name}</strong><small>{job.file}</small></span>
      <span className="job-stage"><small>Stage</small><strong>{job.stage}</strong></span>
      <span className="job-progress"><span className="progress-track"><i style={{ width: `${job.progress}%` }} /></span><small>{job.progress}%</small></span>
      <span className={`job-status ${isFailed ? 'failed' : job.status === 'Queued' ? 'queued' : ''}`}><i className="status-dot" />{job.status}</span>
      {isFailed && canRetry && <button className="retry-button" type="button" onClick={() => onRetry(job.id)}>Retry</button>}
    </div>
  );
}

export default App;
