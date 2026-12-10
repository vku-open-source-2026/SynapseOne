// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React, { Suspense, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useMatch } from 'react-router-dom';
import { AuthProvider, useAuth } from './lib/auth.jsx';
import { PlatformAuthProvider } from './lib/platform-auth.jsx';
import Sidebar from './components/Sidebar.jsx';
import { ConsoleAccessProvider, ConsoleRouteAccess } from './components/ConsoleAccess.jsx';
import { GuestNavigationContext, useGuestNavigation } from './components/ConsoleNavigation.jsx';
import ServicesSidebar from './components/ServicesSidebar.jsx';
import Topbar from './components/Topbar.jsx';
import AdminLayout from './components/AdminLayout.jsx';
import PlatformGuard from './components/PlatformGuard.jsx';
import PublicHeader from './components/PublicHeader.jsx';
import PublicFooter from './components/PublicFooter.jsx';
import ConsoleFooter from './components/ConsoleFooter.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { lazyWithRetry } from './lib/lazy.js';
import { ScopeProvider } from './components/Scope.jsx';
import { PageSkeleton, RouteProgress, ScrollToTop } from './components/loading.jsx';
import Login from './pages/Login.jsx';
import Register from './pages/Register.jsx';
import ChangePassword from './pages/ChangePassword.jsx';
import OidcCallback from './pages/OidcCallback.jsx';
import Landing from './pages/Landing.jsx';
import About from './pages/About.jsx';

// Lazy-load heavy console pages so the first paint stays fast and every
// route change shows a skeleton instead of a blank flash.
// Dung lazyWithRetry thay cho React.lazy tran: sau moi deploy Vite doi hash
// asset (Quotas-*.js), tab dang mo giu index.html cu se fetch chunk cu 404
// ("Failed to fetch dynamically imported module"). Retry + reload 1 lan
// se tu lay index.html moi thay vi ket o ErrorBoundary.
const GuestConsole = lazyWithRetry(() => import('./pages/GuestConsole.jsx'));
const Dashboard = lazyWithRetry(() => import('./pages/Dashboard.jsx'));
const Orgs = lazyWithRetry(() => import('./pages/Orgs.jsx'));
const Accounts = lazyWithRetry(() => import('./pages/Accounts.jsx'));
const Users = lazyWithRetry(() => import('./pages/Users.jsx'));
const Roles = lazyWithRetry(() => import('./pages/Roles.jsx'));
const Policies = lazyWithRetry(() => import('./pages/Policies.jsx'));
const Keys = lazyWithRetry(() => import('./pages/Keys.jsx'));
const Signing = lazyWithRetry(() => import('./pages/Signing.jsx'));
const ServiceAccounts = lazyWithRetry(() => import('./pages/ServiceAccounts.jsx'));
const Quotas = lazyWithRetry(() => import('./pages/Quotas.jsx'));
const PlatformAsCode = lazyWithRetry(() => import('./pages/PlatformAsCode.jsx'));
const Workflows = lazyWithRetry(() => import('./pages/Workflows.jsx'));
const WorkflowRunners = lazyWithRetry(() => import('./pages/WorkflowRunners.jsx'));
const SynapseBase = lazyWithRetry(() => import('./pages/SynapseBase.jsx'));
const Search = lazyWithRetry(() => import('./pages/Search.jsx'));
const SynapseQueue = lazyWithRetry(() => import('./pages/SynapseQueue.jsx'));
const SynapseStream = lazyWithRetry(() => import('./pages/SynapseStream.jsx'));
const SynapseWarehouse = lazyWithRetry(() => import('./pages/SynapseWarehouse.jsx'));
const Lakehouse = lazyWithRetry(() => import('./pages/Lakehouse.jsx'));
const SynapseFaststore = lazyWithRetry(() => import('./pages/SynapseFaststore.jsx'));
const SynapseOCS = lazyWithRetry(() => import('./pages/SynapseOCS.jsx'));
const SynapseInference = lazyWithRetry(() => import('./pages/SynapseInference.jsx'));
const Notifications = lazyWithRetry(() => import('./pages/Notifications.jsx'));
const LinkedData = lazyWithRetry(() => import('./pages/LinkedData.jsx'));
const Authorize = lazyWithRetry(() => import('./pages/Authorize.jsx'));
const Audit = lazyWithRetry(() => import('./pages/Audit.jsx'));
const Security = lazyWithRetry(() => import('./pages/Security.jsx'));
const ApiDocs = lazyWithRetry(() => import('./pages/ApiDocs.jsx'));
const Docs = lazyWithRetry(() => import('./pages/Docs.jsx'));
const NotFound = lazyWithRetry(() => import('./pages/NotFound.jsx'));
const AdminOverview = lazyWithRetry(() => import('./pages/admin/Overview.jsx'));
const AdminOrganizations = lazyWithRetry(() => import('./pages/admin/Organizations.jsx'));
const AdminAccounts = lazyWithRetry(() => import('./pages/admin/Accounts.jsx'));
const AdminOrganizationDetail = lazyWithRetry(() => import('./pages/admin/OrganizationDetail.jsx'));
const AdminUsers = lazyWithRetry(() => import('./pages/admin/Users.jsx'));
const AdminUserDetail = lazyWithRetry(() => import('./pages/admin/UserDetail.jsx'));
const AdminServiceHealth = lazyWithRetry(() => import('./pages/admin/ServiceHealth.jsx'));
const AdminUsage = lazyWithRetry(() => import('./pages/admin/Usage.jsx'));
const AdminQuotas = lazyWithRetry(() => import('./pages/admin/Quotas.jsx'));
const AdminAudit = lazyWithRetry(() => import('./pages/admin/Audit.jsx'));
const AdminPlatformAdmins = lazyWithRetry(() => import('./pages/admin/PlatformAdmins.jsx'));
const AdminRunners = lazyWithRetry(() => import('./pages/admin/Runners.jsx'));
const AdminHackathon = lazyWithRetry(() => import('./pages/admin/AdminHackathon.jsx'));
const SynapseDNS = lazyWithRetry(() => import('./pages/SynapseDNS.jsx'));
const SynapseTunnel = lazyWithRetry(() => import('./pages/SynapseTunnel.jsx'));


