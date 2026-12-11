import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, FolderOpen, Plus, X } from 'lucide-react';
import {
  collection,
  limit,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import { CaseRecord, ClientRecord } from '../components/clients/clientTypes';
import { ClientsByTypeChart } from '../components/dashboard/ClientsByTypeChart';
import { DashboardKpiCards } from '../components/dashboard/DashboardKpiCards';
import {
  computeClientTypeBreakdown,
  computeExpiryAlerts,
} from '../components/dashboard/dashboardTypes';
import { ExpiryAlertsCard } from '../components/dashboard/ExpiryAlertsCard';
import { RecentActivityCard } from '../components/dashboard/RecentActivityCard';
import { RecentPaymentsCard } from '../components/dashboard/RecentPaymentsCard';
import {
  DashboardCaseItem,
  ServicesInProgressCard,
} from '../components/dashboard/ServicesInProgressCard';
import { LedgerEntryRecord } from '../components/ledger/ledgerTypes';
import { ActivityLogRecord } from '../components/permissions/ActivityLog';
import { useAuth } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';

function getTimestampMillis(ts?: { toDate?: () => Date; toMillis?: () => number } | null): number {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.toDate === 'function') return ts.toDate().getTime();
  return 0;
}

/**
 * Main Global Ties dashboard displaying only the KPI cards and sections
 * that the signed-in staff member has permission to view, scoped to currentBranch.
 */
