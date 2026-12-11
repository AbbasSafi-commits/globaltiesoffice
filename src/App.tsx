import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Building2, LogOut } from 'lucide-react';
import { AppLayout } from './components/AppLayout';
import { LoadingScreen } from './components/LoadingScreen';
import { ProtectedRoute } from './components/ProtectedRoute';
import { AuthProvider, useAuth } from './context/AuthContext';
import { BranchProvider, useBranch } from './context/BranchContext';
import { AccessDeniedPage } from './pages/AccessDeniedPage';
import { BranchesPage } from './pages/BranchesPage';
import { BrowsePage } from './pages/BrowsePage';
import { ClientProfilePage } from './pages/ClientProfilePage';
import { ClientsPage } from './pages/ClientsPage';
import { DashboardPage } from './pages/DashboardPage';
import { DocumentsPage } from './pages/DocumentsPage';
import { LedgerPage } from './pages/LedgerPage';
import { LoginPage } from './pages/LoginPage';
import { PermissionsPage } from './pages/PermissionsPage';
import { PrivacyPolicyPage } from './pages/PrivacyPolicyPage';

/**
 * Handles authentication gates, branch selection gates, and protected office routes.
 */
function ProtectedAppRouter() {
  const { user, profile, isSuperAdmin, loading, accessDenied, authError, signOut } = useAuth();
  const {
    currentBranch,
    accessibleBranches,
    loadingBranches,
    branchLoadError,
    refreshBranches,
  } = useBranch();

  if (loading || (user && profile?.isActive === true && loadingBranches)) {
    return <LoadingScreen />;
  }

  if (!user) {
    return <LoginPage />;
  }

  if (accessDenied) {
    return <AccessDeniedPage />;
  }

  if (!profile || profile.isActive !== true) {
    return (
      <div className="min-h-screen bg-page flex items-center justify-center px-6">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-8 text-center shadow-sm">
          <h1 className="text-lg font-semibold text-slate-900">
            Session Verification Error
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            {authError || 'Could not load your staff profile. Please sign out and try again.'}
          </p>
          <div className="mt-6 flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={signOut}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover transition-colors cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!isSuperAdmin && branchLoadError) {
    return (
      <div className="min-h-screen bg-page flex items-center justify-center px-6">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-8 text-center shadow-sm">
          <h1 className="text-lg font-semibold text-slate-900">
            Could Not Load Branches
          </h1>
          <p className="mt-2 text-sm text-slate-600">{branchLoadError}</p>
          <div className="mt-6 flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={refreshBranches}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={signOut}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover transition-colors cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!isSuperAdmin && accessibleBranches.length === 0) {
    return (
      <div className="min-h-screen bg-page flex items-center justify-center px-6">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-8 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-amber-50 text-amber-600">
            <Building2 className="h-6 w-6" />
          </div>
          <h1 className="mt-4 text-lg font-semibold text-slate-900">
            No branch assigned. Contact your administrator.
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            Your staff account is active, but you have not been assigned to any active office branch yet.
          </p>
          <div className="mt-6 flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={refreshBranches}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              Refresh
            </button>
            <button
              type="button"
              onClick={signOut}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover transition-colors cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <Routes>
      <Route path="/branches" element={<BranchesPage />} />
      {!currentBranch ? (
        <Route path="*" element={<Navigate to="/branches" replace />} />
      ) : (
        <Route element={<AppLayout />}>
          <Route path="/" element={<Navigate to="/dashboard" replace />} />
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route
            path="/clients"
            element={
              <ProtectedRoute module="clients">
                <ClientsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/clients/:id"
            element={
              <ProtectedRoute module="clients">
                <ClientProfilePage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/ledger"
            element={
              <ProtectedRoute module="ledger">
                <LedgerPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/documents"
            element={
              <ProtectedRoute module="documents">
                <DocumentsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/browse"
            element={
              <ProtectedRoute module="browse">
                <BrowsePage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/permissions"
            element={
              <ProtectedRoute requireSuperAdmin>
                <PermissionsPage />
              </ProtectedRoute>
            }
          />
          <Route path="*" element={<Navigate to="/dashboard" replace />} />
        </Route>
      )}
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <BranchProvider>
          <Routes>
            <Route path="/privacy" element={<PrivacyPolicyPage />} />
            <Route path="*" element={<ProtectedAppRouter />} />
          </Routes>
        </BranchProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}