import { appLoginUrl, isCanonicalAppHost } from './lib/site.js';
import { requiresPasswordChange } from './lib/auth-routing.js';
import { LanguageProvider } from './lib/i18n.jsx';
import { ThemeProvider } from './lib/theme.jsx';

function Guard({ children }) {
  const { auth } = useAuth();
  const loc = useLocation();
  if (!auth) {
    // Multi-domain: web chinh (@) khong giu session — day ve canonical app (cloud.*) theo env.
    if (!isCanonicalAppHost()) {
      window.location.href = appLoginUrl();
      return null;
    }
    return <Navigate to="/login" state={{ from: loc.pathname }} replace />;
  }
  if (requiresPasswordChange(auth, loc.pathname)) return <Navigate to="/change-password" replace />;
  return children;
}

// Public pages: primary navigation via the header above.
function PublicLayout({ children }) {
  return (
    <div className="min-h-screen bg-s1-bg text-s1-fg">
      <PublicHeader />
      <main className="mx-auto max-w-6xl px-4 pt-28 pb-16 sdx-page-enter">{children}</main>
      <PublicFooter />
    </div>
  );
}

// In-console pages (after sign-in): primary navigation via dual sidebars (Core on left, Services on right).
function ConsoleLayout({ children, guest = false }) {
  if (guest) {
    return (
      <GuestNavigationContext.Provider value={true}>
        <ConsoleShell>{children}</ConsoleShell>
      </GuestNavigationContext.Provider>
    );
  }

  return (
    <ScopeProvider>
      <ConsoleAccessProvider>
        <ConsoleShell><ConsoleRouteAccess>{children}</ConsoleRouteAccess></ConsoleShell>
      </ConsoleAccessProvider>
    </ScopeProvider>
  );
}