export function DashboardPage() {
  const { profile, isSuperAdmin, can } = useAuth();
  const { currentBranch } = useBranch();
  const branchId = currentBranch?.id || '';

  const canClientsView = can('clients', 'view');
  const canClientsAdd = can('clients', 'add');
  const canLedgerView = can('ledger', 'view');
  const canDocumentsView = can('documents', 'view');

  const [clients, setClients] = useState<ClientRecord[]>([]);
  const [totalClientsCount, setTotalClientsCount] = useState(0);
  const [activeClientsCount, setActiveClientsCount] = useState(0);
  const [loadingClients, setLoadingClients] = useState(canClientsView);

  const [cases, setCases] = useState<CaseRecord[]>([]);
  const [pendingCasesCount, setPendingCasesCount] = useState(0);
  const [loadingCases, setLoadingCases] = useState(canClientsView);

  const [totalBalanceDue, setTotalBalanceDue] = useState(0);
  const [recentPayments, setRecentPayments] = useState<LedgerEntryRecord[]>([]);
  const [loadingLedger, setLoadingLedger] = useState(canLedgerView);

  const [recentActivity, setRecentActivity] = useState<ActivityLogRecord[]>([]);
  const [loadingActivity, setLoadingActivity] = useState(isSuperAdmin);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 1. Clients summary + chart + expiry alerts (scoped by branchId)
  useEffect(() => {
    if (!canClientsView || !branchId) {
      setClients([]);
      setTotalClientsCount(0);
      setActiveClientsCount(0);
      setLoadingClients(false);
      return;
    }

    setLoadingClients(true);

    const clientsQuery = query(
      collection(db, 'clients'),
      where('branchId', '==', branchId)
    );

    const unsubscribe = onSnapshot(
      clientsQuery,
      (snapshot) => {
        const list: ClientRecord[] = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<ClientRecord, 'id'>),
        }));
        list.sort(
          (a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt)
        );
        setClients(list);
        setTotalClientsCount(list.length);
        setActiveClientsCount(list.filter((c) => c.status === 'Active').length);
        setLoadingClients(false);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'clients');
        } catch {
          setErrorMsg('Unable to load client metrics. Please check your permissions.');
          setLoadingClients(false);
        }
      }
    );

    return () => unsubscribe();
  }, [canClientsView, branchId]);

  // 2. Pending cases count + latest active services (scoped by branchId)
  useEffect(() => {
    if (!canClientsView || !branchId) {
      setCases([]);
      setPendingCasesCount(0);
      setLoadingCases(false);
      return;
    }

    setLoadingCases(true);

    const casesQuery = query(
      collection(db, 'cases'),
      where('branchId', '==', branchId)
    );

    const unsubscribe = onSnapshot(
      casesQuery,
      (snapshot) => {
        const list: CaseRecord[] = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<CaseRecord, 'id'>),
        }));
        list.sort(
          (a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt)
        );
        const pendingCount = list.filter(
          (c) =>
            c.status === 'Not Started' ||
            c.status === 'In Progress' ||
            c.status === 'Submitted'
        ).length;
        setPendingCasesCount(pendingCount);
        setCases(list.slice(0, 50));
        setLoadingCases(false);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'cases');
        } catch {
          setErrorMsg('Unable to load service cases. Please check your permissions.');
          setLoadingCases(false);
        }
      }
    );

    return () => unsubscribe();
  }, [canClientsView, branchId]);

  // 3. Total Balance Due + Latest 10 Credit Payments (scoped by branchId)
  useEffect(() => {
    if (!canLedgerView || !branchId) {
      setTotalBalanceDue(0);
      setRecentPayments([]);
      setLoadingLedger(false);
      return;
    }

    setLoadingLedger(true);

    const ledgerQuery = query(
      collection(db, 'ledger'),
      where('branchId', '==', branchId)
    );

    const unsubLedger = onSnapshot(
      ledgerQuery,
      (snapshot) => {
        let netBalance = 0;
        const creditEntries: LedgerEntryRecord[] = [];

        for (const docSnap of snapshot.docs) {
          const item: LedgerEntryRecord = {
            id: docSnap.id,
            ...(docSnap.data() as Omit<LedgerEntryRecord, 'id'>),
          };
          const amount = Number(item.amount) || 0;
          if (item.type === 'Debit') {
            netBalance += amount;
          } else if (item.type === 'Credit') {
            netBalance -= amount;
            creditEntries.push(item);
          }
        }

        creditEntries.sort((a, b) => {
          const dateCompare = (b.date || '').localeCompare(a.date || '');
          if (dateCompare !== 0) return dateCompare;
          return getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt);
        });

        setTotalBalanceDue(netBalance);
        setRecentPayments(creditEntries.slice(0, 10));
        setLoadingLedger(false);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'ledger');
        } catch {
          setErrorMsg('Unable to load ledger balance. Please check your permissions.');
          setLoadingLedger(false);
        }
      }
    );

    return () => unsubLedger();
  }, [canLedgerView, branchId]);

  // 4. Recent Activity Log (ONLY for super admins, scoped by branchId)
  useEffect(() => {
    if (!isSuperAdmin || !branchId) {
      setRecentActivity([]);
      setLoadingActivity(false);
      return;
    }

    setLoadingActivity(true);
    const logQuery = query(
      collection(db, 'activityLog'),
      where('branchId', '==', branchId),
      limit(100)
    );

    const unsubscribe = onSnapshot(
      logQuery,
      (snapshot) => {
        const items: ActivityLogRecord[] = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<ActivityLogRecord, 'id'>),
        }));
        items.sort(
          (a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt)
        );
        setRecentActivity(items.slice(0, 10));
        setLoadingActivity(false);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'activityLog');
        } catch {
          setLoadingActivity(false);
        }
      }
    );

    return () => unsubscribe();
  }, [isSuperAdmin, branchId]);

  const clientsById = useMemo(() => {
    const map: Record<string, ClientRecord> = {};
    for (const c of clients) {
      map[c.id] = c;
    }
    return map;
  }, [clients]);

  const clientTypeSlices = useMemo(
    () => computeClientTypeBreakdown(clients),
    [clients]
  );

  const expiryAlerts = useMemo(() => computeExpiryAlerts(clients), [clients]);

  const servicesInProgress = useMemo<DashboardCaseItem[]>(() => {
    return cases
      .filter((c) => c.status !== 'Completed' && c.status !== 'Rejected')
      .slice(0, 10)
      .map((c) => ({
        ...c,
        clientName: clientsById[c.clientId]?.name || 'Client',
      }));
  }, [cases, clientsById]);

  const todayFormatted = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });

  const hasAnyDashboardModule = canClientsView || canLedgerView || isSuperAdmin;

  return (
    <div className="space-y-6">
      {/* Executive Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-primary tracking-tight">
            Welcome back, {profile?.fullName?.split(' ')[0] || 'Staff'}
          </h1>
          <p className="mt-1 text-sm text-muted">
            {todayFormatted} · Global Ties overview
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 self-start sm:self-auto">
          {canClientsAdd && (
            <Link
              to="/clients"
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary border-b-2 border-accent px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover transition-colors whitespace-nowrap shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-secondary"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Manage Clients</span>
            </Link>
          )}
          {canDocumentsView && (
            <Link
              to="/documents"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-300 transition-colors whitespace-nowrap shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              <FolderOpen className="h-4 w-4 text-slate-500" aria-hidden="true" />
              <span>Documents</span>
            </Link>
          )}
        </div>
      </div>

      {errorMsg && (
        <div
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-center justify-between gap-3"
          role="alert"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-red-700 hover:text-red-900 cursor-pointer"
            aria-label="Dismiss error"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* KPI Cards */}
      <DashboardKpiCards
        showClients={canClientsView}
        showLedger={canLedgerView}
        totalClients={totalClientsCount}
        activeClients={activeClientsCount}
        pendingCases={pendingCasesCount}
        totalBalanceDue={totalBalanceDue}
        loadingClients={loadingClients}
        loadingCases={loadingCases}
        loadingLedger={loadingLedger}
      />

      {/* Fallback card when a staff role has no Clients / Ledger / Super Admin access */}
      {!hasAnyDashboardModule && (
        <div className="bg-white border border-slate-200 rounded-xl p-8 shadow-xs">
          <h2 className="text-base font-semibold text-slate-900">
            Active Staff Workspace
          </h2>
          <p className="mt-1.5 text-sm text-slate-500">
            Your dashboard shows only the sections enabled for your account role ({profile?.role || 'Staff'}). Use the sidebar navigation to open your assigned modules.
          </p>
        </div>
      )}

      {/* Clients Overview: Chart + Expiry Alerts */}
      {canClientsView && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <ClientsByTypeChart
            slices={clientTypeSlices}
            totalClients={clients.length}
            loading={loadingClients}
          />
          <ExpiryAlertsCard alerts={expiryAlerts} loading={loadingClients} />
        </div>
      )}

      {/* Operations & Financial Feeds */}
      {(canClientsView || canLedgerView || isSuperAdmin) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {canClientsView && (
            <ServicesInProgressCard
              cases={servicesInProgress}
              loading={loadingCases || loadingClients}
            />
          )}

          {canLedgerView && (
            <RecentPaymentsCard
              payments={recentPayments}
              loading={loadingLedger}
            />
          )}

          {isSuperAdmin && (
            <RecentActivityCard
              entries={recentActivity}
              loading={loadingActivity}
            />
          )}
        </div>
      )}
    </div>
  );
}