function ConsoleShell({ children }) {
  const guest = useGuestNavigation();
  const storageKey = guest ? 'synapseone.console.guest_services_open' : 'synapseone.console.services_open';
  const [servicesOpen, setServicesOpen] = useState(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved !== null) return saved === 'true';
      return guest || typeof window === 'undefined' || window.innerWidth >= 1440;
    } catch {
      return true;
    }
  });

  const toggleServices = () => {
    setServicesOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(storageKey, String(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  return (
    <div className="min-h-screen">
      <Sidebar />
      <ServicesSidebar open={servicesOpen} onToggle={toggleServices} />
      <Topbar servicesOpen={servicesOpen} onToggleServices={toggleServices} />
      <main
        className={`transition-all duration-200 ${
          servicesOpen ? 'console-layout-dual' : 'console-layout-single'
        } px-4 lg:px-6 pt-20 pb-8 min-w-0 min-h-screen flex flex-col sdx-page-enter`}
      >
        <div className="max-w-6xl mx-auto w-full flex-1 flex flex-col">
          <div className="flex-1">{children}</div>
          <ConsoleFooter />
        </div>
      </main>
    </div>
  );
}

// Docs pages: public when anonymous, console layout (sidebar) once signed in.
function DocsLayout({ children }) {
  const { auth } = useAuth();
  const loc = useLocation();
  if (auth && requiresPasswordChange(auth, loc.pathname)) return <Navigate to="/change-password" replace />;
  return auth ? <ConsoleLayout>{children}</ConsoleLayout> : <PublicLayout>{children}</PublicLayout>;
}

// Reset the error boundary on navigation: a recovered route must not keep
// showing a previous page's fallback.
function ResettingBoundary({ children }) {
  const { pathname } = useLocation();
  return <ErrorBoundary key={pathname}>{children}</ErrorBoundary>;
}

export default function App() {
  const guest = useMatch('/guest/:feature?');
  return (
    <ThemeProvider>
      <LanguageProvider>
        {guest ? <AppRoutes /> : (
          <AuthProvider>
            <PlatformAuthProvider>
              <AppRoutes />
            </PlatformAuthProvider>
          </AuthProvider>
        )}
      </LanguageProvider>
    </ThemeProvider>
  );
}

function AppRoutes() {
  return (
    <ResettingBoundary>
      <ScrollToTop />
      <RouteProgress />
      <Suspense fallback={<LazyFallback />}>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/welcome" element={<Navigate to="/" replace />} />
          <Route path="/about" element={<About />} />
          <Route path="/hackathon" element={<Navigate to="/" replace />} />
          <Route path="/login" element={<Login />} />
          <Route path="/guest/:feature?" element={<ConsoleLayout guest><GuestConsole /></ConsoleLayout>} />
          <Route path="/register" element={<Register />} />
          <Route path="/change-password" element={<Guard><ChangePassword /></Guard>} />
          <Route path="/oidc/callback" element={<OidcCallback />} />
          <Route path="/api-docs" element={<DocsLayout><ApiDocs /></DocsLayout>} />
          <Route path="/docs" element={<DocsLayout><Docs /></DocsLayout>} />
          <Route path="/dashboard" element={<Guard><ConsoleLayout><Dashboard /></ConsoleLayout></Guard>} />
          <Route path="/orgs" element={<Guard><ConsoleLayout><Orgs /></ConsoleLayout></Guard>} />
          <Route path="/accounts" element={<Guard><ConsoleLayout><Accounts /></ConsoleLayout></Guard>} />
          <Route path="/users" element={<Guard><ConsoleLayout><Users /></ConsoleLayout></Guard>} />
          <Route path="/roles" element={<Guard><ConsoleLayout><Roles /></ConsoleLayout></Guard>} />
          <Route path="/policies" element={<Guard><ConsoleLayout><Policies /></ConsoleLayout></Guard>} />
          <Route path="/keys" element={<Guard><ConsoleLayout><Keys /></ConsoleLayout></Guard>} />
          <Route path="/signing" element={<Guard><ConsoleLayout><Signing /></ConsoleLayout></Guard>} />
          <Route path="/service-accounts" element={<Guard><ConsoleLayout><ServiceAccounts /></ConsoleLayout></Guard>} />
          <Route path="/quotas" element={<Guard><ConsoleLayout><Quotas /></ConsoleLayout></Guard>} />
          <Route path="/platform-as-code" element={<Guard><ConsoleLayout><PlatformAsCode /></ConsoleLayout></Guard>} />
          <Route path="/workflows" element={<Guard><ConsoleLayout><Workflows /></ConsoleLayout></Guard>} />
          <Route path="/runner-engine" element={<Guard><ConsoleLayout><WorkflowRunners /></ConsoleLayout></Guard>} />
          <Route path="/workflow-runners" element={<Guard><ConsoleLayout><WorkflowRunners /></ConsoleLayout></Guard>} />
          <Route path="/base" element={<Guard><ConsoleLayout><SynapseBase /></ConsoleLayout></Guard>} />
          <Route path="/search" element={<Guard><ConsoleLayout><Search /></ConsoleLayout></Guard>} />
          <Route path="/queue" element={<Guard><ConsoleLayout><SynapseQueue /></ConsoleLayout></Guard>} />
          <Route path="/stream" element={<Guard><ConsoleLayout><SynapseStream /></ConsoleLayout></Guard>} />
          <Route path="/warehouse" element={<Guard><ConsoleLayout><SynapseWarehouse /></ConsoleLayout></Guard>} />
          <Route path="/lakehouse" element={<Guard><ConsoleLayout><Lakehouse /></ConsoleLayout></Guard>} />
          <Route path="/faststore" element={<Guard><ConsoleLayout><SynapseFaststore /></ConsoleLayout></Guard>} />
          <Route path="/ocs" element={<Guard><ConsoleLayout><SynapseOCS /></ConsoleLayout></Guard>} />
          <Route path="/inference" element={<Guard><ConsoleLayout><SynapseInference /></ConsoleLayout></Guard>} />
          <Route path="/dns" element={<Guard><ConsoleLayout><SynapseDNS /></ConsoleLayout></Guard>} />
          <Route path="/tunnel" element={<Guard><ConsoleLayout><SynapseTunnel /></ConsoleLayout></Guard>} />
          <Route path="/notifications" element={<Guard><ConsoleLayout><Notifications /></ConsoleLayout></Guard>} />
          <Route path="/lds" element={<Guard><ConsoleLayout><LinkedData /></ConsoleLayout></Guard>} />
          <Route path="/authorize" element={<Guard><ConsoleLayout><Authorize /></ConsoleLayout></Guard>} />
          <Route path="/audit" element={<Guard><ConsoleLayout><Audit /></ConsoleLayout></Guard>} />
          <Route path="/security" element={<Guard><ConsoleLayout><Security /></ConsoleLayout></Guard>} />
          <Route path="/admin" element={<Navigate to="/admin/overview" replace />} />
          <Route path="/admin/overview" element={<PlatformGuard><AdminLayout><AdminOverview /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/orgs" element={<PlatformGuard><AdminLayout><AdminOrganizations /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/accounts" element={<PlatformGuard><AdminLayout><AdminAccounts /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/orgs/:orgId" element={<PlatformGuard><AdminLayout><AdminOrganizationDetail /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/users" element={<PlatformGuard><AdminLayout><AdminUsers /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/users/:userId" element={<PlatformGuard><AdminLayout><AdminUserDetail /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/health" element={<PlatformGuard><AdminLayout><AdminServiceHealth /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/dns" element={<Navigate to="/dns" replace />} />
          <Route path="/admin/tunnel" element={<Navigate to="/tunnel" replace />} />
          <Route path="/admin/usage" element={<PlatformGuard><AdminLayout><AdminUsage /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/quotas" element={<PlatformGuard><AdminLayout><AdminQuotas /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/audit" element={<PlatformGuard><AdminLayout><AdminAudit /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/access" element={<PlatformGuard><AdminLayout><AdminPlatformAdmins /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/runners" element={<PlatformGuard><AdminLayout><AdminRunners /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/hackathon" element={<PlatformGuard><AdminLayout><AdminHackathon /></AdminLayout></PlatformGuard>} />
          <Route path="/admin/*" element={<PlatformGuard><AdminLayout><AdminNotFound /></AdminLayout></PlatformGuard>} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </ResettingBoundary>
  );
}

function AdminNotFound() {
  return (
    <div className="max-w-xl">
      <h1 className="text-2xl font-semibold text-main-text">Admin page not found</h1>
      <p className="text-sm text-normal-text mt-2">The requested platform administration route does not exist.</p>
      <a href="/admin/overview" className="inline-block mt-4 text-sm text-main-blue hover:underline">Back to Platform Overview</a>
    </div>
  );
}

function LazyFallback() {
  return (
    <div className="min-h-screen">
      <div className="mx-auto max-w-6xl px-4 pt-24 pb-12">
        <PageSkeleton />
      </div>
    </div>
  );
}
